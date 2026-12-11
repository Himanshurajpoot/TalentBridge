const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
    adoptExistingDatabase,
    loadBaseline,
    runMigrations,
} = require("../scripts/migrate");

const EXPECTED_TABLES = [
    "applications",
    "companies",
    "contract_payment_events",
    "contract_payments",
    "contract_work_submissions",
    "contracts",
    "conversation_members",
    "conversations",
    "favorite_jobs",
    "favorite_projects",
    "job_skills",
    "jobs",
    "messages",
    "notifications",
    "profiles",
    "project_skills",
    "projects",
    "proposals",
    "reviews",
    "skills",
    "user_skills",
    "users",
];

const EXPECTED_SEQUENCES = [
    "applications_id_seq",
    "companies_id_seq",
    "contract_payment_events_id_seq",
    "contract_payments_id_seq",
    "contract_work_submissions_id_seq",
    "contracts_id_seq",
    "conversations_id_seq",
    "jobs_id_seq",
    "messages_id_seq",
    "notifications_id_seq",
    "profiles_id_seq",
    "projects_id_seq",
    "proposals_id_seq",
    "reviews_id_seq",
    "skills_id_seq",
    "users_id_seq",
];

let tempMigrationsPath;

function createFakePool({
    trackingTableExists = false,
    empty = false,
    tables = [],
    sequences = [],
    indexes = [],
    constraints = [],
    types = [],
    functions = [],
    triggers = [],
    records = [],
    failOnQuery,
} = {}) {
    const state = {
        trackingTableExists,
        records: [...records],
        calls: [],
    };

    const client = {
        query: jest.fn(async (query, values = []) => {
            const sql = String(query);
            state.calls.push({ sql, values });

            if (sql.trim() === failOnQuery) {
                throw new Error("simulated migration failure");
            }
            if (sql.includes("pg_advisory_lock")) {
                return { rows: [{}] };
            }
            if (sql.includes("pg_advisory_unlock")) {
                return { rows: [{ pg_advisory_unlock: true }] };
            }
            if (sql.includes("to_regclass('public.schema_migrations')")) {
                return {
                    rows: [{ exists: state.trackingTableExists }],
                };
            }
            if (sql.includes("AS empty")) {
                return { rows: [{ empty }] };
            }
            if (sql.includes("FROM public.schema_migrations")) {
                return { rows: [...state.records] };
            }
            if (sql.includes("FROM pg_catalog.pg_tables")) {
                return {
                    rows: tables.map((tablename) => ({ tablename })),
                };
            }
            if (sql.includes("AS sequencename")) {
                return {
                    rows: sequences.map((sequencename) => ({
                        sequencename,
                    })),
                };
            }
            if (sql.includes("FROM pg_catalog.pg_indexes")) {
                return {
                    rows: indexes.map((indexname) => ({ indexname })),
                };
            }
            if (sql.includes("pg_get_constraintdef")) {
                return { rows: constraints };
            }
            if (sql.includes("typ.typtype = 'e'")) {
                return { rows: types.map((typname) => ({ typname })) };
            }
            if (sql.includes("FROM pg_catalog.pg_proc AS proc")) {
                return {
                    rows: functions.map((proname) => ({ proname })),
                };
            }
            if (sql.includes("FROM pg_catalog.pg_trigger AS trig")) {
                return {
                    rows: triggers.map((tgname) => ({ tgname })),
                };
            }
            if (sql.includes("CREATE TABLE public.schema_migrations")) {
                state.trackingTableExists = true;
                return { rows: [] };
            }
            if (sql.includes("INSERT INTO public.schema_migrations")) {
                state.records.push({
                    version: values[0],
                    name: values[1],
                    checksum: values[2],
                });
                return { rows: [] };
            }

            return { rows: [] };
        }),
        release: jest.fn(),
    };

    return {
        state,
        client,
        pool: {
            connect: jest.fn(async () => client),
        },
    };
}

function makeMigrationFiles(files) {
    tempMigrationsPath = fs.mkdtempSync(
        path.join(os.tmpdir(), "talentbridge-migrations-"),
    );
    for (const [filename, contents] of Object.entries(files)) {
        fs.writeFileSync(
            path.join(tempMigrationsPath, filename),
            contents,
        );
    }
    return tempMigrationsPath;
}

afterEach(() => {
    if (tempMigrationsPath) {
        fs.rmSync(tempMigrationsPath, {
            force: true,
            recursive: true,
        });
        tempMigrationsPath = undefined;
    }
});

