-- Timely on-device SQLite schema, recovered verbatim from the Hermes bundle
-- (source: analysis of assets/index.android.bundle, v3.0.6 / versionCode 25).
-- Kept as the legacy-parity reference for the rebuild (see docs/DATABASE_ANALYSIS.md).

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

-- Recovered query patterns (JS-side, parameterized):
--   SELECT * FROM attendances WHERE sync = 0 AND user_id = ?;
--   SELECT * FROM attendances WHERE attend_date = ? AND user_id = ?;
--   SELECT * FROM attendances WHERE user_id = ?;
--   SELECT * FROM bulkattendance WHERE sync = 0 AND user_id = ?;
--   SELECT studentList, type FROM bulkattendance ...;
--   SELECT * FROM members WHERE batch_id = ? AND user_id = ? ORDER BY first_name ASC;
--   SELECT name FROM sqlite_master WHERE type='table' AND name='attendances';
--   INSERT INTO attendances (...16 cols...) VALUES (?, ...);
--   INSERT INTO bulkattendance (...named $params...);
--   INSERT INTO calendars (date, calendar_id, punch_in, punch_out, status, user_id, sync) VALUES ($...);
