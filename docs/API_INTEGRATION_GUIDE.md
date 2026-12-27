# API Integration Guide

This document covers how the Timely mobile app connects to its backend API: how every layer is wired together, what each file is responsible for, how data flows from a user action to the server and back, and what you need to know before adding a new endpoint or troubleshooting a failing call.

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Configuration and URL Resolution](#2-configuration-and-url-resolution)
3. [HTTP Client](#3-http-client)
4. [Authentication](#4-authentication)
5. [API Endpoints Reference](#5-api-endpoints-reference)
6. [TypeScript Contracts](#6-typescript-contracts)
7. [Offline-First Data Flow](#7-offline-first-data-flow)
8. [Reference Data Sync](#8-reference-data-sync)
9. [Outbox and Attendance Sync](#9-outbox-and-attendance-sync)
10. [Sync Scheduler](#10-sync-scheduler)
11. [SyncContext — React Integration Layer](#11-synccontext--react-integration-layer)
12. [Push Notifications](#12-push-notifications)
13. [Adding a New Endpoint](#13-adding-a-new-endpoint)
14. [Known Issues and Gaps](#14-known-issues-and-gaps)
15. [Environment and Deployment](#15-environment-and-deployment)

---

## 1. Architecture Overview

The app uses an **offline-first** architecture. No screen blocks waiting for a network response. The data flow is:

```
User Action
    │
    ▼
Local SQLite (expo-sqlite)   ◄──── Reference Sync (members, batches, centers)
    │                                       │
    │  Attendance events                    │  Paginated GET /v1/sync/reference
    ▼                                       │
Outbox (attendance_outbox table)            ▼
    │                               Backend API (C# / ASP.NET)
    │  POST /v1/attendance/events:batch      │
    └───────────────────────────────────────┘
              Drain on: foreground, connectivity restored, background task
```

Key design decisions:
- **Attendance events are written to SQLite first**, then uploaded in background batches. A punch is never lost due to connectivity.
- **Reference data** (members, batches, centers) is pulled from the server and cached in SQLite. Screens read from SQLite, not from the API directly.
- **Auth tokens** live in the device Keychain/Keystore via `expo-secure-store`, never in AsyncStorage.
- **The API base URL is runtime-configurable** via server profiles stored in Keychain, so trainers can point the app at different deployments without reinstalling.

---

## 2. Configuration and URL Resolution

### Files
- `app/src/api/config.ts` — holds the mutable `CURRENT_API_URL` variable
- `app/src/server/profiles.ts` — manages named server profiles persisted in Keychain
- `app/.env` — sets the build-time default URL

### How the base URL is resolved at startup

```
app.config.ts extra.apiUrl
        │  (if present)
        ▼
EXPO_PUBLIC_API_BASE_URL (.env)        ← build-time default
        │  (if present)
        ▼
'http://localhost:5000'                ← last-resort fallback
        │
        ▼
  CURRENT_API_URL (config.ts)          ← runtime-mutable variable
        │
  On app start (_layout.tsx):
  getActiveUrl() reads the active server profile from Keychain
  → setCurrentApiUrl(url) updates config.ts
  → updateClientBaseUrl(url) updates the axios instance
```

The `.env` file currently sets:
```
EXPO_PUBLIC_API_BASE_URL=https://timelyv2.onrender.com
```

### Switching profiles at runtime

`_layout.tsx` calls this sequence on every app start:

```typescript
const url = await getActiveUrl();      // reads active profile from Keychain
setCurrentApiUrl(url);                 // updates config.ts module variable
updateClientBaseUrl(url);              // updates axios instance baseURL
```

When a user switches profiles in Settings, `updateClientBaseUrl` must be called again or the axios instance will keep using the old URL. The `CURRENT_API_URL` in `config.ts` is used by `session.ts` for the token refresh `fetch` call (which bypasses axios), so both setters must be called together.

### Server profile CRUD

```typescript
import {
  loadProfiles, saveProfiles,
  addProfile, removeProfile, updateProfile,
  getActiveProfileId, setActiveProfileId,
  getActiveUrl,
} from '../src/server/profiles';

// Add a new server
const profile = await addProfile('Production', 'https://api.timely.anudip.org');

// Switch to it
await setActiveProfileId(profile.id);
setCurrentApiUrl(profile.url);
updateClientBaseUrl(profile.url);
```

---

## 3. HTTP Client

**File:** `app/src/api/client.ts`

The app uses a single Axios instance for all API calls. It is not recreated on profile switches — only its `baseURL` is updated.

### Instance configuration

```typescript
const http = axios.create({
  baseURL: CURRENT_API_URL,   // set at module load; updated via updateClientBaseUrl()
  timeout: 20_000,            // 20-second default; photo upload uses 60s
  headers: { 'Content-Type': 'application/json' },
});
```

### Request interceptor — auth header

Every outgoing request gets a `Bearer` token if one is in the session:

```typescript
http.interceptors.request.use((config) => {
  const token = session.accessToken;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});
```

### Response interceptor — automatic token rotation

When a 401 comes back, the interceptor rotates the refresh token once and replays the original request. If two requests fail simultaneously, they share one refresh round-trip via a promise queue — only one `POST /v1/auth/refresh` is ever in flight at a time.

```typescript
// Simplified view of the interceptor logic
if (error.response?.status === 401 && !original._retried) {
  original._retried = true;
  refreshing ??= session.rotateRefreshToken().finally(() => refreshing = null);
  await refreshing;
  return http.request(original);  // replay with new token
}
```

If rotation fails (refresh token is expired or revoked), `session.clear()` is called, which clears the Keychain and fires session listeners. The root `_layout.tsx` listener redirects to `/login`.

---

## 4. Authentication

### Files
- `app/src/auth/session.ts` — `Session` class managing token lifecycle
- `app/src/auth/useSession.ts` — React hook for components
- `app/app/login.tsx` — sign-in screen

### Login flow

```
User submits employee code + password
    │
    ▼
api.login({ employeeCode, password })   →   POST /v1/auth/login
    │
    ▼
session.apply(authResponse)
  - writes accessToken, refreshToken to Keychain
  - decodes JWT claims to build SessionUser (userId, tenantId, role, assignedBatchIds)
  - fires subscriber listeners
    │
    ▼
_layout.tsx EntryGate detects authenticated=true → router.replace('/(tabs)')
```

### JWT claim mapping

The app decodes the access token locally without a library. Claims it reads:

| JWT claim | SessionUser field |
|-----------|------------------|
| `sub`     | `userId`          |
| `tenant`  | `tenantId`        |
| `emp`     | `employeeCode`    |
| `name`    | `fullName`        |
| `role`    | `role`            |
| `batches` | `assignedBatchIds` (string or string[]) |

### Token refresh flow

```
Access token expires (detected by isTokenExpired() on restore, or 401 from server)
    │
    ▼
session.rotateRefreshToken()
  → fetch POST /v1/auth/refresh   (10-second timeout, AbortController)
  → if 200: session.apply(newTokens)
  → if network error: throw 'refresh-network-error' (tokens NOT cleared — session preserved)
  → if 401/403: session.clear() + throw 'refresh-rejected' (user sent to login)
```

Note: `rotateRefreshToken` uses the native `fetch` API with the current `CURRENT_API_URL`, not the axios instance. This avoids the 401 interceptor re-triggering itself.

### Reading session state in components

```typescript
import { useSession } from '../src/auth/useSession';

function MyScreen() {
  const { ready, authenticated, state } = useSession();

  if (!ready) return <LoadingScreen />;
  if (!authenticated) return null; // _layout handles redirect

  const { user } = state;
  // user.role, user.assignedBatchIds, user.fullName
}
```

### Role-based access

```typescript
const { user } = useSession().state;

if (user?.role === 'admin') {
  // show admin controls
}

// Trainers have an assignedBatchIds array; null means no restriction (admin/member)
if (user?.assignedBatchIds !== null) {
  const visible = batches.filter(b => user.assignedBatchIds!.includes(b.id));
}
```

---

## 5. API Endpoints Reference

All endpoints are defined in `app/src/api/client.ts` as methods on the exported `api` object. The base path is `CURRENT_API_URL`.

### POST `/v1/auth/login`

Authenticates a user and returns tokens.

```typescript
const auth = await api.login({
  employeeCode: 'EMP001',
  password: 'secret',
});
// auth: { accessToken, accessTokenExpiresAt, refreshToken }
await session.apply(auth);
```

**Called from:** `app/login.tsx`

---

### POST `/v1/auth/logout`

Invalidates the refresh token on the server.

```typescript
await api.logout(refreshToken);
```

The refresh token is passed as a query parameter, not in the body.

**Called from:** Settings screen (logout button).

---

### POST `/v1/auth/refresh`

Rotates the refresh token. This endpoint is called directly with `fetch` (not axios) in `session.ts` to avoid the response interceptor re-triggering.

```
POST /v1/auth/refresh
Body: { refreshToken: string }
Response: { accessToken, accessTokenExpiresAt, refreshToken }
```

---

### GET `/v1/sync/reference`

Returns reference data (centers, batches, members) for the caller's tenant. Supports cursor-based pagination.

```typescript
const response = await api.reference(since?, afterId?, batchId?);
// response: {
//   centers: CenterDto[],
//   batches: BatchDto[],
//   members: MemberDto[],
//   cursor: string,
//   nextAfterId: string | null,
//   hasMore: boolean
// }
```

| Query parameter | Purpose |
|-----------------|---------|
| `since`         | ISO timestamp cursor — returns only records updated after this time |
| `afterId`       | Keyset cursor — returns records after this ID (for large member lists) |
| `batchId`       | Scopes member results to one batch; without it, only centers and batches are returned |

**Called from:** `app/src/sync/reference.ts` — not called directly by screens.

---

### POST `/v1/attendance/events:batch`

Uploads a batch of attendance punch events.

```typescript
const response = await api.attendanceBatch(events);
// response: {
//   results: [{ id, idempotencyKey, outcome: 'accepted'|'duplicate'|'rejected', serverTimestamp }]
// }
```

Each event in the request body is an `AttendanceEventIn` object (see [Section 6](#6-typescript-contracts)).

Outcomes:
- `accepted` — event was recorded
- `duplicate` — event was already received (idempotency key matched); treated as success
- `rejected` — event was invalid (bad member ID, constraint violation); moved to `quarantined` state in outbox and never retried

**Called from:** `app/src/sync/engine.ts` via the outbox drain.

---

### GET `/v1/attendance/days`

Returns aggregated attendance rows for a date range, server-authoritative. Used by the calendar view.

```typescript
const rows = await api.days(batchId, '2025-01-01', '2025-01-31');
// rows: DayRow[]
// { memberId, day, firstIn, lastOut, attendanceStatus, memberStatus }
```

`attendanceStatus` values: `present`, `partial`, `absent`

**Called from:** `app/src/features/attendance/punch.ts` → `loadDays()`.

---

### POST `/v1/photos/upload/:eventId`

Uploads a photo associated with an attendance event.

```typescript
const result = await api.uploadPhoto(eventId, localFileUri);
// result: { objectKey: string }
```

> ⚠️ **Known issue:** The current implementation sends `{ uri, type, name }` as a JSON body. If the backend expects `multipart/form-data`, this will fail. See [Section 14](#14-known-issues-and-gaps).

**Called from:** `app/src/features/attendance/punch.ts` → `uploadPhotoForEvent()`.

---

### POST `/v1/push/device-tokens`

Registers the device's Expo push token with the backend so the server can send sync nudges.

```typescript
await api.registerDeviceToken(expoPushToken, 'android'); // or 'ios'
```

**Called from:** `app/src/features/push/notifications.ts` → `registerForPushNotificationsAsync()`.

---

## 6. TypeScript Contracts

**File:** `app/src/api/types.ts`

All request and response shapes are typed here. These types mirror the backend C# DTOs. If the backend changes a field, update this file first, then fix compilation errors downstream.

### Core types

```typescript
// Auth
interface LoginRequest { employeeCode: string; password: string }
interface AuthResponse { accessToken: string; accessTokenExpiresAt: string; refreshToken: string }

// Session
type Role = 'trainer' | 'admin' | 'member';
interface SessionUser {
  userId: string;
  tenantId: string;
  role: Role;
  employeeCode: string;
  fullName?: string | null;
  assignedBatchIds: string[] | null; // null = no restriction
}

// Reference data
interface CenterDto { id, code, name, latitude?, longitude?, geofenceRadiusMeters?, updatedAt }
interface BatchDto  { id, code, name, centerId, startsOn, endsOn?, updatedAt }
interface MemberDto {
  id, code, firstName, lastName?, batchId,
  status: 'active' | 'dropout' | 'transferred' | 'completed' | null,
  attendancePercentage?: number | null,
  updatedAt
}

// Attendance
type PunchKind = 'punch_in' | 'punch_out';
type EventSource = 'app_foreground' | 'headless_sync' | 'background_fetch' | 'web';
interface AttendanceEventIn {
  id: string;               // client-generated UUID
  idempotencyKey: string;   // deterministic from id
  kind: PunchKind;
  clientTimestamp: string;  // UTC ISO 8601
  memberId?: string | null;
  batchId?: string | null;
  centerId?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  gpsAccuracyMeters?: number | null;
  photoObjectKey?: string | null;
  reason?: string | null;   // 'on_time' | 'late_Xmin' | 'early' etc.
  source: EventSource;
  attempt: number;          // how many times this event has been tried
}

// Calendar
interface DayRow {
  memberId: string;
  day: string;              // YYYY-MM-DD
  firstIn?: string | null;
  lastOut?: string | null;
  attendanceStatus: string; // 'present' | 'partial' | 'absent'
  memberStatus: MemberStatus;
}
```

---

## 7. Offline-First Data Flow

### Reading data (screens)

Screens never call the API directly for display data. They read from SQLite:

```typescript
// Dashboard reads from SQLite — always instant
const cached = await loadCached();         // centers, batches, members from SQLite
const states = await todayPunchStates(memberIds, today); // outbox state from SQLite
```

A `refreshReference()` call runs in the background after `loadCached()` renders the first frame. If it succeeds, the screen re-renders with fresh data. If it fails (offline), the cached data remains.

### Writing data (punches)

```
capturePunch() or captureBulkPunchIn()
    │
    ▼
1. Write event to attendance_outbox (SQLite) — immediate, offline-safe
    │
    ▼
2. Try GPS enrichment (best-effort, 10s budget)
    │
    ▼
3. attachEnrichment() — adds lat/lon to the outbox row if GPS succeeded
    │
    ▼
4. drainOutbox() — uploads due events to POST /v1/attendance/events:batch
```

Steps 2–4 happen asynchronously (`void enrichThenSync(eventId)`). The punch is recorded as soon as step 1 completes; the UI reflects it immediately from SQLite state.

---

## 8. Reference Data Sync

**File:** `app/src/sync/reference.ts`

### What it does

`refreshReference(batchId?)` fetches fresh centers, batches, and members from the server and upserts them into SQLite. It uses cursor-based pagination so incremental syncs transfer only changed records.

### Cursor strategy

- **Global cursor** (`reference.cursor.global`): advances as centers and batch metadata are synced. Stored in the `kv` SQLite table.
- **Per-batch cursor** (`reference.cursor.batch.<batchId>`): advances independently for each batch's member list. A sync for Batch A never corrupts Batch B's cursor.

### Calling it from a screen

```typescript
import { loadCached, refreshReference } from '../src/sync/reference';

// Fast path — renders immediately from cache
const data = await loadCached();
renderScreen(data);

// Background refresh — re-renders when done
try {
  const fresh = await refreshReference(batchId);
  renderScreen(fresh);
} catch {
  // offline or server error — cached data already shown, nothing to do
}
```

### CMIS integration placeholder

`fetchReferenceFromSource()` currently calls `api.reference()`. When CMIS is live, replace its body with a CMIS API call. The cursor management, upsert logic, and `loadCached` function are independent and do not need to change.

Expected CMIS → DTO mapping:
```
AFID          → MemberDto.code
StudentName   → MemberDto.firstName + lastName
EnrollStatus  → MemberDto.status
AttendancePct → MemberDto.attendancePercentage
BatchCode     → BatchDto.code
```

---

## 9. Outbox and Attendance Sync

### Files
- `app/src/db/outbox.ts` — SQLite outbox operations
- `app/src/sync/engine.ts` — drain logic

### Outbox row lifecycle

```
enqueuePunch()
    │
    ▼
state: 'queued'
    │
    ▼  drainOutbox() picks up due rows
state: 'uploading'
    │
    ├── 200 ack 'accepted' or 'duplicate' → state: 'synced'
    │                                        (purged after 7 days)
    ├── 200 ack 'rejected'               → state: 'quarantined'
    │                                        (never retried)
    ├── network error                    → state: 'failed', next_retry_at = backoff
    │                                        (retried up to 10 times)
    └── auth error (401)                 → state: 'failed', next_retry_at = now + 60s
                                           (attempt count NOT incremented — not a data error)
```

### Backoff formula

```typescript
function backoffMs(attempts: number): number {
  const base = Math.min(2 ** attempts * 5_000, 15 * 60_000); // caps at 15 minutes
  const jitter = Math.random() * 2_000;
  return base + jitter;
}
```

| Attempt | Base delay |
|---------|-----------|
| 1       | 10s       |
| 2       | 20s       |
| 3       | 40s       |
| 4       | 80s       |
| 5       | 160s      |
| 6+      | 15 min    |
| 10+     | quarantined |

### Drain behavior

```typescript
await drainOutbox('app_foreground');
```

- Serialized: only one drain runs at a time (`draining` flag).
- Processes up to 200 chunks of 100 events (20,000 events max per drain session).
- On auth error: marks all current rows as auth-failed, stops draining, sets `authError: true` in report.
- On network error: marks rows as failed with backoff, stops draining.
- Calls `purgeSynced()` at the end to remove rows synced more than 7 days ago.

### Enqueueing a punch manually

```typescript
import { enqueuePunch, enqueuePunches } from '../db/outbox';
import type { AttendanceEventIn } from '../api/types';

const event: AttendanceEventIn = {
  id: uuid(),
  idempotencyKey: idempotencyKeyFor(eventId),
  kind: 'punch_in',
  clientTimestamp: utcNowIso(),
  memberId: member.id,
  batchId: batch.id,
  centerId: null,
  source: 'app_foreground',
  attempt: 0,
  // GPS and photo are null initially; enriched asynchronously
  latitude: null, longitude: null, gpsAccuracyMeters: null, photoObjectKey: null,
  reason: 'on_time',
};

await enqueuePunch(event);
// then fire enrichThenSync in background
```

### Duplicate prevention

The outbox has partial unique indexes:
```sql
-- one punch_in per member per IST day
UNIQUE (member_id, local_day, kind) WHERE kind = 'punch_in'

-- one punch_out per member per IST day  
UNIQUE (member_id, local_day, kind) WHERE kind = 'punch_out'
```

A second `enqueuePunch` for the same member + day + kind silently does nothing (the `ON CONFLICT DO NOTHING` path catches the UNIQUE violation).

---

## 10. Sync Scheduler

**File:** `app/src/sync/scheduler.ts`

The scheduler wires three triggers that call `drainOutbox()`:

| Trigger | Implementation | Notes |
|---------|---------------|-------|
| App foreground | `AppState.addEventListener('change')` | Most reliable trigger; cancels retry timers |
| Connectivity restored | `NetInfo.addEventListener` | Critical: trainer offline all morning → uploads within seconds of getting WiFi |
| Background task | `expo-background-task` via Android WorkManager / iOS BGTaskScheduler | Requested interval: 1 hour; OS floor is 15 min |
| Foreground hourly safety net | `setInterval(60 * 60_000)` | Covers OEMs that throttle background tasks |

### Within-session retry

If a drain reports failures (network blip), the scheduler retries at: 5s → 15s → 60s, then stops. Foreground and connectivity listeners will catch recovery after that.

### Registering the scheduler

Called once in `_layout.tsx` after the session is ready:

```typescript
useEffect(() => {
  if (ready) void ensureSchedulerRegistered();
}, [ready]);
```

`ensureSchedulerRegistered()` is idempotent — safe to call multiple times.

---

## 11. SyncContext — React Integration Layer

**File:** `app/src/sync/SyncContext.tsx`

`SyncProvider` wraps the entire app (mounted in `_layout.tsx` inside `SyncProvider`) and exposes sync state to any screen via `useSyncStatus()`.

```typescript
interface SyncStatusValue {
  pending: number;       // count of queued + failed + uploading outbox rows
  syncState: SyncState;  // 'idle' | 'syncing' | 'ok' | 'failed' | 'auth_error'
  lastMessage: string | null; // human-readable status, auto-clears after 4.5s
  online: boolean;       // from NetInfo
  syncEpoch: number;     // increments on any outbox change — use as useEffect dep
  triggerSync(): Promise<void>;   // manual "tap to sync" — resets backoff first
  refreshPending(): Promise<void>; // re-reads pending count from SQLite
}
```

### Using it in a screen

```typescript
import { useSyncStatus } from '../src/sync/SyncContext';

function MyScreen() {
  const { pending, syncState, online, syncEpoch, triggerSync } = useSyncStatus();

  // Re-read local data whenever the outbox changes
  useEffect(() => {
    void loadMyData();
  }, [syncEpoch]);

  return (
    <View>
      {pending > 0 && <Text>{pending} records pending</Text>}
      <Button title="Sync now" onPress={triggerSync} disabled={syncState === 'syncing'} />
    </View>
  );
}
```

### SyncBar

`SyncBar` (mounted in `_layout.tsx`) reads `SyncContext` and shows a dismissible banner at the top of every screen when `lastMessage` is set.

---

## 12. Push Notifications

**File:** `app/src/features/push/notifications.ts`

The backend can send a push notification to nudge the app to drain its outbox. The app registers the Expo push token with the server on login:

```typescript
// Called after login or on first app launch with a valid session
await registerForPushNotificationsAsync();
// → requests permission
// → creates Android notification channel 'attendance-sync'
// → GET Expo push token
// → POST /v1/push/device-tokens { token, platform: 'android'|'ios' }
```

Tapping any notification triggers `drainOutbox('app_foreground')` via the response listener set up in `setupNotificationListeners()`.

---

## 13. Adding a New Endpoint

Follow these steps to add a new API call cleanly.

### Step 1 — Add the DTO types

In `app/src/api/types.ts`, add request and response interfaces:

```typescript
export interface MyNewRequest {
  fieldOne: string;
  fieldTwo: number;
}

export interface MyNewResponse {
  resultId: string;
  status: string;
}
```

### Step 2 — Add the client method

In `app/src/api/client.ts`, add a method to the `api` object:

```typescript
export const api = {
  // ... existing methods

  async myNewCall(req: MyNewRequest): Promise<MyNewResponse> {
    const { data } = await http.post<MyNewResponse>('/v1/my-resource', req);
    return data;
  },
};
```

For a GET with query params:
```typescript
async getMyResource(id: string, filter?: string): Promise<MyNewResponse> {
  const { data } = await http.get<MyNewResponse>('/v1/my-resource', {
    params: { id, ...(filter ? { filter } : {}) },
  });
  return data;
},
```

### Step 3 — Call it from a feature or screen

```typescript
import { api } from '../src/api/client';

async function doThing() {
  try {
    const result = await api.myNewCall({ fieldOne: 'x', fieldTwo: 42 });
    // handle result
  } catch (err) {
    // axios errors have err.response.status, err.response.data
    // 401s are handled automatically by the interceptor
  }
}
```

If the call writes data that must survive offline, add it to the outbox pattern instead of calling the API directly. If it is a read-only display call, you can call the API directly but cache the result in SQLite for offline fallback.

### Step 4 — Update error handling if needed

The 401 interceptor handles token expiry automatically. For other expected error codes (400, 404, 409), read `error.response?.data` in a `catch` block:

```typescript
} catch (err) {
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    const message = err.response?.data?.message ?? err.message;
    if (status === 409) { /* conflict */ }
    if (status === 404) { /* not found */ }
  }
}
```

---

## 14. Known Issues and Gaps

### Photo upload body format

**File:** `app/src/api/client.ts`, `uploadPhoto` method

The current implementation sends the photo as:
```typescript
{ uri, type: contentType, name: 'photo' }
```
as a JSON body with a matching `Content-Type: image/jpeg` header. This is a React Native pattern for `XMLHttpRequest`-based uploads, but Axios does not handle it the same way as the native `fetch`. If the backend endpoint expects `multipart/form-data`, the upload will fail or return a 400.

**Fix:** Replace the body with a `FormData` object:
```typescript
const form = new FormData();
form.append('photo', { uri, type: contentType, name: 'photo' } as unknown as Blob);
const { data } = await http.post<{ objectKey: string }>(
  `/v1/photos/upload/${eventId}`,
  form,
  { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 60_000 },
);
```

### Module-load URL capture

The axios instance captures `CURRENT_API_URL` at module initialization:
```typescript
const http = axios.create({ baseURL: CURRENT_API_URL, ... });
```
If the module loads before `_layout.tsx` calls `updateClientBaseUrl()`, the first few requests in the app's lifetime may hit `localhost:5000`. In practice this is not an issue because the token restore in `useSession` triggers before any authenticated request is made, and `_layout.tsx`'s `useEffect` runs before any screen renders. However it is worth knowing when debugging startup-time request failures.

### CMIS integration is not wired

`reference.ts` has a `fetchReferenceFromSource` stub that calls the Timely API. The CMIS path is commented out with the expected field mapping. No code change is needed outside that one function when CMIS is ready.

### No NetInfo guard on background drain

The background task (`expo-background-task`) calls `drainOutbox` without checking network reachability first. The outbox engine handles the failure gracefully (marks rows as failed with backoff), but it wastes a drain attempt. Add a `NetInfo.fetch()` check at the top of the task definition if battery usage becomes a concern.

---

## 15. Environment and Deployment

### Environment variables

| Variable | Where set | Purpose |
|----------|-----------|---------|
| `EXPO_PUBLIC_API_BASE_URL` | `app/.env` | Build-time default API URL |
| `apiUrl` | `app/app.config.ts` extra | Override at build time for specific build variants |

Variables prefixed `EXPO_PUBLIC_` are inlined at build time by Metro and are readable in the app bundle. Do not put secrets in them.

### Current deployment target

```
Production:  https://timelyv2.onrender.com
```

This URL is in `app/.env` and is the default for all builds unless overridden by `app.config.ts` or a server profile in Keychain.

### Backend

The backend is a C# ASP.NET application. Its source is in `backend/`. API routes are prefixed `/v1/`. The OpenAPI spec is planned for CI generation — until then, `app/src/api/types.ts` is the source of truth for the DTO contract.

### Testing API connectivity

Use the smoke test scripts in `scripts/`:

```bash
# Test API endpoints directly
bash scripts/smoke_api.sh

# Full end-to-end smoke test
bash scripts/smoke_full.sh
```
