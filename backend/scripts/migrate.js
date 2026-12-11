const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");

const BASELINE_VERSION = 11;
const BASELINE_NAME = "baseline_current_schema";
const BASELINE_PATH = path.join(
    __dirname,
    "..",
    "talentbridge_schema.sql",
);
const MIGRATIONS_PATH = path.join(__dirname, "..", "migrations");
const LOCK_KEYS = [38545721, 11];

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

const REQUIRED_INDEXES = [
    "idx_companies_owner",
    "idx_messages_conversation_created_id",
    "uq_reviews_reviewer_reviewee_project",
];

const REQUIRED_CONSTRAINTS = [
    {
        name: "contract_payments_participants_fkey",
        definitionIncludes: "ON DELETE RESTRICT",
    },
    {
        name: "contract_work_submissions_contract_id_fkey",
        definitionIncludes: "ON DELETE CASCADE",
    },
    {
        name: "fk_projects_company",
        definitionIncludes: "ON DELETE SET NULL",
    },
];

const REQUIRED_TRIGGERS = [
    "contract_payment_events_no_truncate",
    "contract_payment_events_no_update_or_delete",
];

function checksum(contents) {
    return createHash("sha256").update(contents).digest("hex");
}

function loadBaseline(baselinePath = BASELINE_PATH) {
    const contents = fs.readFileSync(baselinePath, "utf8");
    const sql = contents
        .replace(/^\\(?:restrict|unrestrict)\s+\S.*$/gm, "")
        .trim();

    if (/^[ \t]*\\[^\r\n]*$/m.test(sql)) {
        throw new Error(
            "The schema baseline contains an unsupported psql meta-command.",
        );
    }

    return { contents, sql };
}

function migrationTableSql() {
    return `
        CREATE TABLE public.schema_migrations (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now()
        )
    `;
}

async function inTransaction(client, operation) {
    await client.query("BEGIN");

    try {
        const result = await operation();
        await client.query("COMMIT");
        return result;
    } catch (error) {
        try {
            await client.query("ROLLBACK");
        } catch (rollbackError) {
            throw new Error(
                `Transaction failed: ${error.message}; rollback failed: ${rollbackError.message}`,
            );
        }

        throw error;
    }
}

async function withMigrationLock(pool, operation) {
    const client = await pool.connect();
    let lockAcquired = false;

    try {
        await client.query(
            "SELECT pg_advisory_lock($1, $2)",
            LOCK_KEYS,
        );
        lockAcquired = true;
        return await operation(client);
    } finally {
        try {
            if (lockAcquired) {
                await client.query(
                    "SELECT pg_advisory_unlock($1, $2)",
                    LOCK_KEYS,
                );
            }
        } finally {
            client.release();
        }
    }
}

async function hasMigrationTable(client) {
    const result = await client.query(
        "SELECT to_regclass('public.schema_migrations') IS NOT NULL AS exists",
    );
    return result.rows[0].exists;
}

async function isDatabaseEmpty(client) {
    const result = await client.query(`
        SELECT
            NOT EXISTS (
                SELECT 1
                FROM pg_catalog.pg_namespace
                WHERE nspname NOT IN (
                    'pg_catalog',
                    'information_schema',
                    'public'
                )
                  AND nspname NOT LIKE 'pg_toast%'
                  AND nspname NOT LIKE 'pg_temp_%'
            )
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.pg_class AS rel
                JOIN pg_catalog.pg_namespace AS ns
                    ON ns.oid = rel.relnamespace
                WHERE ns.nspname = 'public'
                  AND rel.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
            )
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.pg_proc AS proc
                JOIN pg_catalog.pg_namespace AS ns
                    ON ns.oid = proc.pronamespace
                WHERE ns.nspname = 'public'
            )
            AND NOT EXISTS (
                SELECT 1
                FROM pg_catalog.pg_type AS typ
                JOIN pg_catalog.pg_namespace AS ns
                    ON ns.oid = typ.typnamespace
                WHERE ns.nspname = 'public'
                  AND (
                      typ.typtype IN ('d', 'e', 'r', 'm')
                      OR (
                          typ.typtype = 'c'
                          AND typ.typrelid = 0
                      )
                  )
            ) AS empty
    `);

    return result.rows[0].empty;
}

