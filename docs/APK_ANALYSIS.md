# APK Analysis — Timely (Android)

Analysis date: 2026-12-16. All items below are **verified by static inspection** of `Timely.apk` unless explicitly marked *Assumption*. The original APK was not modified; distilled extraction evidence lives under `evidence/` (regenerable full dumps were removed).

## 1. Artifact identity

| Property | Value | Source |
|---|---|---|
| File | `Timely.apk` | workspace |
| Size | 59,217,365 bytes (~56.5 MB) | `ls -la` |
| SHA-256 | `fdc5034d9d1a5e306f377e35f2cf567d3131e59f33eae32a37f714799f4c4da1` | `shasum -a 256` |
| Package | `com.anudip.timely` | decoded manifest |
| App name | Timely | `res/values/strings.xml` |
| Version name | 3.0.6 | `app.config`, manifest |
| Version code | 25 | `app.config`, apktool.yml |
| minSdk | 24 (Android 7.0) | apktool.yml |
| targetSdk / compileSdk | 36 | apktool.yml, manifest attrs |
| Launch activity | `com.anudip.timely.MainActivity` (singleTask, portrait) | manifest |
| Expo project | slug `timely-expo`, owner `ranianudip`, EAS projectId `ca4a1f38-…` | `assets/app.config` |

## 2. Distribution and packaging

- The manifest carries `com.android.vending.splits.required=true`, `STAMP_TYPE_DISTRIBUTION_APK`, and `requiredSplitTypes="base__abi,base__density"`. This APK is the **base module of a Play App Bundle**; native `.so` splits (ABI + density) are separate APKs we do not have.
- Verified consequence: there is **no `lib/` directory** in this APK, so Hermes/RN native code cannot be statically analyzed from this file alone.
- Signing: no v1 JAR signature (`keytool -printcert -jarfile` reports "Not a signed jar"). The APK uses modern v2/v3 signature blocks only. Certificate subject/validity could not be read without `apksigner`; recorded as **unverified**.
- `android:extractNativeLibs="false"` and baseline profile (`assets/dexopt/baseline.prof`) are present.

## 3. Technology stack (verified)

- **React Native + Expo**: `assets/index.android.bundle` is **Hermes bytecode** (magic `c61fbc03`), 5,415,000 bytes; `app.config` shows `sdkVersion 54.0.0`, `newArchEnabled: true`, `reactCompiler: true`, router `expo-router` with typed routes.
- JS payload includes React renderer 19.1.0-era strings, Reanimated + worklets, Gesture Handler, Gorhom BottomSheet, react-native-calendars, moment.js (incl. `Asia/Kolkata` timezone string), Axios **v1.11.0** (client HTTP stack).
- **Native layers (Kotlin)**: Expo Modules (expo-sqlite, expo-notifications, expo-location incl. geofencing classes, expo-camera, expo-image-picker, expo-filesystem, expo-background-fetch/taskManager, expo-network, expo-keep-awake, expo-in-app-updates, expo-dev-client/menu/launcher components), ML Kit barcode scanning (bundled `.tflite` models), CameraX, WorkManager, Room (`MultiInstanceInvalidationService` present), Coil3 (with OkHttp network fetcher), Glide+OkHttp bridge, Firebase Messaging (FCM), Sentry (Android core + session replay verification properties), CanHub image cropper, Pairip wrapper (`com.pairip.application.Application`, `licensecheck.LicenseActivity`).
- **App-owned Kotlin module** `com.anudip.timely.attendancesync` (see Attendance RCA): WorkManager worker + Expo module bridging to a React Native headless task.

## 4. DEX and dependency inventory

- Six DEX files (`classes.dex` … `classes6.dex`), ~48 MB uncompressed total; decompiled with JADX 1.5.7 during investigation (full dump discarded; app-owned sources preserved in `evidence/kotlin/`).
- Top-level decompiled packages confirm: `com.anudip`, `com.facebook` (RN/Fresco/Soloader), `expo.*`, `com.google.*` (Firebase/ML Kit/GMS/Play Core), `com.pairip`, `io.sentry`, `coil3`, `androidx.*` (Compose runtime also present via Expo modules), Kotlin coroutines 1.9.0 (META-INF version stamps).
- META-INF carries ~150 AndroidX/Kotlin `.version` stamps and a `version-control-info.textproto` reporting `NO_SUPPORTED_VCS_FOUND` (release build metadata).

## 5. Permissions (decoded manifest)

Camera; fine + coarse location; foreground service + `FOREGROUND_SERVICE_LOCATION`; `RECEIVE_BOOT_COMPLETED`; `SYSTEM_ALERT_WINDOW`; RECORD_AUDIO; POST_NOTIFICATIONS; network state/Wi-Fi; external storage read (≤ SDK 32) / write; vendor badge permissions; `com.android.vending.CHECK_LICENSE`.

Declared but behavior depends on JS: background location is exercised through `expo.modules.location.services.LocationTaskService` (foreground-service type `location`) and the task manager.

## 6. OTA updates and version gating

- `expo.modules.updates.ENABLED = false` — Expo OTA updates are **disabled** in this production build; JS fixes ship only via Play releases.
- Play in-app update flow present (`expo.modules.inappupdates`, Play Core dialog activity) plus app-side gates `/api/app-version-check` with notification events `@timely/mandatory-update` and `@timely/play-update-required`, and a `/loader.tsx` gating route (startup version-check screen).

## 7. Assets

ML Kit barcode tflite models (~880 KB), vector-icon font families (~4 MB total raw resources), Inter/JetBrains Mono/Poppins fonts, embedded images. Largest single payload after DEX is the Hermes bundle itself.

## 8. Confirmed vs assumed

- Confirmed: everything tabulated above, extracted verbatim from the APK.
- Assumptions/unknowns: signing certificate details; native split contents; exact RN/Expo patch versions (derivable only from splits); whether production JS bundle matches the latest OTA-less Play release.
