# infra/ — container + local compose

- `api.Dockerfile` — multi-stage image for the ASP.NET Core API. Build context is
  the repository root (the Dockerfile references `backend/src/...`). Listens on
  `$PORT` (Render) with a 5000 fallback locally.
- `docker-compose.yml` — local stack: Postgres 16 (schema auto-applied from
  `backend/db/schema.sql`) plus the API container.

Render deployment uses this Dockerfile via the Blueprint in `../render.yaml`
(`dockerfilePath: ./infra/api.Dockerfile`, `dockerContext: .`). Still open here:
CI pipeline (build + test + migration gating) and OpenTelemetry configuration.
