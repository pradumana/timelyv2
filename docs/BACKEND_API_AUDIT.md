# Backend / API Audit — Timely

Basis: static extraction from the Hermes bundle and Kotlin bridge. The backend itself was **not** accessed; no authenticated calls were made. Server-side behavior is marked *unverified* throughout.

## 1. Verified client-side API surface

Base host string found in the bundle: `https://attendanceapi.anudip.org` (Play store URL, Sentry, Expo, vector-icon and support URLs are also present; only this one is plausibly the API origin). Client HTTP stack: **Axios 1.11.0**; JSON body support confirmed (`application/json, text/plain, */*` default header string) and `multipart/form-data` support exists (photo upload path — used for attendance photos is *likely*, not proven).

Endpoints recovered from bundle strings (Hermes concatenates adjacent strings; trailing glued tokens trimmed):

| Endpoint | Method | Purpose (inferred from name + client strings) |
|---|---|---|
| `/api/login` | POST (assumed) | Credential login; failure toast string `Login failed with error:` exists |
| `/api/fetch-center-for-trainer` | GET (assumed) | Centers assigned to trainer |
| `/api/fetch-batch-by-center` | GET (assumed) | Batches per center |
| `/api/fetch-student-by-batch` | GET (assumed) | Members/students per batch |
| `/api/fetchAllDetailsForTrainer` | GET (assumed) | Bulk bootstrap of trainer dataset ("loading data for offline access, Please Wait...") |
| `/api/fetch-attendance` | GET (assumed) | Attendance history per member/batch |
| `/api/fetch-attendance-based-on-currentdate` | GET (assumed) | Today's attendance state |
| `/api/store-attendance-new` | POST (assumed) | Store single attendance record |
| `/api/store-bulk-punchin-out-attendance-new` | POST (assumed) | Store bulk punch-in/out for a batch |
| `/api/offlineSync` | POST (assumed) | Upload queued offline attendance records |
| `/api/offlineSyncBulkPunchInOutAttendance` | POST (assumed) | Upload queued bulk punch rows |
| `/api/app-version-check` | GET (assumed) | Version gate feeding mandatory-update flows |

Two regex validators embedded in the bundle reference `api/login`, `api/offlineSync`, `api/offlineSyncBulkPunchInOutAttendance`, `api/store-attendance…` — corroborating that the client validates response/request URLs against these paths.

Push registration: `https://exp.host/--/api/v2/push/updateDeviceToken` (Expo push service) with the string `Malformed response from server, expected "{ data: { expoPushToken …`" — FCM token → Expo push token registration is client-side verified.

## 2. Authentication and token handling — partially unverified

- Verified: a login screen exists (`/login.tsx` route), a persistent session store key `@timely` exists, and API calls carry `user_id` filters (SQL strings such as `(admin) AND user_id = ?`).
- Not found in the bundle strings: any `Authorization` header constant, `Bearer` usage (only library-internal Sentry strings matched), refresh-token markers, or logout/token-expiry handling strings. Hermes may store such constants in ways our string mining missed, so this is **unverified, not disproven**.
- Open questions requiring backend/source access: token type (JWT? opaque?), expiry/refresh policy, whether attendance writes re-authenticate after expiry, and how `user_id` is authorized server-side (trusting client-supplied `user_id` would be a server-side integrity risk).

## 3. Observed reliability-relevant client behavior

- Retry/backoff: only the native WorkManager path shows explicit backoff (exponential, 30 s initial, see Attendance RCA). No Axios-level retry interceptor markers were found beyond generic `retry-after`/Sentry internals — *treated as absent in the JS layer, unverified*.
- Timeouts: no Axios timeout configuration strings were recovered — *assume defaults (~none for fetch-based Axios in RN) until source access*.
- Caching/pagination: no pagination markers found for student/attendance fetches; the client instead appears to bulk-download trainer datasets and cache them in SQLite ("loading data for offline access"). Large-batch UI strings (`VirtualizedList` performance warning present in RN runtime) hint at big in-memory lists.
- Concurrency: attendance upload can originate from (a) foreground JS, (b) the WorkManager-triggered headless task `TimelyAttendanceImmediateSync`, and (c) background fetch/task-manager tasks registered via `registerTaskAsync`. Overlap of these channels is a plausible duplicate-submission vector (see RCA).

## 4. Backend technology

No evidence in the APK identifies the server stack (framework, language, database). `attendanceapi.anudip.org` returning specific `/api/…` routes with kebab-case names is consistent with a PHP/Laravel or Node-style backend but this is pure conjecture — recorded in UNVERIFIED_ASSUMPTIONS.md.

## 5. Information required from the backend team

1. Framework/runtime/versions, hosting topology, and DB engine of `attendanceapi.anudip.org`.
2. OpenAPI/Postman collection for the endpoints above; request/response schemas.
3. Auth design: token format, lifetime, refresh flow, server-side session revocation.
4. Attendance write path: validation, duplicate handling, idempotency support, timezone normalization (`punch_time` semantics), photo storage path.
5. Rate limits, timeouts, LB/CDN fronting the API; TLS configuration and certificate pinning expectations.
6. Server logs/metrics availability for p50/p95/p99 latency and error rates.
7. Whether `user_id`/`batch_id` values are re-validated server-side on every write.

## 6. Findings summary

| # | Finding | Severity | Evidence |
|---|---|---|---|
| B1 | No evidence of client-side request timeout configuration | High | absent in bundle strings (unverified absence) |
| B2 | No evidence of JS-level retry with backoff for attendance writes | High | absent; WorkManager retry is the only verified retry path |
| B3 | Unpaginated bulk dataset fetch (`fetchAllDetailsForTrainer`) drives slow logins on large trainers | Medium | endpoint name + "loading data for offline access" UX string + SQLite cache tables |
| B4 | Auth/token mechanics invisible to static analysis | Medium | no header constants recovered |
| B5 | Duplicate-submission channels overlap (foreground + headless + background fetch) | High | WorkManager module + task-manager registration strings |
| B6 | No certificate pinning observed | Medium | OkHttp present but no pinning markers in strings |