async function createMigrationTable(client) {
    await client.query(migrationTableSql());
}

async function recordMigration(client, migration) {
    await client.query(
        `INSERT INTO public.schema_migrations
            (version, name, checksum)
         VALUES ($1, $2, $3)`,
        [migration.version, migration.name, migration.checksum],
    );
}

async function initializeEmptyDatabase(client, baseline) {
    await inTransaction(client, async () => {
        await createMigrationTable(client);
        await client.query(baseline.sql);
        await recordMigration(client, {
            version: BASELINE_VERSION,
            name: BASELINE_NAME,
            checksum: checksum(baseline.contents),
        });
    });
}

async function readMigrationFiles(migrationsPath = MIGRATIONS_PATH) {
    const filenames = fs
        .readdirSync(migrationsPath)
        .filter((filename) => filename.endsWith(".sql"))
        .sort();
    const versions = new Set();
    const migrations = [];

    for (const filename of filenames) {
        const match = filename.match(/^(\d{3,})_.+\.sql$/);
        if (!match) {
            throw new Error(
                `Migration filename must start with a numeric version: ${filename}`,
            );
        }

        const version = Number(match[1]);
        if (versions.has(version)) {
            throw new Error(`Duplicate migration version: ${version}`);
        }
        versions.add(version);

        if (version <= BASELINE_VERSION) {
            continue;
        }

        const contents = fs.readFileSync(
            path.join(migrationsPath, filename),
            "utf8",
        );

        if (/^[ \t]*(BEGIN|COMMIT|ROLLBACK)\s*;/im.test(contents)) {
            throw new Error(
                `${filename} must not contain transaction control; the runner wraps each migration in a transaction.`,
            );
        }

        migrations.push({
            version,
            name: filename,
            contents,
            checksum: checksum(contents),
        });
    }

    return migrations.sort(
        (left, right) => left.version - right.version,
    );
}

async function readMigrationRecords(client) {
    const result = await client.query(
        `SELECT version, name, checksum
         FROM public.schema_migrations
         ORDER BY version`,
    );
    return result.rows;
}

function assertBaselineRecord(records, baseline) {
    const baselineRecords = records.filter(
        (record) => record.version === BASELINE_VERSION,
    );
    const unexpectedOldRecords = records.filter(
        (record) => record.version < BASELINE_VERSION,
    );

    if (
        baselineRecords.length !== 1 ||
        unexpectedOldRecords.length > 0
    ) {
        throw new Error(
            "Migration history is not based on the current schema baseline at version 011.",
        );
    }

    const baselineRecord = baselineRecords[0];
    if (
        baselineRecord.name !== BASELINE_NAME ||
        baselineRecord.checksum !== checksum(baseline.contents)
    ) {
        throw new Error(
            "The recorded version-011 baseline does not match talentbridge_schema.sql.",
        );
    }
}

