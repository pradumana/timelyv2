# Executive Summary — Timely Technical Investigation & Re-engineering Proposal

## What Timely is (verified)

Timely (package `com.anudip.timely`, v3.0.6 / versionCode 25, Anudip Foundation) is a trainer-facing attendance app built with **React Native + Expo SDK 54** (Hermes bytecode, New Architecture, expo-router). It caches centers/batches/members in local SQLite, captures attendance punches with photo + GPS, queues offline events (`sync` flags), and drains them via three channels: foreground JS sync, a native Kotlin WorkManager bridge that launches a React Native headless task, and expo background-fetch tasks. Notifications run through Expo push/FCM; crash telemetry through Sentry; updates through Play in-app updates with a server version gate (OTA updates disabled). The backend host embedded in the client is `attendanceapi.anudip.org`; its stack is unknown and was never accessed.

## Top verified risks (evidence in linked audits)

1. **Attendance duplication is structurally possible**: per-row uploads without any idempotency mechanism observable client-side, three overlapping sync channels, and a worker that retries the whole headless run when a latch times out (5-minute wait after up to a 240-second headless task). (ATTENDANCE_ROOT_CAUSE_ANALYSIS.md)
2. **Attendance can lag or go missing**: sync depends on a background chain that may cold-start the entire React context under OEM battery restrictions, using WorkManager policy KEEP (fresh enqueues can be swallowed by stale queued work) and 30-second backoff. (same doc)
3. **Device clocks and TEXT timestamps are trusted**; server-authoritative time, skew audit, and timezone normalization are absent from the verified data model. (DATABASE_ANALYSIS.md)
4. **Performance debt is measurable-in-advance**: photos stored as TEXT inside SQLite rows, `studentList` JSON blobs per row, blocking GPS wait in the punch flow, blocking startup version-check gate, bulk trainer-dataset downloads. (FRONTEND_AUDIT.md, PERFORMANCE_AUDIT.md)
5. **Security hygiene gaps**: `allowBackup=true` over an attendance/session database, unverified token storage (likely JS AsyncStorage), no cert pinning markers, over-broad permissions. (SECURITY_AUDIT.md)

## Key recommendations

- **Backend: adopt C# / ASP.NET Core (LTS) + PostgreSQL**, not Rust. Weighted decision matrix (correctness tooling, maintainability, hiring, background jobs, dashboards): C# ≈ 8.9 vs Rust ≈ 6.6. Rust's throughput advantage addresses no verified bottleneck. (RUST_VS_CSHARP_COMPARISON.md)
- **Mobile: stay on React Native + TypeScript** and build the iOS target from the same Expo codebase with an iOS-specific sync scheduler (BGTaskScheduler + push nudges) — iOS cannot replicate WorkManager semantics, and the offline-first design is deliberately OS-agnostic. A web admin dashboard reuses the same TypeScript domain layer. (IOS_PLATFORM_STRATEGY.md, PROPOSED_ARCHITECTURE.md)
- **Data/sync design**: append-only attendance events with client ULIDs, server-assigned timestamps, `Idempotency-Key` ingestion with per-event acks, durable SQLite outbox with bounded exponential backoff, reconciliation endpoint, photos in object storage. (DATABASE_ANALYSIS.md)
- **Sequence**: Phase 0 evidence completion (backend source, device baselines, split APKs) → Phase 1 stabilization shipped inside the current app (photos out of DB, sync ack semantics, non-blocking punch flow, permission/backups fixes) → Phase 2 new backend core → Phase 3 client rebuild slices + iOS + web → Phase 4 hardening. Each phase has exit criteria tied to the measurable targets. (REEGINEERING_ROADMAP.md)

## Explicit honesty statement

No performance numbers were measured (no device/backend access yet); all figures are targets. Every verified fact is separated from assumptions in UNVERIFIED_ASSUMPTIONS.md (21 open items), and backend claims are limited strictly to client-observable API surface. No credentials, DSN keys, or employee data appear in these reports.

## Deliverables in this workspace

APK_ANALYSIS.md · FRONTEND_AUDIT.md · BACKEND_API_AUDIT.md · ATTENDANCE_ROOT_CAUSE_ANALYSIS.md · PERFORMANCE_AUDIT.md · DATABASE_ANALYSIS.md · RUST_VS_CSHARP_COMPARISON.md · IOS_PLATFORM_STRATEGY.md · PROPOSED_ARCHITECTURE.md (with Mermaid diagrams) · SECURITY_AUDIT.md · REENGINEERING_ROADMAP.md · TESTING_STRATEGY.md · UNVERIFIED_ASSUMPTIONS.md — plus distilled extraction artifacts under `evidence/` (`apk/`, `kotlin/`, `bundle/`, `sqlite/schema.sql`). The original `Timely.apk` is untouched (SHA-256 recorded in APK_ANALYSIS.md).
