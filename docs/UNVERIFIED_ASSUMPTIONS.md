# Unverified Assumptions & Open Questions — Timely

Everything below is explicitly **not** established by static APK evidence. Decisions that depend on these items must wait for Phase 0 confirmation (see REENGINEERING_ROADMAP).

## Backend
1. Server technology, framework, runtime and version behind `attendanceapi.anudip.org` — unknown.
2. Database engine/schema server-side, retention, and reporting pipeline — unknown.
3. Authentication design (token format, lifetime, refresh, revocation) — inferred only from a login route and a persistent `@timely` session key; no header/token constants were recovered from Hermes.
4. Server-side duplicate handling and whether any idempotency exists today — unknown; the duplicate-scenario analysis remains hypothesis until backend logs/queries confirm.
5. Whether client-supplied `user_id` is re-authorized on writes — unknown (flagged as potential integrity risk).
6. API latency/error-rate baselines — no measurements taken; all figures in PERFORMANCE_AUDIT are targets, not results.
7. Photo upload mechanics (multipart vs base64 JSON) and server-side storage/EXIF handling — inferred, not verified.
8. Timezone normalization server-side — unknown; fixed `Asia/Kolkata` string exists client-side only.

## APK/packaging
9. Signing certificate subject, validity and key lineage — v2/v3-only signature blocks could not be parsed with available tooling (no apksigner); recorded as unverified.
10. Native library inventory (Hermes/RN/JNI) — ABI splits were absent from this base APK; native layer analysis pending split APKs.
11. Production JS bundle freshness — expo-updates is disabled in this build (verified), but the exact Play release fingerprint vs this APK's version (3.0.6/25) parity is assumed.
12. Pairip integrity coverage details (VM checks beyond license activity) — not reverse-engineered.

## Client behavior requiring runtime confirmation
13. All frontend problems marked *(runtime suspected)* in FRONTEND_AUDIT (list jank, memory peaks, ANRs, battery drain) — need device profiling and Play Vitals/Sentry data.
14. Absence of Axios timeouts/retry interceptors — absence of evidence in string mining, not proof of absence.
15. GPS acquisition strategy details (provider priority, accuracy thresholds, timeouts) — only the blocking UX string is verified.
16. Background-fetch/task-manager task names and cadences — registrations verified to exist; schedules unknown.
17. Geofencing usage — expo-location classes exist; no verified app-level geofence logic.
18. Offline capture policy scope (which punch types may be queued offline) — queue mechanism verified; business policy unconfirmed.

## Organizational
19. Team skill mix (C#/Rust/RN) influencing the Rust-vs-C# weighting — assumed typical availability; recalibrate weights if a Rust-strong team exists.
20. iOS device fleet and Apple developer program constraints — unconfirmed.
21. Multi-tenant requirements breadth (verified app implies one org today; tenant columns are a design provision, not an observed requirement).
