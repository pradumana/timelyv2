# backend/ — ASP.NET Core (LTS) + PostgreSQL target

Reserved for the rebuilt API service selected in ../docs/RUST_VS_CSHARP_COMPARISON.md. Intended structure once Phase 2 begins:

- `src/Timely.Api/` Web API (auth, reference deltas, idempotent attendance ingestion, outbox acks, reconciliation)
- `src/Timely.Workers/` BackgroundService workers (push dispatch, rollups, stale-outbox alerts)
- `db/migrations/` EF Core migration bundles; schema targets documented in ../docs/DATABASE_ANALYSIS.md

No code yet: implementation starts only after roadmap approval.
