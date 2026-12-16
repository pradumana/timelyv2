# Security Audit — Timely

Scope: static APK evidence only. No credentials, tokens, employee data, or DSN keys are reproduced here; secrets observed during extraction were recorded as findings without copying them into reports or code.

## 1. Verified findings

| # | Finding | Evidence | Severity | Business impact | Root cause | Recommended fix | Testing |
|---|---|---|---|---|---|---|---|
| S1 | `android:allowBackup="true"` while device holds attendance rows + session store | decoded manifest | High | Data extraction from lost/shared devices; attendance/PII leakage | Default manifest config | Set `allowBackup=false` (+ `dataExtractionRules`), or encrypted backup rules | adb backup attempt yields no app data |
| S2 | Sentry DSN and ingest endpoint strings (including project identifiers) compiled into the client bundle | Hermes strings | Medium | Enables targeted noise/injection into error pipeline; org/project names disclosed | Standard RN Sentry wiring | Keep DSN (public by design) but enforce inbound filtering, rate limits, scrubbing; verify no PII in event payloads | Inject garbage events; confirm scrubbing/rate-limit behavior server-side |
| S3 | No certificate-pinning markers found in bundle or OkHttp integration strings | absent markers (unverified absence) | Medium | MITM on hostile networks for API/push flows | Pinning not implemented | Add OkHttp RN network layer pinning for API host; plan pin rotation | Proxy interception tests fail with pinned config |
| S4 | Token/auth header mechanics not statically observable | no `Authorization` constants recovered | Medium | Inability to audit token storage/lifetime; likely AsyncStorage default (`@timely` key present) | Session stored in JS store | Move tokens to expo-secure-store/Keychain; short-lived access + rotating refresh | Inspect device storage post-login; verify no plaintext token |
| S5 | Anti-tamper relies on Pairip wrapper (`com.pairip.application.Application`, LicenseActivity, Play licensing permission) | manifest + package tree | Info | Deters casual repackaging; does not protect API abuse | Third-party wrapper | Keep during migration; enforce real security server-side (authz, idempotency, plausibility windows) | Repackaged build fails Pairip license path |
| S6 | Over-broad permissions: RECORD_AUDIO, WRITE_EXTERNAL_STORAGE, SYSTEM_ALERT_WINDOW, badge suites | manifest | Medium | Attack surface + Play review friction; users distrust prompts | Template expo config lists broad permissions | Trim to least privilege (see FRONTEND_AUDIT list) | Manifest diff test in CI |
| S7 | Device timestamps trusted for punch times (TEXT columns; client formatting) | SQLite DDL + strings | High | Attendance fraud (clock manipulation) and dispute distrust | No server-authoritative clock | Server assigns `server_ts`; retain client clock as audit skew; plausibility windows | Backend test: skewed client_ts never changes canonical time |
| S8 | Attendance photos stored in-row (TEXT) possibly as base64 | schema | Medium | PII blobs in backups/logs; row-level exposure if DB leaks | Convenience of single table | Object storage + presigned access; strip EXIF GPS | Verify stored rows contain references only |
| S9 | Location coordinates stored as TEXT and submitted with punches | schema | Info | Precision/format leakage is minor, but presence of GPS per punch is PII — ensure retention policy | Data model | Anonymization/retention rules; document lawful basis | Data-map review |
| S10 | Cleartext transport not restricted by observed network security config (none found; only `https` scheme strings observed in app code paths) | no `networkSecurityConfig` resource found | Medium | A future http:// base URL would pass silently | No explicit config | Add network security config blocking cleartext; enforce HSTS-style host allowlist | Static config assertion + proxy test |
| S11 | Barcode ML Kit models and camera flow handle member QR codes | assets/manifest | Info | Camera permission scopes must not include audio recording (recordAudio disabled in expo-camera config — verified `recordAudioAndroid: false`) | Configured correctly | Keep; drop RECORD_AUDIO manifest permission to match | Manifest audit |

## 2. Server-side security requirements (cannot be audited from the APK)

- Authorization on every attendance write (role + batch membership), never trusting client `user_id`.
- Idempotency and replay protection; per-tenant rate limits; request size caps on sync chunks and photos.
- Photo content-type validation, malware/EXIF stripping, storage access via short-lived presigned URLs.
- Secrets management, audit logging of admin corrections (who approved final punch-out — matches verified trainer-approval business flow).
- Vulnerability scanning and dependency policy for backend, and a breach-response runbook covering attendance PII.

## 3. Positive verified controls

HTTPS-only API host string; parameterized SQL throughout recovered statements (no string-concatenated SQL found); Play licensing + Pairip tamper layer; Sentry crash telemetry enabling incident forensics; expo-camera audio recording explicitly disabled.