describe("database migration runner", () => {
    test("bootstraps an empty database at baseline 011 and only runs migrations from 012", async () => {
        const migrationsPath = makeMigrationFiles({
            "001_historical.sql": "SELECT 'historical 001';",
            "011_historical.sql": "SELECT 'historical 011';",
            "012_future.sql": "SELECT 'future 012';",
        });
        const { pool, client, state } = createFakePool({
            empty: true,
        });

        await runMigrations({ pool, migrationsPath });

        expect(state.records.map((record) => record.version))
            .toEqual([11, 12]);
        expect(client.query).toHaveBeenCalledWith(
            expect.stringContaining("CREATE TABLE public.users"),
        );
        expect(client.query).toHaveBeenCalledWith("SELECT 'future 012';");
        expect(client.query).not.toHaveBeenCalledWith(
            "SELECT 'historical 001';",
        );
        expect(client.query).not.toHaveBeenCalledWith(
            "SELECT 'historical 011';",
        );
        expect(client.release).toHaveBeenCalledTimes(1);
    });

    test("removes psql meta-commands from the baseline SQL", () => {
        const baseline = loadBaseline();

        expect(baseline.sql).toContain("CREATE TABLE public.users");
        expect(baseline.sql).not.toMatch(
            /^[ \t]*\\(?:restrict|unrestrict)\b/m,
        );
    });

    test("refuses an untracked non-empty database without creating metadata", async () => {
        const { pool, client } = createFakePool({
            empty: false,
        });

        await expect(runMigrations({ pool }))
            .rejects
            .toThrow("Refusing to modify a non-empty database");

        expect(client.query).not.toHaveBeenCalledWith(
            expect.stringContaining("CREATE TABLE public.schema_migrations"),
        );
        expect(client.query).not.toHaveBeenCalledWith(
            expect.stringContaining("CREATE TABLE public.users"),
        );
    });

    test("rejects gaps in already-recorded future migration history", async () => {
        const migration012 = "SELECT '012';";
        const migration014 = "SELECT '014';";
        const migrationsPath = makeMigrationFiles({
            "012_first.sql": migration012,
            "014_third.sql": migration014,
        });
        const baselineContents = fs.readFileSync(
            path.join(__dirname, "..", "talentbridge_schema.sql"),
            "utf8",
        );
        const { pool } = createFakePool({
            trackingTableExists: true,
            records: [
                {
                    version: 11,
                    name: "baseline_current_schema",
                    checksum: createHash("sha256")
                        .update(baselineContents)
                        .digest("hex"),
                },
                {
                    version: 14,
                    name: "014_third.sql",
                    checksum: createHash("sha256")
                        .update(migration014)
                        .digest("hex"),
                },
            ],
        });

        await expect(runMigrations({ pool, migrationsPath }))
            .rejects
            .toThrow("Migration history gap: expected version 12, found 14");
    });

    test("refuses to continue if an already-applied migration has changed", async () => {
        const appliedContents = "SELECT 'original';";
        const migrationsPath = makeMigrationFiles({
            "012_feature.sql": "SELECT 'edited';",
        });
        const baselineContents = fs.readFileSync(
            path.join(__dirname, "..", "talentbridge_schema.sql"),
            "utf8",
        );
        const { pool, client } = createFakePool({
            trackingTableExists: true,
            records: [
                {
                    version: 11,
                    name: "baseline_current_schema",
                    checksum: createHash("sha256")
                        .update(baselineContents)
                        .digest("hex"),
                },
                {
                    version: 12,
                    name: "012_feature.sql",
                    checksum: createHash("sha256")
                        .update(appliedContents)
                        .digest("hex"),
                },
            ],
        });

        await expect(runMigrations({ pool, migrationsPath }))
            .rejects
            .toThrow("Applied migration 12 has changed");

        expect(client.query).not.toHaveBeenCalledWith(
            "SELECT 'edited';",
        );
    });

    test("rolls back a failed future migration without recording it", async () => {
        const failingMigration = "SELECT 'fail';";
        const migrationsPath = makeMigrationFiles({
            "012_failing.sql": failingMigration,
        });
        const { pool, client, state } = createFakePool({
            empty: true,
            failOnQuery: failingMigration,
        });

        await expect(runMigrations({ pool, migrationsPath }))
            .rejects
            .toThrow("simulated migration failure");

        expect(state.records.map((record) => record.version)).toEqual([11]);
        expect(client.query).toHaveBeenCalledWith("ROLLBACK");
    });

    test("requires explicit confirmation and records adoption without applying baseline DDL", async () => {
        const { pool, client, state } = createFakePool({
            tables: EXPECTED_TABLES,
            sequences: EXPECTED_SEQUENCES,
            indexes: [
                "idx_companies_owner",
                "idx_messages_conversation_created_id",
                "uq_reviews_reviewer_reviewee_project",
            ],
            constraints: [
                {
                    conname: "contract_payments_participants_fkey",
                    definition:
                        "FOREIGN KEY (...) ON DELETE RESTRICT",
                },
                {
                    conname:
                        "contract_work_submissions_contract_id_fkey",
                    definition:
                        "FOREIGN KEY (...) ON DELETE CASCADE",
                },
                {
                    conname: "fk_projects_company",
                    definition: "FOREIGN KEY (...) ON DELETE SET NULL",
                },
            ],
            types: ["user_role"],
            functions: ["prevent_contract_payment_event_mutation"],
            triggers: [
                "contract_payment_events_no_truncate",
                "contract_payment_events_no_update_or_delete",
            ],
        });

        await expect(adoptExistingDatabase({ pool }))
            .rejects
            .toThrow("requires explicit confirmation");

        await adoptExistingDatabase({
            pool,
            confirmCurrentSchema: true,
        });

        expect(state.records).toHaveLength(1);
        expect(state.records[0]).toMatchObject({
            version: 11,
            name: "baseline_current_schema",
        });
        expect(client.query).not.toHaveBeenCalledWith(
            expect.stringContaining("CREATE TABLE public.users"),
        );
        expect(client.query).toHaveBeenCalledWith(
            expect.stringContaining(
                "CREATE TABLE public.schema_migrations",
            ),
        );
    });

    test("rejects an existing schema whose object inventory does not match the baseline", async () => {
        const { pool, client } = createFakePool({
            tables: ["users"],
        });

        await expect(adoptExistingDatabase({
            pool,
            confirmCurrentSchema: true,
        }))
            .rejects
            .toThrow("table inventory does not match");

        expect(client.query).not.toHaveBeenCalledWith(
            expect.stringContaining("CREATE TABLE public.schema_migrations"),
        );
    });
});