async function applyFutureMigrations(
    client,
    records,
    migrationsPath = MIGRATIONS_PATH,
) {
    const migrations = await readMigrationFiles(migrationsPath);
    const recordsByVersion = new Map(
        records.map((record) => [record.version, record]),
    );
    let latestVersion = BASELINE_VERSION;

    const futureRecords = records
        .filter((record) => record.version > BASELINE_VERSION)
        .sort((left, right) => left.version - right.version);
    for (const record of futureRecords) {
        const expectedVersion = latestVersion + 1;
        if (record.version !== expectedVersion) {
            throw new Error(
                `Migration history gap: expected version ${expectedVersion}, found ${record.version}.`,
            );
        }
        const migration = migrations.find(
            (candidate) => candidate.version === record.version,
        );
        if (!migration) {
            throw new Error(
                `Applied migration ${record.version} is missing from the migrations directory.`,
            );
        }
        if (
            record.name !== migration.name ||
            record.checksum !== migration.checksum
        ) {
            throw new Error(
                `Applied migration ${record.version} has changed; restore its original contents.`,
            );
        }
        latestVersion = record.version;
    }

    for (const migration of migrations) {
        if (recordsByVersion.has(migration.version)) {
            continue;
        }

        if (migration.version !== latestVersion + 1) {
            throw new Error(
                `Migration sequence gap: expected version ${latestVersion + 1}, found ${migration.version}.`,
            );
        }

        await inTransaction(client, async () => {
            await client.query(migration.contents);
            await recordMigration(client, migration);
        });
        latestVersion = migration.version;
    }
}

async function runMigrations({
    pool,
    baselinePath = BASELINE_PATH,
    migrationsPath = MIGRATIONS_PATH,
} = {}) {
    if (!pool) {
        throw new Error("A PostgreSQL pool is required to run migrations.");
    }

    const baseline = loadBaseline(baselinePath);

    return withMigrationLock(pool, async (client) => {
        if (!(await hasMigrationTable(client))) {
            if (!(await isDatabaseEmpty(client))) {
                throw new Error(
                    "Refusing to modify a non-empty database without migration history. Back it up, verify it matches the current baseline, then use the explicit baseline-existing command.",
                );
            }

            await initializeEmptyDatabase(client, baseline);
        }

        const records = await readMigrationRecords(client);
        assertBaselineRecord(records, baseline);
        await applyFutureMigrations(client, records, migrationsPath);
    });
}

async function verifyCurrentSchema(client) {
    const tableResult = await client.query(`
        SELECT tablename
        FROM pg_catalog.pg_tables
        WHERE schemaname = 'public'
        ORDER BY tablename
    `);
    const tables = tableResult.rows.map((row) => row.tablename);

    if (JSON.stringify(tables) !== JSON.stringify(EXPECTED_TABLES)) {
        throw new Error(
            "The public table inventory does not match the current version-011 baseline.",
        );
    }

    const sequenceResult = await client.query(`
        SELECT rel.relname AS sequencename
        FROM pg_catalog.pg_class AS rel
        JOIN pg_catalog.pg_namespace AS ns
            ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'public'
          AND rel.relkind = 'S'
        ORDER BY rel.relname
    `);
    const sequences = sequenceResult.rows.map(
        (row) => row.sequencename,
    );

    if (
        JSON.stringify(sequences) !==
        JSON.stringify(EXPECTED_SEQUENCES)
    ) {
        throw new Error(
            "The public sequence inventory does not match the current version-011 baseline.",
        );
    }

    const indexResult = await client.query(`
        SELECT indexname
        FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public'
    `);
    const indexes = new Set(
        indexResult.rows.map((row) => row.indexname),
    );
    for (const index of REQUIRED_INDEXES) {
        if (!indexes.has(index)) {
            throw new Error(
                `The current baseline is missing required index ${index}.`,
            );
        }
    }

    const constraintResult = await client.query(`
        SELECT
            con.conname,
            pg_catalog.pg_get_constraintdef(con.oid) AS definition
        FROM pg_catalog.pg_constraint AS con
        JOIN pg_catalog.pg_namespace AS ns
            ON ns.oid = con.connamespace
        WHERE ns.nspname = 'public'
    `);
    const constraints = new Map(
        constraintResult.rows.map((row) => [
            row.conname,
            row.definition,
        ]),
    );
    for (const constraint of REQUIRED_CONSTRAINTS) {
        const definition = constraints.get(constraint.name);
        if (
            !definition ||
            !definition.includes(constraint.definitionIncludes)
        ) {
            throw new Error(
                `The current baseline is missing required constraint ${constraint.name} or its expected delete rule.`,
            );
        }
    }

    const typeResult = await client.query(`
        SELECT typ.typname
        FROM pg_catalog.pg_type AS typ
        JOIN pg_catalog.pg_namespace AS ns
            ON ns.oid = typ.typnamespace
        WHERE ns.nspname = 'public'
          AND typ.typtype = 'e'
    `);
    if (!typeResult.rows.some((row) => row.typname === "user_role")) {
        throw new Error(
            "The current baseline is missing the public.user_role enum.",
        );
    }

    const functionResult = await client.query(`
        SELECT proc.proname
        FROM pg_catalog.pg_proc AS proc
        JOIN pg_catalog.pg_namespace AS ns
            ON ns.oid = proc.pronamespace
        WHERE ns.nspname = 'public'
    `);
    if (
        !functionResult.rows.some(
            (row) =>
                row.proname ===
                "prevent_contract_payment_event_mutation",
        )
    ) {
        throw new Error(
            "The current baseline is missing the payment-event mutation guard function.",
        );
    }

    const triggerResult = await client.query(`
        SELECT trig.tgname
        FROM pg_catalog.pg_trigger AS trig
        JOIN pg_catalog.pg_class AS rel
            ON rel.oid = trig.tgrelid
        JOIN pg_catalog.pg_namespace AS ns
            ON ns.oid = rel.relnamespace
        WHERE ns.nspname = 'public'
          AND NOT trig.tgisinternal
    `);
    const triggers = new Set(
        triggerResult.rows.map((row) => row.tgname),
    );
    for (const trigger of REQUIRED_TRIGGERS) {
        if (!triggers.has(trigger)) {
            throw new Error(
                `The current baseline is missing required trigger ${trigger}.`,
            );
        }
    }
}

