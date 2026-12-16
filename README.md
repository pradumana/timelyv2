# Timely v2 — Re-engineering Workspace

Investigation is complete; this workspace is now organized for the rebuild. No implementation code has been written yet (per the agreed investigation-first rule).

## Layout

| Path | Purpose |
|---|---|
| `Timely.apk` | Original Android APK (v3.0.6, versionCode 25, `com.anudip.timely`). **Never modify.** SHA-256: `fdc5034d9d1a5e306f377e35f2cf567d3131e59f33eae32a37f714799f4c4da1` |
| `docs/` | All 14 audit/decision documents. Start with `EXECUTIVE_SUMMARY.md`. `PROPOSED_ARCHITECTURE.md` holds the target design + Mermaid diagrams; `REENGINEERING_ROADMAP.md` holds phased plan with exit criteria. |
| `evidence/` | Compact, rebuild-relevant extraction evidence (see `evidence/README.md`). The 843 MB regenerable dumps (`apk_extracted/`, `jadx_out/`, `apktool_out/` smali/resources) were deleted. |
| `app/` | Target React Native + Expo (TypeScript) mobile app — Android + iOS. Empty until Phase 1/3 begins. |
| `backend/` | Target ASP.NET Core (LTS) + PostgreSQL service per `docs/RUST_VS_CSHARP_COMPARISON.md`. Empty until Phase 2 begins. |
| `web/` | Target React + TypeScript admin dashboard. Empty until Phase 3 begins. |
| `infra/` | Docker, CI/CD, migration bundles, observability config (Phase 2+). |

## Verified legacy facts the rebuild must preserve or fix

- Offline attendance queue exists (`sync` flag rows) but lacks idempotency keys, per-event server acks, and a single sync channel — fix in the rebuild (`docs/ATTENDANCE_ROOT_CAUSE_ANALYSIS.md`).
- Local schema parity reference: `evidence/sqlite/schema.sql` (six tables; photos and `studentList` blobs in-row are known defects to replace).
- Native sync bridge behavior (WorkManager → headless RN task) is documented in `docs/` and its decompiled source kept in `evidence/kotlin/`.
- Client API surface (`/api/login`, `/api/fetch-*`, `/api/store-*`, `/api/offlineSync*`, `/api/app-version-check` on `attendanceapi.anudip.org`): see `docs/BACKEND_API_AUDIT.md` — server behavior remains unverified.

## Next action (awaiting approval)

Phase 0 evidence completion, then Phase 1 stabilization or direct Phase 2 backend core — per `docs/REENGINEERING_ROADMAP.md`.
