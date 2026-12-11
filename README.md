# TalentBridge

TalentBridge is a two-sided freelance and hiring platform. Clients can publish
projects and jobs, review proposals and applications, and manage contracts.
Freelancers can find work, submit proposals and applications, maintain a
profile, and communicate with clients.

## Features

- Client and freelancer registration with role-specific workflows.
- Projects, proposals, proposal decisions, and contract creation.
- Company-backed job listings, applications, and application status updates.
- Contract work submission and client approval.
- Contract payment orders and verification through Razorpay (test mode for
  development).
- Authenticated real-time conversations and notifications using Socket.IO.
- Profiles with photos, skills, portfolio projects, ratings, and reviews.

Public registration supports `client` and `freelancer`; admin registration is
not available.

## Technology

- Frontend: React 19, Vite 8, React Router 7, Tailwind CSS 4, Axios,
  Socket.IO client.
- Backend: Node.js, Express 5, PostgreSQL (`pg`), Socket.IO, JWT, bcrypt,
  Razorpay SDK.
- Tests: Jest and Supertest.

## Architecture

The React single-page application calls the Express JSON API. In development,
Vite proxies `/api` requests to the local backend. The backend uses PostgreSQL
for application data and hosts the authenticated Socket.IO server alongside
the HTTP API. The browser sends the JWT in API requests and in the Socket.IO
handshake. Razorpay checkout is initiated in the browser with a public key ID;
payment state is verified by the backend.

See [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md),
[docs/API.md](./docs/API.md), and
[docs/PAYMENTS.md](./docs/PAYMENTS.md) for details.

## Repository structure

```text
backend/
  migrations/       Incremental SQL migrations
  src/controllers/  API handlers
  src/routes/       Express route definitions
  src/services/     Notification and Razorpay services
  tests/            Jest/Supertest tests
  server.js         HTTP and Socket.IO server
frontend/
  src/pages/        Application pages
  src/components/   Shared UI components
  src/context/      Authentication state
  src/services/     API and Socket.IO clients
  vite.config.js    Development server and API proxy
docs/               Architecture, API, and payment notes
```

## Prerequisites

- Node.js and npm compatible with the versions required by the installed
  dependencies.
- PostgreSQL.
- Razorpay test credentials to exercise real test-mode checkout (not required
  to run the frontend or backend tests).

## Database setup

The current application schema is stored in
`backend/talentbridge_schema.sql` and represents baseline version 011. The
historical migrations `001`–`011` remain in `backend/migrations/`; they are
not replayed on fresh installs because their effects are already included in
the current-schema baseline.

### Initialize a new, empty database

Create a PostgreSQL database named `talentbridge` (or use another name through
`DB_NAME`), configure the `DB_*` values in `backend/.env`, then run:

```sh
cd backend
npm run db:migrate
```

The runner initializes only an empty database from the current schema, records
baseline version 011, and applies any later numbered migrations. Future
migrations start at `012` and are applied in numeric order. Do not edit or
replay migrations `001`–`011`.

The command is an explicit deployment/release step; the API does not run
migrations at startup. Run it before starting the application, and allow only
one deployment process to run it at a time (the runner also takes a PostgreSQL
advisory lock).

### Adopt an existing database

Back up the database first and compare its schema to the current baseline.
For an existing, untracked database, the regular `db:migrate` command fails
closed and does not apply schema changes. After confirming that the schema is
already at version 011, record the baseline with:

```sh
cd backend
npm run db:baseline-existing -- --confirm-current-schema
```

This explicit command checks the public table and sequence inventories and
key version-011 indexes, constraints, enum, function, and triggers. It creates
the migration tracking table and baseline record only; it does not apply the
schema dump or migrations `001`–`011`. The operator must still review the
schema and take a backup before using it. Do not use this command to upgrade
an older or otherwise unverified database.

### Render PostgreSQL

The backend currently reads individual `DB_HOST`, `DB_PORT`, `DB_NAME`,
`DB_USER`, and `DB_PASSWORD` values. Map the corresponding Render database
connection details to those environment variables for both the application
service and its migration/release command. Do not commit credentials. The
current pool configuration does not enable PostgreSQL TLS; do not use a
connection endpoint that requires TLS until the application is updated to
support it.

## Local setup

Install dependencies in each application directory:

```sh
cd backend
npm install
cp .env.example .env
```

Set `DB_HOST`, `DB_PORT`, `DB_NAME`, and `DB_USER` in `backend/.env` for your
PostgreSQL instance. Set a private `JWT_SECRET`. Leave Razorpay in test mode
and configure test credentials only when exercising payment checkout.

In another terminal:

```sh
cd frontend
npm install
cp .env.example .env
```

For local development, leave `VITE_API_URL` empty so the Vite `/api` proxy is
used. The example Socket.IO URL points to the local backend.

## Run and verify

Start the backend:

```sh
cd backend
npm run dev
```

Start the frontend in another terminal:

```sh
cd frontend
npm run dev
```

Run the backend test suite:

```sh
cd backend
npm test -- --runInBand
```

Lint and build the frontend:

```sh
cd frontend
npm run lint
npm run build
```

The backend health endpoints are `GET /api/health` and
`GET /api/health/db`.

## API overview

The API is rooted at `/api`. Major route groups cover authentication, jobs,
companies, profiles and skills, projects and proposals, applications,
contracts and payments, conversations, notifications, and reviews. See
[docs/API.md](./docs/API.md) for the route overview.

## Deployment configuration

For a split-origin deployment:

- Set frontend `VITE_API_URL` to the backend API URL including `/api`.
- Set frontend `VITE_SOCKET_URL` to the backend HTTPS/WSS origin.
- Set backend `CORS_ORIGINS` to the exact frontend origin(s).
- Set backend `SOCKET_CORS_ORIGIN` separately for Socket.IO.
- Serve both applications over HTTPS and configure the frontend host to
  rewrite unknown application routes to `index.html` (`BrowserRouter` SPA
  fallback).
- Profile photos are stored on the backend filesystem for local development.
  Production must provide durable, persistent storage shared by all backend
  instances and include uploaded media in backups; ephemeral instance disks
  are not suitable.

See [frontend/README.md](./frontend/README.md) and the env examples for the
configuration names. Do not put backend secrets in frontend environment
variables.

## Security notes

- Keep `.env` files and credentials out of version control.
- Use a strong private `JWT_SECRET`; never expose it to Vite.
- Keep Razorpay key secrets and webhook secrets on the backend. The frontend
  may receive only the public Razorpay key ID needed by Checkout.
- Use exact allowed frontend origins; do not use wildcard CORS origins.
- Development examples use Razorpay test-mode placeholders. Never use live
  credentials to validate a development setup.

## Project status

The repository includes frontend and backend implementations and an automated
backend Jest suite. Production deployment still requires environment-specific
database provisioning, API/Socket.IO origins, HTTPS, and SPA fallback
configuration. No hosted demo or screenshots are currently included.
