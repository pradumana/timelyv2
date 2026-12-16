# Performance & Reliability Audit — Timely

No runtime measurements were taken (no device/session was provided). **Measured results: none.** Everything below is either static-evidence-based bottleneck analysis or proposed targets, labeled accordingly.

## 1. Static bottleneck analysis (evidence-based)

| Area | Observed evidence | Expected impact |
|---|---|---|
| Cold start | Pairip-wrapped Application, Sentry init/performance/replay providers, FirebaseInit, ML Kit init, WorkManager startup, Room invalidation service, `/loader.tsx` network gate before UI, RN bridge bring-up with Hermes bundle parse (5.4 MB) | Multi-second cold start, worst on low-end devices; loader's synchronous version check adds network RTT to time-to-interactive |
| Login | Bulk bootstrap (`fetchAllDetailsForTrainer`, "loading data for offline access, Please Wait…") | Login-to-data latency scales with trainer dataset size; repeated full downloads |
| Dashboard/list rendering | React Compiler enabled (helps), but big student lists with `VirtualizedList` slow-update warning present; `studentList` JSON blobs | Jank and memory spikes per batch screen |
| Attendance write path | GPS blocking wait; photo stored as TEXT (base64) in row; two table models | Slow punch flow; DB growth (photos) degrades all queries over time |
| Sync path | Headless RN cold start inside WorkManager; 5-min latch; 30 s backoff; unbounded WorkManager retries | Upload latency minutes-scale; retry storms possible across 3 channels |
| Network | Axios defaults; no verified timeouts/retry interceptors; unpaginated fetches | Hangs on dead sockets; repeated large payloads |
| Battery | Location foreground service, periodic background fetch, WorkManager foreground notifications, session replay SDK | Elevated drain likely; needs on-device measurement |
| Memory | Fresco/Glide + Coil image stacks coexist; photo base64 handling | Peak-memory risk during photo capture/sync |

## 2. Proposed measurable targets (targets, not results)

| Metric | Current baseline | Target |
|---|---|---|
| Cold start (time to first meaningful frame, p50/p95, low-end device) | unknown | ≤ 1.5 s / ≤ 3.0 s |
| Login → usable dashboard (cached data path, p95) | unknown | ≤ 1.0 s |
| Attendance punch intent → local durable write (p95) | unknown | ≤ 300 ms |
| Punch flow UI acknowledgment incl. GPS timeout (p95) | unknown | ≤ 3 s hard cap |
| Offline event → server ack when online (p95) | unknown | ≤ 5 s |
| Sync completion within 10 min of connectivity return | unknown | ≥ 99.5% |
| Duplicate attendance rate (server-detected) | unknown | ≤ 0.1% of events |
| API p50/p95/p99 (login, fetch-*, store-*) | unknown | 150/500/1500 ms |
| Failed request percentage (5xx + timeouts) | unknown | ≤ 0.5% |
| Crash-free sessions / users | unknown (Sentry exists) | ≥ 99.8% / ≥ 99.9% |
| Photo payload size per event after upload | base64 row (unknown) | ≤ 150 KB JPEG, object-storage reference |

## 3. Measurement plan to convert targets into results

1. On-device profiling matrix: 3 Android tiers (entry 2 GB RAM / mid / flagship × Android 7, 10, 13+) using `adb shell am start -W`, Perfetto traces, Android Vitals, and battery historian runs.
2. Server-side: instrument API middleware for p50/p95/p99 latency, status-code histograms, idempotency-replay counts, duplicate inserts rejected; export to Prometheus/Grafana.
3. Client telemetry: Sentry performance (already integrated) + custom spans for punch flow stages (UI tap → durable write → upload ack) and sync outbox age gauge.
4. Data-quality queries (backend): same `(user, member, day, kind)` multiplicity outside expected correction flows; orphan local-only records via reconciliation endpoint.
5. Field pilot: 20 trainers × 2 weeks with pre/post metrics for each shipped mitigation.

## 4. Prioritized performance plan

| Priority | Action | Expected effect |
|---|---|---|
| P0 | Photos out of SQLite rows → file/object storage references | Halts DB bloat; restores query latency |
| P0 | Chunked idempotent sync uploads + native-first retry policy | Upload latency from minutes to seconds; duplicate prevention |
| P1 | Async loader gate + deferred Sentry/ML Kit init | Faster cold start |
| P1 | Replace bulk bootstrap with delta sync (`updated_since` cursors) | Login time bounded |
| P1 | Non-blocking GPS with timeout + fallback | Punch acknowledgment ≤ 3 s |
| P2 | List virtualization + pagination; trim `studentList` blobs | Smoother batch screens |
| P2 | Permission trim + battery-optimization guidance | Battery/review hygiene |
