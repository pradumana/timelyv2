# app/ — React Native + Expo (TypeScript) target

Reserved for the rebuilt Android + iOS client (see ../docs/PROPOSED_ARCHITECTURE.md and ../docs/IOS_PLATFORM_STRATEGY.md). Intended structure once Phase 1/3 begins:

- `src/features/auth`, `src/features/attendance`, `src/features/sync` (offline outbox), `src/features/reference` (centers/batches/members)
- `src/db/` local SQLite schema + migrations (parity with ../evidence/sqlite/schema.sql, minus blob columns)
- `src/native/` minimal Kotlin/Swift sync schedulers (WorkManager / BGTaskScheduler) replacing the legacy headless-JS bridge in ../evidence/kotlin/

No code yet: implementation starts only after roadmap approval.
