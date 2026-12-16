# Proposed Target Architecture — Timely v2

Principle: simplest architecture that satisfies attendance accuracy, sync reliability, performance and dual-platform support. One deployable backend service, one database, one object store; optional add-ons (Redis, messaging) introduced only when justified by measured need.

## 1. Component responsibilities

| Component | Technology | Responsibility |
|---|---|---|
| Mobile app (Android + iOS) | React Native + TypeScript on Expo (LTS SDK), expo-router, OP-SQLite/WatermelonDB-style local store | Login, batch/student selection, punch capture (intent-first), offline outbox, photo capture, sync status UI, notifications |
| Web dashboard | React 19 + TypeScript (Vite) | Admin/trainer reporting, attendance reconciliation, corrections approval, tenant management |
| API service (single deployable) | ASP.NET Core (LTS) Web API; Dapper for attendance writes; EF Core for admin CRUD; Polly; Serilog + OpenTelemetry | Auth, tenant scoping, reference-data delta feeds, idempotent attendance ingestion, outbox-drain acknowledgment, reconciliation endpoint, reporting queries |
| Background workers (in-process hosted services initially) | `BackgroundService` workers | Expo push dispatch, reconciliation sweeps, stale-outbox alerting, nightly attendance-day rollups, photo post-processing |
| Database | PostgreSQL 16+ (RLS for tenant isolation) | System of record per DATABASE_ANALYSIS schema |
| Object storage | S3-compatible (bucket per tenant prefix) | Attendance photo blobs; presigned uploads/downloads |
| Push | Expo push service (FCM/APNs) | Sync nudges, mandatory-update prompts (non-blocking), supervisor alerts |
| Cache/queue (deferred) | Redis / RabbitMQ — **not in phase 1** | Add Redis only for measured hot reads (session/token introspection) or rate limiting; add RabbitMQ only if push/report fan-out outgrows in-process workers |

## 2. Architecture diagram

```mermaid
flowchart LR
  subgraph Clients
    A[Android app RN/Expo]
    I[iOS app RN/Expo]
    W[Web dashboard React]
  end
  subgraph Edge
    LB[Load balancer / TLS]
  end
  subgraph Backend[ASP.NET Core single service]
    API[REST API + OpenAPI]
    AUTH[Auth: JWT access+refresh, per-tenant claims]
    ING[Idempotent attendance ingestion]
    SYNC[Delta sync endpoints + outbox ack]
    REP[Reporting queries]
    BGW[BackgroundService workers]
    HUB[SignalR hub for dashboard]
  end
  DB[(PostgreSQL + RLS)]
  S3[(Object storage photos)]
  PUSH[Expo push FCM/APNs]
  OBS[OpenTelemetry → Grafana/Loki]
  A --> LB
  I --> LB
  W --> LB
  LB --> API
  API --> AUTH
  API --> ING
  API --> SYNC
  API --> REP
  HUB --> W
  ING --> DB
  SYNC --> DB
  REP --> DB
  BGW --> DB
  BGW --> PUSH
  API --> S3
  BGW --> S3
  API -.telemetry.-> OBS
  BGW -.telemetry.-> OBS
```

## 3. Attendance event data flow

```mermaid
sequenceDiagram
  participant U as Trainer (App)
  participant L as Local SQLite outbox
  participant WM as OS scheduler (WorkManager/BGTaskScheduler)
  participant API as Attendance ingestion API
  participant DB as PostgreSQL
  U->>L: 1. Punch tap → event row (ULID id, client_ts, batch/member ids) committed locally <300ms
  U->>U: 2. UI shows Queued state instantly
  L-->>API: 3. Sync channel (foreground drain / scheduled worker / push nudge) POSTs chunk with Idempotency-Key per event
  API->>DB: 4. BEGIN; INSERT ... ON CONFLICT (tenant,idempotency_key) DO NOTHING; capture server_ts
  DB-->>API: 5. per-event ack {eventId, accepted|duplicate|rejected, serverTs}
  API-->>L: 6. Ack list → app marks rows synced, stores server_ts
  API->>DB: 7. Upsert attendance_days rollup (worker)
  API->>PUSH: 8. Optional supervisor/notification fan-out
```

## 4. API boundaries

- `/auth/login`, `/auth/refresh`, `/auth/logout` — short-lived access JWT + rotating refresh, tenant claims.
- `/sync/reference?entity=center|batch|member&since=` — cursor deltas replacing bulk `fetchAllDetailsForTrainer`.
- `/attendance/events:batch` — idempotent chunk ingestion (≤50 events), per-event results.
- `/attendance/days?member=&from=&to=` — authoritative daily state for calendar/history UI.
- `/attendance/reconcile?date=` — day-hash comparison endpoint for local-vs-server repair.
- `/photos:presign` — presigned object-storage upload; events reference keys only.
- `/admin/*` — tenant/user/center/batch administration, correction approvals, exports.
- Versioned under `/v1/`, OpenAPI-generated TS clients, contract tests in CI.

## 5. Authentication, authorization, tenant isolation

- OIDC-ready JWT auth; refresh rotation with revocation table; mobile clients keep tokens in secure storage (Keychain/Keystore), never in AsyncStorage.
- Every data table carries `tenant_id`; Postgres RLS policies enforce isolation even under app bugs; service connections run with non-superuser roles.
- Role model mirrors verified business roles (trainer/admin/student) with server-side authorization on batch/member scoping — client-supplied `user_id` never trusted.

## 6. Notification infrastructure

Expo push tokens (verified existing integration) with server-side channel discipline: distinct channels for sync status, update prompts, and supervisor alerts; silent pushes reserved for sync nudges (APNs `content-available` with OS-scheduled drain — never relied upon for correctness).

## 7. Observability

- OpenTelemetry traces spanning app spans (punch flow) → API → SQL; Sentry retained on mobile.
- RED/USE dashboards per endpoint; business metrics: sync completion rate, outbox age p95, duplicate-rejected count, crash-free sessions.
- Centralized logs (Loki or equivalent) with tenant/user correlation IDs; PII-minimized.

## 8. Infrastructure & CI/CD

- Docker images for API + workers; blue/green deploys behind load balancer; EF migration bundles gated in pipeline.
- CI: unit + contract + integration (Testcontainers PostgreSQL) + mobile detox/e2e smoke on device farm.
- Environments: dev, staging, prod; secrets in vault/CI OIDC — never in repo.

## 9. Deferred complexity (explicitly out of phase 1)

Kubernetes, microservice split, RabbitMQ, Redis caching, multi-region. Justification triggers documented per component (e.g., Redis when token introspection p95 > 50 ms at target RPS; queue when push fan-out worker p95 > 5 s).
