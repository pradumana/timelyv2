# Database & Synchronization Analysis — Timely

## 1. Verified local storage (expo-sqlite on-device)

Recovered verbatim from the Hermes bundle (DDL statements):

```sql
CREATE TABLE IF NOT EXISTS attendances (
  id INTEGER PRIMARY KEY NOT NULL,
  attend_date TEXT, attn_type TEXT, punch_in TEXT, punch_out TEXT,
  batch_code TEXT, batch_id INTEGER, center_id INTEGER,
  member_code TEXT, member_id INTEGER, user_id INTEGER,
  reason TEXT, image TEXT, lat TEXT, long TEXT,
  sync INTEGER, status INTEGER
);
CREATE TABLE IF NOT EXISTS centers (
  id INTEGER PRIMARY KEY NOT NULL, center_id INTEGER, center_name TEXT,
  center_code TEXT, created_at TEXT, user_id TEXT
);
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY NOT NULL, batch_id INTEGER, batch_code TEXT,
  center_id INTEGER, created_at TEXT, user_id TEXT
);
CREATE TABLE IF NOT EXISTS members (
  id INTEGER PRIMARY KEY NOT NULL, first_name TEXT, last_name TEXT,
  member_code TEXT, member_id INTEGER, batch_id INTEGER,
  created_at TEXT, user_id TEXT, initial_type TEXT, status TEXT
);
CREATE TABLE IF NOT EXISTS bulkattendance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attend_date TEXT, batch_id INTEGER, batch_code TEXT,
  center_id INTEGER, center_code TEXT, punch_time TEXT, type TEXT,
  user_id INTEGER, lat TEXT, long TEXT, image TEXT,
  studentList TEXT, reason TEXT, sync INTEGER
);
CREATE TABLE IF NOT EXISTS calendars (
  id INTEGER PRIMARY KEY AUTOINCREMENT, calendar_id INTEGER, date TEXT,
  punch_in TEXT, punch_out TEXT, status INTEGER, user_id INTEGER, sync INTEGER
);
```

Verified query patterns: `SELECT * FROM attendances WHERE sync = 0 AND user_id = ?`, `SELECT * FROM attendances WHERE attend_date = ? AND user_id = ?`, `SELECT * FROM attendances WHERE user_id = ?`, mirrored bulk-attendance queries, `SELECT studentList, type FROM bulkattendance…`, member list ordered by name, and `SELECT name FROM sqlite_master WHERE type='table' AND name='attendances'` (existence probe). Inserts use positional `?` or named `$` parameters (parameterized — good). Session/prefs storage: namespaced key `@timely` (AsyncStorage-style).

## 2. Verified design characteristics and flaws

| # | Characteristic | Consequence |
|---|---|---|
| D1 | No unique constraint besides rowid/PK; dedupe relies on SELECT-then-INSERT patterns | Duplicate offline rows are possible on retry or overlapping sync channels |
| D2 | No server-issued GUID/idempotency key on queued events | Server cannot safely dedupe replays; duplicates become "correct-looking" rows |
| D3 | `image TEXT` (photo payload in-row) | DB bloat, slow scans, migration hazards |
| D4 | `studentList TEXT` JSON blob per bulk row | O(row) rewrites; payload duplication of member data |
| D5 | Timestamps as TEXT (`punch_in/punch_out/punch_time`, dates) with a fixed `Asia/Kolkata` moment zone in JS | Ambiguous formats; device clock trust; timezone-correctness depends entirely on JS formatting |
| D6 | `lat/long` as TEXT | Precision/format drift; parsing overhead |
| D7 | Two overlapping attendance models (`attendances` per-member vs `bulkattendance` per-batch) | Two sync paths (`offlineSync` and `offlineSyncBulkPunchInOutAttendance`), double failure surface |
| D8 | `user_id` stored as TEXT in cache tables but INTEGER in attendance tables | Type juggling risks during merges |
| D9 | Sync marker is a single `sync INTEGER` flag; no attempt counters, no per-row ack from server | No bounded retry metadata; silent stuck rows |
| D10 | Cache purge exists ("synced students attendance data deleted successfully!", same for trainers) | Manual cache-clearing used as an operational workaround — symptom of sync distrust |

## 3. Verified sync machinery

