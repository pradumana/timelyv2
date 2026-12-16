# Attendance Root-Cause Analysis — Timely

Basis: verified static evidence (decompiled Kotlin sync bridge, SQLite DDL/queries, UX strings, endpoints). Every scenario below is analyzed against that evidence; nothing is labeled an actual production defect without a reproducible trace or log confirmation.

## 1. Verified attendance pipeline (as built)

1. Trainer opens Home tab → picks center → batch → student list (cached SQLite, refreshed from `/api/fetch-*` endpoints).
2. Punch action captures location ("Fetching location… Please wait…"), optionally photo (expo-camera / image cropper), writes locally:
   - per-member row in `attendances` (`attn_type`, `punch_in`/`punch_out`, `image`, `lat/long`, `sync=0`), or
   - per-batch row in `bulkattendance` (`punch_time`, `type`, `studentList` JSON, `sync=0`).
3. Upload paths (three concurrent-capable channels):
   - foreground JS sync (UX strings: "Offline attendance batch started", "Offline attendance sync completed/failed");
   - WorkManager unique work `timely-immediate-attendance-sync` (KEEP policy, network-constrained, expedited-fallback, exponential backoff 30 s) → spawns RN headless task `TimelyAttendanceImmediateSync` (240 s timeout) → JS reads `sync=0` rows → POSTs `/api/offlineSync` and `/api/offlineSyncBulkPunchInOutAttendance` → calls native `AttendanceSyncWorkManager.complete(workId, success)`;
   - expo background-fetch/task-manager jobs (registered via `registerTaskAsync`; boot receiver present).
4. Calendar tab renders daily state from local `calendars`/`attendances` tables; trainer-approved punch-out corrections exist server-side ("final punch out time will be set by your trainer when your request is approved").

## 2. Root-cause table

| Problem | Evidence | Possible root cause | Severity | Proposed solution |
|---|---|---|---|---|
| Duplicate punch submissions on retry | No `Authorization`/idempotency markers in bundle; three upload channels; `sync` flag flipped only after server ack; worker `Result.retry()` after latch timeout re-runs headless task | Headless task may POST successfully but be killed before marking rows synced (240 s latch expiry) → retry replays same rows; concurrent foreground+headless sync double-sends | High | Server-side idempotency keys per event (ULID), single sync channel (one unique WorkManager chain, REPLACE policy), mark-synced only on 2xx ack, plus DB unique index `(member, kind, day)` |
| Attendance appears late (minutes) | Worker waits up to 5 min latch; headless task may cold-start full React context (bridgeless `ReactHost.start()`); backoff base 30 s with KEEP policy keeps stale queued work | Cold RN bring-up + WorkManager scheduling latency + KEEP swallowing fresh enqueues behind backoff-window work | High | Replace JS headless sync with a native Kotlin sync path (Room + Retrofit) or at minimum a pre-warmed headless bundle; use APPEND_OR_REPLACE unique work and shorter backoff (10 s) with jitter; post foreground expedited work immediately |
| Server never receives event | `sync=0` rows only uploaded via the channels above; battery-optimized devices defer WorkManager; no row-level retry counters | OEM background restrictions suppress WorkManager/headless JS entirely until app reopen | High | FCM data-message "sync nudge", foreground drain on app open, expedited work, user-facing pending-sync badge prompting open-app |
| Local record exists, server lacks it | Same `sync=0` mechanism; cache purge strings imply known unreliability ("synced students attendance data deleted successfully!") | Silent partial failure: some rows fail (HTTP error) but batch marked synced, or rows written to second table (`bulkattendance`) whose sync path failed | High | Per-row ack; atomic per-event status transitions; sync audit log client+server; reconciliation pull endpoint comparing day hashes |
| Sync works sometimes, fails sometimes | UX strings include explicit failure copy; worker catches all exceptions → `retry()`; no JS retry/backoff markers | Network-dependent flakiness with unbounded WorkManager retries and no circuit breaker; possible auth expiry mid-sync (no refresh markers found) | High | Bounded retries with backoff + circuit breaker; token refresh interceptor; server returns per-row results; alerting on stuck-outbox age |
| Incorrect timestamps | `punch_in/punch_out/punch_time` TEXT columns; `Asia/Kolkata` moment usage client-side; no server-clock correlation markers | Device clock trust plus TEXT formatting variance (offset vs naive) | High | Server assigns authoritative `server_ts`; client sends device TS only as metadata; all storage/transport in UTC ISO-8601; render in Asia/Kolkata |
| Background/close-app check-in loss | Headless-task path exists exactly for this, but depends on WorkManager + RN context bring-up | Killing during 240 s window; Doze deferral; unhandled JS crash in headless task leaves latch to time out | High | Native sync path decoupled from JS runtime; persist punch intent immediately in SQLite before any network; test matrix across OEM battery policies |
| GPS delays blocking check-in | Blocking UX string "Fetching location… Please wait…" | Punch waits for location lock; poor accuracy prolongs wait | Medium | Timeboxed (e.g. 10 s) location fetch with last-known fallback + attach-later policy; store accuracy value |
| Mandatory update blocks attendance | `/loader.tsx` + `/api/app-version-check` + `@timely/mandatory-update`, `@timely/play-update-required` | Gate waits on network during startup; Play in-app update flow adds latency | Medium | Async gate; cache decision; allow attendance write during update confirmation window |
| Bulk payload size/latency | `studentList TEXT` + `image TEXT` per row posted to bulk endpoints | Multi-MB JSON/multipart bodies on flaky mobile links → timeouts/retries | Medium | Chunked uploads (≤50 events/request), photos to object storage with separate upload queue |
| Clock manipulation risk | No anti-tamper beyond Pairip wrapper; TEXT timestamps | Users can alter device time to fake punch hours | Medium | Server-side plausibility windows, device time zone + skew audit columns, flag outliers |
| No geofence validation evidence | expo-location geofencing classes exist; no geofence strings in JS beyond library code | Location may be recorded but not validated against center coordinates | Medium | Enforce server-side distance check against center geofence when policy requires |