async function adoptExistingDatabase({
    pool,
    baselinePath = BASELINE_PATH,
    confirmCurrentSchema = false,
} = {}) {
    if (!pool) {
        throw new Error("A PostgreSQL pool is required to adopt a baseline.");
    }
    if (!confirmCurrentSchema) {
        throw new Error(
            "Existing-database adoption requires explicit confirmation after reviewing the schema and taking a backup.",
        );
    }

    const baseline = loadBaseline(baselinePath);

    return withMigrationLock(pool, async (client) => {
        if (await hasMigrationTable(client)) {
            throw new Error(
                "Migration history already exists; use the regular migrate command.",
            );
        }

        await verifyCurrentSchema(client);

        await inTransaction(client, async () => {
            await createMigrationTable(client);
            await recordMigration(client, {
                version: BASELINE_VERSION,
                name: BASELINE_NAME,
                checksum: checksum(baseline.contents),
            });
        });
    });
}

async function runCli() {
    const command = process.argv[2] || "migrate";
    if (
        command !== "migrate" &&
        command !== "baseline-existing"
    ) {
        throw new Error(
            "Usage: node scripts/migrate.js [migrate|baseline-existing --confirm-current-schema]",
        );
    }

    if (
        command === "baseline-existing" &&
        !process.argv.includes("--confirm-current-schema")
    ) {
        throw new Error(
            "Existing-database adoption requires --confirm-current-schema after reviewing the schema and taking a backup.",
        );
    }

    const pool = require("../src/config/db");
    try {
        if (command === "baseline-existing") {
            await adoptExistingDatabase({
                pool,
                confirmCurrentSchema: true,
            });
            console.log("Recorded the current schema baseline at version 011.");
            return;
        }

        await runMigrations({ pool });
        console.log("Database migrations are up to date.");
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    runCli().catch((error) => {
        console.error("Database migration failed:", error.message);
        process.exitCode = 1;
    });
}

module.exports = {
    adoptExistingDatabase,
    loadBaseline,
    runMigrations,
    verifyCurrentSchema,
};
