# backend/ — ASP.NET Core 9 API (`src/Timely.Api`)

Implemented (Phase 2 core): JWT auth with rotating refresh tokens, reference-data
delta sync, idempotent attendance ingestion (`INSERT … ON CONFLICT` fast path on
Postgres, EF fallback on SQLite), `/attendance/days` + `/attendance/reconcile`
reads, photo presign/upload/view via local FS or S3-compatible storage
(Supabase Storage S3 endpoint), push token registration with optional FCM, admin
RBAC endpoints, and two hosted workers (`DayRollupWorker`, `PushWorker`).

- `src/Timely.Api/` — the service (single deployable unit incl. workers)
- `db/schema.sql` — production Postgres schema (tables, indexes, RLS), applied to
  Supabase; `EnsureCreated()` covers the SQLite dev path only
- `supabase/` — CLI link state (gitignored)
- `tests/Timely.Api.Tests/` — xUnit suite (53 tests)

Run locally (SQLite, seeded): `dotnet run --project src/Timely.Api`.

Deploy: Docker image via `../infra/api.Dockerfile`; target host Render — see
`../docs/RENDER_DEPLOY.md` and `../render.yaml` (Blueprint). Sensitive config is
env-var based (`src/Timely.Api/.env.example` lists every key).

Still open here: legacy-data ETL adapters from the v1 database.
