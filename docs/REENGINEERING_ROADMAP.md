# Re-engineering Roadmap — Timely

Investigation-first sequencing: stabilize the existing app and backend contract first, then rebuild by bounded slices. No big-bang rewrite. Each phase has exit criteria; implementation phases begin only after your approval of this plan.

## Phase 0 — Evidence completion (1–2 weeks, parallelizable)

- Obtain backend source/access for `attendanceapi.anudip.org`: endpoint schemas, auth design, DB engine/schema, logs, duplicate-rate queries (see BACKEND_API_AUDIT §5).
- Acquire ABI/density split APKs or CI signing config to read native libs and certificate details.
- Instrument current app (Sentry spans already available) to baseline cold start, punch flow latency, sync drain times; run the on-device matrix from PERFORMANCE_AUDIT §3.
- Pull Play Vitals + Sentry issue trends; classify crash/ANR clusters.
- Exit: measured baselines for every metric column in PERFORMANCE_AUDIT targets; confirmed/denied each RCA hypothesis (RCA table markers).

## Phase 1 — Stabilization on current stack (2–4 weeks, ships to Play)

1. Photos out of SQLite rows (file/object references) with migration.
2. Sync correctness: per-row acks, chunked uploads, unique-work policy KEEP→APPEND_OR_REPLACE, backoff 30 s→10 s with jitter; drain outbox on foreground.
3. Idempotency-Key header on attendance endpoints (small server change).
4. Punch flow: persist intent before GPS/photo; GPS 10 s timeout + last-known fallback.
5. Async loader gate; deferred Sentry/ML Kit init; permission trim; `allowBackup=false`.
6. Sync status badge + pending count in UI.
- Exit: duplicate rate ≤ 0.1%, sync completion ≥ 99.5% within 10 min in pilot cohort; punch ack p95 ≤ 3 s; crash-free ≥ 99.8%.

## Phase 2 — Target backend core (4–6 weeks, greenfield alongside legacy)

1. ASP.NET Core LTS service + PostgreSQL schema per DATABASE_ANALYSIS (RLS tenant isolation), OpenAPI-first.
2. Auth (JWT + rotating refresh, secure-store clients), reference-data delta endpoints, idempotent `/attendance/events:batch`, `/attendance/days`, `/attendance/reconcile`, `/photos:presign`.
3. Data migration adapters from legacy tables (batch ETL with verification queries; backfill idempotency keys from natural keys).
4. Observability (OTel + logs + business dashboards); CI/CD with migration bundles.
- Exit: parity checklist green for login, reference sync, punch ingestion, reporting reads on staging with replayed production traffic (shadow mode).

## Phase 3 — Client rebuild slices (6–10 weeks)

1. RN/Expo app refactor: typed API client from OpenAPI; outbox store; single sync channel per OS (WorkManager Android / BGTaskScheduler+push-nudge iOS); secure token storage; virtualized lists.
2. iOS target bring-up (Info.plist strings, permission UX, Apple barcode scanning behind feature flag).
3. Web admin dashboard (React+TS) for reporting/approvals/reconciliation.
4. Cutover per tenant/trainer cohort with legacy read-only fallback for one cycle.
- Exit: pilot cohort (≥20 trainers, both platforms) meeting all PERFORMANCE_AUDIT targets for two consecutive weeks; legacy write path retired.

## Phase 4 — Hardening & scale (continuous)

- Battery/OEM matrix regression, fraud analytics (skew windows), tenant onboarding automation, load tests to 10× expected peak, DR restore drills, pentest of API + mobile storage.

## Dependencies & risks

- Backend source availability gates Phase 1 server-side items and Phase 2 migration fidelity.
- Play release cadence (no OTA hotfixes — verified expo-updates disabled) constrains stabilization rollout speed; consider re-enabling expo-updates for JS-only hotfixes after security review.
- iOS background semantics differ from Android (see IOS_PLATFORM_STRATEGY) — sync design already OS-agnostic; avoid schedule commitments that assume WorkManager-like guarantees.
