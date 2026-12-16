# Frontend Audit — Timely Android

Sources: route tokens recovered from the Hermes bundle, decoded manifest, decompiled Kotlin bridges, and user-facing strings embedded in the bundle. Runtime profiling (frames, memory) was **not** possible without a device; items marked *(runtime suspected)* need instrumentation to confirm.

## 1. Verified screen inventory (expo-router routes)

| Route | Screen | Verified supporting evidence |
|---|---|---|
| `/index.tsx` | Entry/redirect shell | route token |
| `/loader.tsx` | Startup gate: version check + session bootstrap ("Updating… / App Version isn't a one…") | route token + version-check endpoint + update event names |
| `/login.tsx` | Login | route token + `Login failed with error:` string |
| `/_layout.tsx` | Root providers (auth/context) | route token + `Auth must be used within an AuthProvider` library string |
| `/(tabs)/_layout.tsx` | Tab bar shell | route token |
| `/(tabs)/index.tsx` | Home/attendance dashboard (trainer batch picker, punch actions) | route token + punch strings (`punchInSingle`, `punchInGradient`, `punchOut`) |
| `/(tabs)/calendar.tsx` | Attendance history/calendar | route token + `react-native-calendars` + `calendars` SQLite table |
| `/(tabs)/profile.tsx` | Profile/settings | route token + cache-purge strings |

Embedded flows inside these screens (verified via strings/permissions): camera capture for attendance photos (expo-camera, `Use this photo`), barcode/QR member scanning (ML Kit), image cropping (CanHub), notification handling (`@timely/mandatory-update`, `@timely/play-update-required`), offline cache bootstrap, attendance sync status notifications, and a trainer-approved punch-out correction flow ("The final punch out time will be set by your trainer when your request is approved").

## 2. Verified frontend problems and risks

| # | Problem | Evidence | Severity | Impact |
|---|---|---|---|---|
| F1 | Heavy startup gate before login (loader route runs version check against `/api/app-version-check` on cold start) | loader route + endpoint | Medium | Slower time-to-login on slow networks; a stalled check blocks entry |
| F2 | Startup initialization cost: Sentry init+perf providers, Pairip integrity checks, Firebase, ML Kit init, WorkManager, Coil, Room invalidation service, plus RN bridge bring-up | manifest provider order, Application class | Medium | Long cold start; must be measured on-device |
| F3 | Bulk offline bootstrap ("loading data for offline access, Please Wait…") downloads whole trainer dataset before first use | endpoint + UX string | High | Poor perceived performance for large trainers; wasted bandwidth |
| F4 | Attendance photos persisted as TEXT inside SQLite rows | `image TEXT` columns in both attendance tables | High | DB bloat, slow queries/backup, risk of row-size limits; memory spikes when decoding |
| F5 | `studentList` JSON blob stored per bulk attendance row | schema | Medium | Row-level JSON rewriting on partial updates; sync payloads balloon |
| F6 | Non-virtualized or slow large lists possible in student list UI | RN `VirtualizedList … slow to update` runtime warning present in bundle | Medium *(runtime suspected)* | Jank on batch screens |
| F7 | Location acquisition blocks the punch flow ("Fetching location… Please wait…") | UX string | Medium | Users wait on GPS lock before attendance registers; perceived "attendance delay" |
| F8 | Sync status communicated via notifications only ("Offline attendance is being synced.", "records synced. We'll notify you…", "Offline attendance sync failed.") | UX strings + notification channel | Medium | No in-app sync status/pending count; users can't self-verify upload state |
| F9 | Generic error surfacing ("Login failed with error:", "Please check your network connection and try again.") | UX strings | Low | Weak diagnostics for field staff |
| F10 | Mandatory-update flow can hard-block app usage | `@timely/mandatory-update`, `/loader.tsx` gating | Medium | Users on stale versions cannot mark attendance until Play update completes |
| F11 | Duplicate action channels for sync (foreground JS, headless task, background fetch) | Kotlin module + task registration strings | High | Retry storms/duplicate submissions (see RCA) |
| F12 | `allowBackup="true"` with sensitive local DB/keystore | manifest | High | Attendance data/session may leak via adb backups on debuggable-ish scenarios |
| F13 | Foreground-service notification channel re-created on each worker run; sync notifications are `setOngoing` | AttendanceSyncWorker | Low | Notification noise |
| F14 | RECORD_AUDIO + WRITE_EXTERNAL_STORAGE + SYSTEM_ALERT_WINDOW permissions requested though not evidenced in flows | manifest | Low | Play review friction; least-privilege violation |

## 3. UX improvement proposals (business rules unchanged)

1. Show a persistent sync badge (pending uploads count) on Home/Calendar; expose per-record sync state already stored in `sync` columns.
2. Make location acquisition non-blocking: capture punch intent immediately with a provisional timestamp, attach GPS when available, and clearly mark GPS-attached vs GPS-less records per policy.
3. Replace blocking "loading data…" bootstrap with background incremental sync plus skeleton screens; allow login → cached last-known data immediately.
4. Split photo capture UX: keep photo optional-later flow (store file reference, not base64) so a failing camera/permission never blocks attendance.
5. Add optimistic UI for punch-in/out with explicit queued state, and idempotent retry semantics visible to the user ("Uploading attempt 3/5").
6. Reduce startup gate: run version-check asynchronously and only hard-block on verified mandatory versions.
7. Provide actionable offline states: last sync time, retry-now button, and connectivity diagnostics.
8. Trim manifest permissions to CAMERA, location (fine/coarse), POST_NOTIFICATIONS, foreground-service-location, boot, network state.

## 4. Explicitly not verifiable from static analysis

Frame-time/jank metrics, crash rates, memory curves, ANRs, battery drain, actual navigation transitions, and any screen not represented by a route token or embedded string. These require the runtime measurement plan in PERFORMANCE_AUDIT.md and TESTING_STRATEGY.md.
