# Deployment guide (development)

Production deployment is **not** set up. This guide covers local development only.

## Requirements
Node 22+, pnpm 10, PostgreSQL 16.

## Setup
```bash
pnpm install
createdb cbos_dev
# apply migrations as the owner and create the restricted app role the API uses
DATABASE_URL=postgres://postgres@localhost/cbos_dev APP_DB_ROLE=cbos_app APP_DB_PASSWORD=<choose> pnpm db:migrate
pnpm --filter @cbos/domain build && pnpm --filter @cbos/pos build
```

## Run
```bash
# API on :4000 (must use the app role so row-level security applies)
APP_DATABASE_URL=postgres://cbos_app:<password>@localhost/cbos_dev pnpm --filter @cbos/api dev
# Optional SYNTHETIC demo data (prints the demo password)
APP_DATABASE_URL=... DEMO_PASSWORD=<choose> pnpm db:seed
# Web on :3000
NEXT_PUBLIC_API_URL=http://localhost:4000 pnpm --filter @cbos/web dev
```

## Tests
```bash
pnpm -r --workspace-concurrency=1 test   # API tests need PostgreSQL at postgres://postgres@localhost:5432
```
Override with `TEST_ADMIN_URL` / `TEST_DB_NAME`.

## Environment variables
| Variable | Used by | Notes |
|---|---|---|
| APP_DATABASE_URL | api | non-owner role |
| DATABASE_URL, APP_DB_ROLE, APP_DB_PASSWORD | migrate | owner connection |
| SESSION_TTL_HOURS, LOGIN_MAX_FAILURES, LOGIN_LOCK_MINUTES | api | defaults 12 / 5 / 15 |
| CORS_ORIGINS | api | comma-separated |
| NEXT_PUBLIC_API_URL | web | |

## Production checklist (to do)
Docker images, reverse proxy with TLS, managed PostgreSQL with PITR and encrypted backups, Redis, secrets manager, OpenTelemetry + error tracking, CI/CD with migrations gate, restore drills, store-LAN deployment for POS and CCTV.
