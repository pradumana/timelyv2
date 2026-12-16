# Testing Strategy — Timely

## 1. Verification approach for each investigation finding

| Finding class | Verification method |
|---|---|
| Attendance duplicates (RCA) | Backend duplicate-rejected counters on idempotency keys; chaos tests: kill app mid-sync; replay same chunk 5× expecting one canonical row |
| Sync latency | Instrumented outbox age telemetry + staged network shaping (2G/3G profiles, 100% loss windows) |
| Timestamp correctness | Unit tests over timezone matrix (IST offsets, DST-irrelevant but UTC boundaries included) comparing client_ts vs server_ts capture; device clock skew fixture tests |
| Photo migration | On-device migration test: pre-seeded DB with base64 rows → post-migration rows contain references and files exist |
| Battery/OEM background reliability | Device farm matrix (stock Android, MIUI, ColorOS, EMUI) with Doze/App Standby forced; assert outbox drains within target after reconnect |
| Security fixes | `adb backup` extraction test (S1), pinning proxy tests (S3), token storage inspection (S4), manifest permission diff in CI (S6/S11), cleartext config assertion (S10) |

## 2. Backend test layers (target C# service)

- Unit: idempotency conflict handling, authorization scoping (tenant/user/batch), timestamp policy, reconciliation hashing.
- Integration (Testcontainers PostgreSQL): ingestion transactions, RLS isolation probes across tenants, delta cursors, rollup jobs.
- Contract: OpenAPI schema frozen per release; generated TS client compiled against mock server to prevent client drift.
- Load: k6/NBomber profiles reproducing morning burst (attendance writes) and reconnect storms (chunked drains from thousands of queued events) — target p95 ≤ 500 ms with headroom ×10.
- Migration/ETL verification: legacy→target row-count + business-key equality checks, sampled photo integrity.

## 3. Mobile test layers

- Unit (TS): outbox state machine (queued→uploading→acked/failed/quarantined), retry backoff with jitter determinism, ULID generation, offline schema migrations.
- Component: route screens with mocked API clients; sync badge states.
- E2E (Detox/Maestro on device farm): login→batch select→punch in→airplane mode→punch out→reconnect→verify server receipt via admin API; duplicate tap race test; camera permission denied path; GPS timeout path.
- Platform-specific suites: Android WorkManager constraints; iOS BGTaskScheduler registration + foreground drain; push nudge handling on both.

## 4. Business-acceptance tests

- Trainer marks attendance for a 40-student batch in ≤ 60 s end-to-end including photo capture.
- Offline day: punches recorded with queued state; after 8 h offline and reconnect, server rows equal local rows via `/attendance/reconcile`.
- Correction flow: trainer-approved final punch-out updates daily rollup with full audit trail (matches verified business rule).
- Mandatory update prompt never blocks a queued punch from being written locally.

## 5. Continuous verification

- CI gates: schema migration dry-run, contract tests, permission manifest diff, bundle-size budget (Hermes bundle ≤ current 5.4 MB baseline −10% after icon/font pruning).
- Production canaries: duplicate-rate and sync-completion dashboards alerting on regression beyond thresholds; Sentry release health tagging per cohort during phased rollout.
