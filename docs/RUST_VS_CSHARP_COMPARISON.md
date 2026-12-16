# Rust vs C# (.NET) Backend Evaluation — Timely

Scope: replacing the current unverifiable backend (`attendanceapi.anudip.org`) with a first-principles attendance platform. Evaluation is grounded in the verified workload profile from APK analysis: low-to-moderate write throughput (attendance punches), bursty sync uploads (chunked batches), read-heavy reporting, offline queue drains, push fan-out, photo ingest, multi-tenant org scoping.

## 1. Workload reality check (from evidence)

- Peak attendance writes concentrate in narrow morning/evening windows; volumes are human-scale (trainers × batches), not internet-scale.
- The hard problems are correctness problems: idempotency, timestamps, duplicate prevention, conflict/reconciliation, auditability — plus integration breadth (FCM/Expo push, object storage, SSO, reporting exports).
- Latency SLOs are seconds, not microseconds (see PERFORMANCE_AUDIT targets: API p95 ≤ 500 ms).

Conclusion preview: neither backend's raw throughput is the binding constraint. Engineering velocity, hiring, transactional correctness tooling, and long-term maintenance dominate.

## 2. Option comparison

| Dimension | Rust (Axum/Actix + Tokio + SQLx) | C# (ASP.NET Core + EF Core/Dapper + BackgroundService + SignalR) |
|---|---|
| Concurrency model | Tokio; superb saturated-load efficiency | Kestrel + async/await; excellent, more-than-sufficient |
| Memory footprint | Lowest (tens of MB) | Higher but bounded; fine at this scale |
| Attendance event ingestion | Manual pipeline; SQLx compile-checked SQL; explicit transaction control | EF Core change-tracking or Dapper raw SQL; transactions idiomatic |
| Idempotency/ACID patterns | Hand-rolled (unique keys, advisory locks, outbox pattern by hand) | Built-in patterns + EF migrations; `IHostedService` retries via Polly; strong ecosystem for outbox/queues (MassTransit/Cap) |
| Background jobs | Tokio tasks / separate workers; no standard job framework (custom scheduling) | `BackgroundService`, hosted services, mature cron/quartz options; Hangfire for dashboards |
| Real-time notifications | Rust WS libraries exist (tungstenite/axum WS); FCM HTTP calls fine either way | SignalR is best-in-class for web dashboards; FCM integration straightforward |
| Offline sync endpoints | Same REST surface either way | Same |
| Reporting | SQL-centric; build with SQL views either way | Mature reporting/EF tooling; easier Excel/CSV paths |
| Multi-tenancy | Enforced via app-layer + Postgres RLS (fully supported) | Same capability, plus framework-level tenant middlewares already standardized |
| Development speed | Slower: borrow-checker discipline, longer iteration cycles, fewer batteries | Faster: rich framework defaults, DTO validation, OpenAPI generation (Swashbuckle/NSwag), auth scaffolding |
| Hiring/maintenance for an NGO-scale org | Rust hiring is scarce and expensive; bus-factor risk | Very large talent pool; juniors can contribute safely |
| Observability | tracing + OTel (good, more wiring) | OTel + Serilog + health checks; first-class |
| Upgrade cadence risk | Frequent ecosystem churn (async traits, sqlx versions) | LTS releases (current pattern: yearly LTS with 3-year support); predictable |
| Photo/object storage | S3 SDKs both; equal | Equal |

## 3. Weighted decision matrix

Weights reflect Timely priorities: attendance accuracy/reliability first, then maintainability/cost, then performance headroom, then ecosystem/integration, then raw throughput.

| Criterion (weight) | Rust score /10 | C# score /10 |
|---|---|---|
| Attendance correctness tooling (0.25) | 8 — compile-time SQL checks, but idempotency/outbox hand-built | 9 — transactions/migrations/Polly patterns standardized |
| Maintainability & bus factor (0.20) | 5 | 9 |
| Development velocity/time-to-frontend-parity (0.15) | 6 | 9 |
| Performance headroom (0.10) | 10 | 8 |
| Background jobs & scheduling (0.10) | 6 | 9 |
| Real-time/web-dashboard support (0.05) | 6 | 9 (SignalR) |
| Ecosystem (auth libs, admin UIs, docs, hiring) (0.10) | 6 | 9 |
| Observability (0.05) | 8 | 9 |
| **Weighted total** | **6.5** | **8.9** |

Weighted totals: Rust ≈ 6.55, C# ≈ 8.90.

## 4. Recommendation

**Adopt C# / ASP.NET Core (.NET LTS) with PostgreSQL** as the target backend: ASP.NET Core Web API, Dapper for hot attendance-write paths, EF Core for reference/admin CRUD, BackgroundService workers for sync drain notifications and reconciliation jobs, SignalR for the web dashboard, Polly retry policies, Serilog + OpenTelemetry.

Rust remains justified only if (a) a proven sub-millisecond hot path emerges (none exists here), or (b) the org commits to Rust hiring. Recommended hybrid instead: keep the heavy-lifting helpers where C# is weak nowhere — i.e., no Rust service initially. If a high-volume reconciliation/replay job later becomes CPU-bound, evaluate a small Rust worker then; introducing it now adds operational surface without addressing any verified bottleneck.

## 5. Guardrails either way

- Server-authoritative timestamps, idempotency keys, per-event acks (see DATABASE_ANALYSIS).
- Contract-first API (OpenAPI) with generated TS clients for the RN app.
- Blue/green deploys with schema migrations gated by EF migration bundles.