## 3. Scenario-by-scenario assessment

- **A. Check-in recorded late.** Plausible mechanism verified in code paths: WorkManager KEEP + 5-minute latch + headless RN cold start + 30 s backoff. Confirm with Sentry traces/WorkManager diagnostics; treat as high-priority engineering target.
- **B. Server never receives event.** Consistent with suppressed background execution or headless-task failure before ack; no evidence of a server-side drop — backend logs needed to attribute.
- **C. Multiple submissions from retries.** Mechanism exists (latch timeout replays; channel overlap). Not proven in production data; requires duplicate-rate query on backend.
- **D. Visible locally, absent server-side.** Matches partial-failure paths; the presence of cache-purge UX implies field reports of this class.
- **E. Intermittent sync.** Expected under network variance given no verified client retry/backoff in JS; WorkManager retry is the sole verified backoff.
- **F. Wrong timestamps.** TEXT timestamps + device clock reliance make this structurally possible; confirm via comparing `punch_time` with server receive time.
- **G. App closed/background check-in.** Supported only through WorkManager/headless JS; fragile on aggressive OEMs; needs device-matrix testing.
- **H. Temporary no connectivity.** Offline write is supported by design (`sync=0` queue); risk concentrates in upload reliability, not capture.

## 4. Immediate (no-rewrite) mitigations

1. Change unique-work policy KEEP → `APPEND_OR_REPLACE` and reduce backoff base to 10 s; keep expedited work.
2. Mark rows synced only on per-row 2xx; process uploads in chunks; never mark a whole batch on aggregate success.
3. Add `Idempotency-Key` header (row ULID) — server change, minimal surface.
4. Persist punch intent before GPS/photo capture; attach enrichments asynchronously.
5. Drain outbox on app foreground; surface pending count in UI.
6. Timebox GPS acquisition with last-known fallback.
7. Ship Sentry breadcrumbs around headless sync steps (Sentry already integrated) to convert RCA hypotheses into measured incidents.
