# iOS Platform Strategy — Timely

Context: the verified codebase is React Native + Expo SDK 54 (New Architecture, Hermes, expo-router) with only an Android build in hand. The same Expo project already declares `"platforms": ["ios","android","web"]` and iOS tablet support in its config — iOS is an extension of the existing investment, not a new codebase decision.

## 1. Options

| Criterion | React Native + TypeScript (existing Expo app) | Flutter | Native Kotlin + Swift |
|---|---|---|---|
| Reuse of current verified logic (routes, SQLite sync, API layer) | ~Full reuse of TS code; Expo modules already multi-platform | Port everything to Dart; new SQLite/sync stack | Full rewrite on both platforms |
| Attendance photo/camera flow | expo-camera already supports iOS; ML Kit barcodes need Apple Vision analog or Google's iOS ML Kit pod | Good plugins exist; re-implementation effort | Best-in-class but duplicated |
| GPS foreground capture | expo-location parity on iOS | geolocator parity | Native parity |
| Background location/sync behavior on iOS | Headless JS does not exist on iOS the way WorkManager works on Android; must adopt BGTaskScheduler/`expo-background-task` semantics | Same OS limits; engine choice doesn't change them | Same limits, direct API access |
| Push notifications | Expo push + FCM→APNs already wired (verified `exp.host` token registration) | FCM/APNs re-wiring | Native implementations ×2 |
| OTA hotfix ability | expo-updates (currently disabled; can re-enable selectively) | None comparable | None |
| Team skill continuity | Highest — current app is RN/TS | Requires Dart ramp-up | Two specialist tracks, highest cost |
| Long-term performance | Hermes + New Architecture adequate for list/form app | Excellent | Excellent |
| Hiring for one product across iOS + Android | Single TS pool | Single Dart pool | Two pools |

## 2. iOS-specific constraints that must shape the design (cannot assume Android parity)

- **No WorkManager equivalent:** iOS gives ~30 s background execution via BGTaskScheduler (BGAppRefresh/BGProcessingTask), opportunistic only. Headless RN sync (verified Android mechanism) must be replaced on iOS by: sync-on-foreground, BGTaskScheduler drains, and silent APNs push nudges. The offline outbox design in DATABASE_ANALYSIS is deliberately OS-agnostic for exactly this reason.
- **Background location:** continuous background location requires `location` UIBackgroundMode with visible indicator; Apple rejects covert collection. Timely's punch-at-app-open model avoids needing it; geofence-based auto-punch would require explicit user consent copy.
- **Permissions:** camera/photo/location each need Info.plist usage strings; notifications need provisional-vs-full prompt strategy; background app refresh is user-togglable and must be treated as best-effort.
- **Battery:** iOS throttles background work aggressively; drain-on-open (outbox flush in first 10 s of foreground) is the reliable pattern.
- **App Review:** mandatory-update gates are allowed only with care — Apple requires that blocking updates do not degrade core functionality unfairly; prefer non-blocking update prompts with deferred enforcement.
- **Clock trust:** same server-authoritative timestamp policy applies; iOS network time is not guaranteed either.

## 3. Recommendation

Continue with **React Native + TypeScript (Expo)** and build the iOS target from the same codebase, adding a thin iOS-specific sync scheduling layer (BGTaskScheduler + expo-background-task), an iOS photo/camera permission UX, and an Apple barcode reader (Vision framework or ML Kit iOS pod) behind the existing feature flags. Flutter or full-native rewrite would discard the verified, working RN investment and double maintenance for no attendance-reliability gain — the actual product risks live in synchronization correctness, not UI framework choice.

## 4. Web dashboard

Reuse the TypeScript domain layer in React 19 + Vite for the admin/trainer dashboard (reporting, approvals, reconciliation view), consuming the same OpenAPI-generated clients as mobile.
