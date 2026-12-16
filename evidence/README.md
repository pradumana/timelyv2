# Evidence Directory

Compact artifacts distilled from the original `Timely.apk` (extraction performed 2026-12-16; full dumps were regenerable and deleted).

| Path | Contents |
|---|---|
| `apk/app.config` | Embedded Expo config (slug `timely-expo`, SDK 54, permissions, plugin list, EAS project id) |
| `apk/AndroidManifest.xml` | Fully decoded manifest (permissions, components, meta-data) |
| `apk/apktool.yml` | SDK levels (minSdk 24 / targetSdk 36), versionName 3.0.6, versionCode 25 |
| `apk/xml/` | Provider path configs and Play splits metadata |
| `kotlin/com/anudip/timely/` | Decompiled app-owned Kotlin: MainActivity/Application/BuildConfig + `attendancesync/` bridge (WorkManager worker, coordinator, Expo module) — the parity reference for the rebuilt native sync layer |
| `bundle/bundle_tokens.txt` | Structured token extraction from the Hermes bundle: API paths, punch/sync identifiers, SQL statements |
| `bundle/bundle_strings.txt` | Raw string-table dump (noisy; grep, don't read linearly) |
| `bundle/routes.txt` | Expo-router route inventory (`/login`, `/loader`, `/(tabs)/index|calendar|profile`) |
| `bundle/storage_keys.txt` | Storage-key-shaped tokens incl. the `@timely` session namespace |
| `sqlite/schema.sql` | Verbatim recovered on-device SQLite DDL + observed query patterns |

Regenerate full dumps if ever needed: `unzip Timely.apk -d <dir>`, `apktool d -o <dir> Timely.apk`, `jadx -d <dir> Timely.apk`. Do not commit secrets or PII found here into rebuilt sources.