- Native bridge (decompiled Kotlin): expo module `AttendanceSyncWorkManager` exposing `enqueue()`/`complete(workId, success)`; WorkManager unique work `timely-immediate-attendance-sync`, policy **KEEP**, constraints `NetworkType.CONNECTED`, expedited request with `RUN_AS_NON_EXPEDITED_WORK_REQUEST` fallback, exponential backoff base 30 s.
- Worker posts foreground notification (channel `attendance-sync-v2`, id 7405), then starts RN **headless task** `TimelyAttendanceImmediateSync` (timeout 240,000 ms) which may cold-start the entire React context (bridgeless `ReactHost.start()`), and blocks on a latch up to 5 minutes; success only if JS calls `complete(workId, true)`. Timeout → `Result.retry()`.
- Secondary channels: expo task-manager/background-fetch registrations (`registerTaskAsync`/`unregisterTaskAsync`), and foreground JS sync (UX strings "Offline attendance batch started/complete/failed").
- UX strings confirm user-visible sync outcomes and notification channel usage.

## 4. Proposed PostgreSQL schema (target design)

```sql
CREATE TABLE tenants (              -- multi-tenant envelope, RLS-ready
  id uuid PRIMARY KEY, name text NOT NULL);

CREATE TABLE users (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  employee_code text NOT NULL,
  full_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('trainer','admin','student')),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_code));

CREATE TABLE centers (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
  code text NOT NULL, name text NOT NULL,
  geofence geography(Polygon,4326),          -- optional attendance geofence
  UNIQUE (tenant_id, code));

CREATE TABLE batches (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
  center_id uuid NOT NULL REFERENCES centers(id),
  code text NOT NULL, name text,
  starts_on date, ends_on date,
  UNIQUE (tenant_id, code));

CREATE TABLE members (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id),
  batch_id uuid NOT NULL REFERENCES batches(id),
  code text NOT NULL, first_name text, last_name text, status text,
  UNIQUE (tenant_id, code));

CREATE TABLE attendance_events (
  id uuid PRIMARY KEY,                          -- client-generated ULID
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  member_id uuid REFERENCES members(id),
  user_id uuid NOT NULL REFERENCES users(id),   -- actor (trainer/self)
  batch_id uuid REFERENCES batches(id),
  kind text NOT NULL CHECK (kind IN ('punch_in','punch_out')),
  client_ts timestamptz NOT NULL,              -- device clock, kept for audit
  server_ts timestamptz NOT NULL DEFAULT now(), -- authoritative
  client_time_skew interval GENERATED ALWAYS AS (server_ts - client_ts) STORED,
  lat double precision, long double precision,
  gps_accuracy_m real, photo_object_key text,   -- object storage reference, never a blob
  source text NOT NULL CHECK (source IN ('app_foreground','headless_sync','background_fetch','web')),
  sync_status text NOT NULL DEFAULT 'queued',
  idempotency_key text NOT NULL,
  UNIQUE (tenant_id, idempotency_key),          -- replay-proof ingestion
  EXCLUDE USING gist (member_id WITH =, kind WITH =, daterange(client_ts::date, client_ts::date,'[]') WITH &&)
    WHERE (kind = 'punch_in')                   -- optional hard daily dedupe (or handle in code)
);
CREATE INDEX idx_events_member_date ON attendance_events (tenant_id, member_id, client_ts DESC);
CREATE INDEX idx_events_user_sync  ON attendance_events (tenant_id, user_id, sync_status);

CREATE TABLE attendance_days (                  -- materialized daily state
  tenant_id uuid, member_id uuid, day date,
  first_in timestamptz, last_out timestamptz, status text,
  PRIMARY KEY (tenant_id, member_id, day));

CREATE TABLE sync_audit (
  id bigserial PRIMARY KEY, event_id uuid REFERENCES attendance_events(id),
  attempt int, outcome text, http_status int, detail jsonb, at timestamptz DEFAULT now());
```

Key properties: server timestamps authoritative; client clock preserved only as audit plus computed skew; idempotency key makes every retry safe; photos referenced, not inlined; tenant scoping on every table enabling Postgres RLS.

## 5. Target offline-first client store

- SQLite/Expo (or WatermelonDB/OP-SQLite) with: `outbox(event_id ULID, payload, attempts, next_retry_at, state)`, `last_server_cursor` per entity for delta pulls, `member/batch` caches keyed by server UUIDs.
- Upload pipeline: transactional dequeue → POST with `Idempotency-Key` → on 2xx mark synced + persist server ack; on 5xx/network error exponential backoff (1,2,4,8…900 s cap) with jitter; on 4xx permanent-failure quarantine row + user-visible error.
- Duplicate prevention: single writer task (WorkManager unique work **REPLACE/APPEND**, never overlapping channels), plus unique constraint client-side on `(member, kind, local_day)`.
- Conflict policy: punch events are append-only facts; daily rollup derived server-side; trainer corrections are separate approved amendments (matches existing verified "trainer approves final punch out" behavior).
- Recovery after restart: outbox persisted in SQLite; WorkManager reschedules on boot (RECEIVE_BOOT_COMPLETED already declared); app start drains outbox before rendering dashboards.
