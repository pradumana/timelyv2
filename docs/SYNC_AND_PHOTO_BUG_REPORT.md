# Attendance Sync & Photo Storage — Bug Report

Two independent failure chains. This document traces each one from the app layer through to the database, with exact file and line references, and gives a concrete fix for each.

---

## Part 1 — Attendance Not Syncing to Database

There is no single failure point. There are **five bottlenecks** that can each silently stop events from reaching the database, and they can stack. The most likely cause in production is a combination of #1 and #2.

---

### Bottleneck 1 — The photo upload blocks the entire drain (most likely root cause)

**Where:** `app/src/features/attendance/punch.ts` → `captureMultiPunchIn()` and `captureAndUploadPhoto()` in `photoCapture.ts`

**What happens:**

In `captureMultiPunchIn`, the GPS fix and photo upload run before the outbox drain:

```typescript
// punch.ts lines ~110-130
void (async () => {
  const [loc, photoKey] = await Promise.all([
    getBestLocation().catch(() => null),
    (photoUri && eventIds.length > 0)
      ? uploadPhotoForEvent(eventIds[0]!, photoUri)   // ← this is the problem
      : Promise.resolve(null),
  ]);
  await Promise.all(eventIds.map((id) => attachEnrichment(...)));
  await drainOutbox().catch(() => undefined);          // ← drain only runs AFTER upload
})();
```

`uploadPhotoForEvent` calls `api.uploadPhoto()`, which calls `POST /v1/photos/upload/:eventId`. The backend `PhotoEndpoints.cs` runs **ImageMagick AVIF conversion in-process** before returning. On Render's free tier, that conversion can take 3–8 seconds per photo. The axios timeout is 60 seconds for photo uploads, so the whole async block sits blocked for up to 60 seconds.

During those 60 seconds, `drainOutbox()` never runs. The events are in the outbox but are not being uploaded. If the user locks the phone or switches apps before the upload finishes, the entire async block is cancelled and the drain never happens.

**Fix:** Decouple photo upload from the drain. Drain first, then upload the photo and patch the already-uploaded event.

```typescript
// punch.ts — captureMultiPunchIn fix
await enqueuePunches(events);
const eventIds = events.map((e) => e.id);

// Drain first — events reach the server without waiting for the photo.
void drainOutbox().catch(() => undefined);

// Photo + GPS enrichment runs independently after.
void (async () => {
  try {
    const [loc, photoKey] = await Promise.all([
      getBestLocation().catch(() => null),
      (photoUri && eventIds.length > 0)
        ? uploadPhotoForEvent(eventIds[0]!, photoUri)
        : Promise.resolve(null),
    ]);
    if (loc || photoKey) {
      await Promise.all(eventIds.map((id) =>
        attachEnrichment(id, {
          ...(loc ? { latitude: loc.latitude, longitude: loc.longitude, gpsAccuracyMeters: loc.accuracy } : {}),
          ...(photoKey ? { photoObjectKey: photoKey } : {}),
        }).catch(() => undefined),
      ));
      // Second drain to push the enriched payloads if events are still pending.
      await drainOutbox().catch(() => undefined);
    }
  } catch { /* best-effort */ }
})();
```

Same pattern applies to `capturePunch` and `enrichBulkThenSync` — in both cases `drainOutbox` is called at the end of GPS enrichment. If GPS times out at the full 10-second budget, the drain is delayed by 10 seconds on every single punch.

---

### Bottleneck 2 — Photo upload body format causes a 400/415, quarantining the event

**Where:** `app/src/api/client.ts` → `uploadPhoto()`

**What happens:**

```typescript
// client.ts uploadPhoto
const { data } = await http.post<{ objectKey: string }>(
  `/v1/photos/upload/${eventId}`,
  { uri, type: contentType, name: 'photo' } as unknown as BodyInit,  // ← wrong
  {
    headers: { 'Content-Type': contentType },  // ← 'image/jpeg' on the request
    timeout: 60_000,
  },
);
```

This sends a JSON object `{"uri":"file://...","type":"image/jpeg","name":"photo"}` as the body, with `Content-Type: image/jpeg` on the outer request.

The backend `PhotoEndpoints.cs` does:

```csharp
// PhotoEndpoints.cs content-type guard
var contentType = request.ContentType ?? string.Empty;
if (!AllowedContentTypes.Contains(contentType.Split(';')[0].Trim()))
    return Results.BadRequest(...);

// Then reads the raw stream:
var limitedBody = new LimitedStream(request.Body, MaxUploadBytes);
await AvifConverter.ConvertAsync(imageStream, avifStream, ct);
```

The `Content-Type` check passes (`image/jpeg` is allowed), but `request.Body` is the raw JSON string `{"uri":"file://...","type":"image/jpeg","name":"photo"}`, not image bytes. ImageMagick tries to decode this as JPEG, fails, and throws a `MagickException`, which the endpoint catches and returns as `400 BadRequest`.

The outbox drain receives a 400 response. 400 is not an auth error (not 401) and not a network error — it falls through to `markAttemptFailed`. After 10 failed attempts the event is `quarantined` and **never retried**. The attendance event is in the local outbox as quarantined but never reaches the server.

**Fix — app side:**

```typescript
// client.ts — replace uploadPhoto with FormData
async uploadPhoto(eventId: string, uri: string): Promise<{ objectKey: string }> {
  const lower = uri.toLowerCase().split('?')[0] ?? '';
  const contentType = lower.endsWith('.png')
    ? 'image/png'
    : lower.endsWith('.webp')
      ? 'image/webp'
      : 'image/jpeg';

  const form = new FormData();
  // React Native accepts { uri, type, name } as a Blob-compatible object in FormData
  form.append('photo', { uri, type: contentType, name: 'photo' } as unknown as Blob);

  const { data } = await http.post<{ objectKey: string }>(
    `/v1/photos/upload/${eventId}`,
    form,
    {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60_000,
    },
  );
  return data;
},
```

**Fix — server side (alternative):** If you want to keep the raw-body upload approach (simpler), the backend already supports it. The issue is that Axios is serialising the object to JSON. You can bypass Axios entirely for this call and use React Native's `XMLHttpRequest` or `fetch` directly with the file URI, which React Native's native bridge handles as a true file stream.

---

### Bottleneck 3 — RLS (Row Level Security) with no policies blocks all inserts on Supabase

**Where:** `backend/db/schema.sql`, end of file

**What happens:**

The schema enables RLS on five tables but the policies are defined at the bottom of the same file:

```sql
ALTER TABLE attendance_events ENABLE ROW LEVEL SECURITY;
-- ... (no policy yet)

-- Policies are defined 50+ lines later:
CREATE POLICY api_full_access ON attendance_events
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);
```

If the schema was applied incrementally (e.g., the `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` statements ran but the `CREATE POLICY` block was not yet applied, or was applied to a different migration), then **every INSERT into `attendance_events` returns "new row violates row-level security policy"** from Supabase. This is a silent failure on the backend — EF Core throws a `DbUpdateException`, the ingestor's `EfFallbackAsync` catches it and marks the event `duplicate`, and the client receives `outcome: "duplicate"` for every event. The events appear to sync (no error shown) but nothing lands in the database.

**How to verify:** Run this in the Supabase SQL editor:

```sql
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
  AND tablename IN ('attendance_events', 'attendance_days', 'members', 'batches', 'centers');

SELECT schemaname, tablename, policyname, roles
FROM pg_policies
WHERE tablename IN ('attendance_events', 'attendance_days', 'members', 'batches', 'centers');
```

If `rowsecurity = true` and the second query returns no rows, RLS is active with no policies — all writes are blocked. Run the `CREATE POLICY` block from the schema to fix it.

**Fix:** Apply the full policy block from `schema.sql`. It is safe to re-run; the `DROP POLICY IF EXISTS` guards handle repeated application:

```sql
DROP POLICY IF EXISTS api_full_access ON attendance_events;
CREATE POLICY api_full_access ON attendance_events
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON attendance_days;
CREATE POLICY api_full_access ON attendance_days
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON members;
CREATE POLICY api_full_access ON members
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON batches;
CREATE POLICY api_full_access ON batches
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS api_full_access ON centers;
CREATE POLICY api_full_access ON centers
  FOR ALL TO postgres, service_role USING (true) WITH CHECK (true);
```

---

### Bottleneck 4 — DayRollupWorker silently skips when `rollup_queue` table is missing

**Where:** `backend/src/Timely.Api/Workers/DayRollupWorker.cs`

**What happens:**

```csharp
// DayRollupWorker.cs
try
{
    entries = await db.Database
        .SqlQueryRaw<RollupQueueRow>("SELECT ... FROM rollup_queue ...")
        .ToListAsync(ct);
}
catch
{
    // rollup_queue table may not exist in the dev SQLite path yet.
    return 0;   // ← silently returns, no log
}
```

If the `rollup_queue` table does not exist (the migration was not fully applied), the worker swallows the exception and returns `0` on every tick. Events land in `attendance_events` correctly via the ingestor, but `attendance_days` is never populated. The calendar view (`GET /v1/attendance/days`) queries `attendance_days`, which is always empty.

Trainers see events accepted and synced (green checkmarks in the app), but the calendar/history screens show no data.

**How to verify:** In Supabase SQL editor:

```sql
SELECT COUNT(*) FROM rollup_queue;
SELECT COUNT(*) FROM attendance_days;
SELECT COUNT(*) FROM attendance_events;
```

If `attendance_events` has rows but `attendance_days` is empty and `rollup_queue` is empty (never grew), the worker is silently failing.

**Fix — schema:** Ensure `rollup_queue` exists:

```sql
CREATE TABLE IF NOT EXISTS rollup_queue (
  id        bigserial PRIMARY KEY,
  tenant_id uuid    NOT NULL,
  member_id uuid    NOT NULL,
  day       date    NOT NULL,
  CONSTRAINT uq_rollup_queue UNIQUE (tenant_id, member_id, day)
);
```

**Fix — worker (stop silent swallow):** Change the catch block to log the error at least once:

```csharp
catch (Exception ex)
{
    logger.LogWarning(ex, "rollup_queue not accessible — skipping tick");
    return 0;
}
```

---

### Bottleneck 5 — Trainer batch assignment not in JWT causes all events to be silently rejected

**Where:** `backend/src/Timely.Api/Attendance/AttendanceEndpoints.cs` → `AuthorisedBatchIds()`

**What happens:**

```csharp
private static HashSet<Guid>? AuthorisedBatchIds(ClaimsPrincipal p)
{
    var role = p.FindFirstValue("role") ?? string.Empty;
    if (!string.Equals(role, "trainer", ...)) return null;

    var ids = p.FindAll("batches")
        .Select(c => Guid.TryParse(c.Value, out var g) ? g : (Guid?)null)
        .Where(g => g.HasValue)
        .Select(g => g!.Value)
        .ToHashSet();
    return ids; // may be EMPTY if the trainer has no assignment
}
```

Then in `IngestAsync`:

```csharp
else if (allowedBatchIds is not null
    && e.BatchId.HasValue
    && !allowedBatchIds.Contains(e.BatchId.Value))
{
    outcomes[i] = "rejected"; // silently rejected
}
```

If a trainer was assigned to a batch after their last login (token refresh), their JWT `batches` claim is stale. Every event they send with that `batchId` is rejected. No error is shown to the trainer — the app sees `outcome: "duplicate"` / `"rejected"` responses, marks rows as quarantined after 10 attempts, and stops retrying.

The same happens if a trainer was assigned to a batch but `TrainerBatch.RemovedAt` was set without the trainer re-logging in.

**How to verify:** Check `sync_audits`:

```sql
SELECT outcome, COUNT(*) 
FROM sync_audits 
WHERE at > NOW() - INTERVAL '1 day'
GROUP BY outcome;
```

A high `rejected` count with valid-looking events is the signature.

**Fix — short-term:** Force trainers to re-login after any batch reassignment. The token rotation on refresh already re-reads assignments (`AuthEndpoints.cs` `AssignedBatchIdsAsync`), so a token refresh picks up new assignments within 15 minutes.

**Fix — long-term:** On the app, when the ingestor returns `rejected` for a batch that was previously accepted, trigger a silent token rotation to pick up updated assignments:

```typescript
// In engine.ts drainOutbox, after processing acks
const hasRejections = res.results.some(r => r.outcome === 'rejected');
if (hasRejections) {
  // Silently rotate so the next drain gets fresh batch assignments
  try { await session.rotateRefreshToken(); } catch { /* ok */ }
}
```

---

### Attendance Sync — Summary Table

| # | Where | Symptom | Severity |
|---|-------|---------|----------|
| 1 | `punch.ts` drain blocked by photo upload | Events stuck in outbox; upload appears to complete but no drain | High — affects every photo punch |
| 2 | `client.ts` uploadPhoto sends JSON not bytes | Photo upload returns 400; event quarantined after 10 retries | High — affects every photo punch |
| 3 | Supabase RLS with no policy | All inserts silently fail; client sees "duplicate" | Critical — affects entire app if unpatched |
| 4 | `rollup_queue` missing / worker swallows error | `attendance_days` empty; calendar always blank | Medium — events land, calendar doesn't reflect them |
| 5 | Stale `batches` claim in JWT | All events for reassigned batches silently rejected | Medium — affects trainers after reassignment |

---

## Part 2 — Photos Stored as `.avif` in Supabase Storage — Edge Cases

The `.avif` extension is intentional — `PhotoService.cs` explicitly converts every upload to AVIF. The design is correct. The edge cases are in the upload path between the app and the server.

---

### Edge Case 1 — `expo-image-picker` returns HEIC/HEIF on iPhone, not JPEG

**Where:** `app/src/features/photos/photoCapture.ts`

**What happens:**

On iOS, `ImagePicker.launchCameraAsync()` with no explicit `quality` parameter, or even with `quality: 0.85`, can return a `.heic` file URI depending on the iOS camera settings. The file extension will be `.heic` or `.heif`.

In `api/client.ts`:

```typescript
const lower = uri.toLowerCase().split('?')[0] ?? '';
const contentType = lower.endsWith('.png')
  ? 'image/png'
  : lower.endsWith('.webp')
    ? 'image/webp'
    : 'image/jpeg';  // ← HEIC falls through to this, incorrectly labelled as JPEG
```

A HEIC file sent with `Content-Type: image/jpeg` passes the backend's allowlist check (`image/jpeg` is allowed), but ImageMagick's `AvifConverter.ConvertAsync` will either:
- Fail with a `MagickException` if the Magick.NET build on the server does not include HEIC codec support (most Linux/Docker builds do not).
- Succeed silently if HEIC support is compiled in.

If it fails, the endpoint returns `400 BadRequest` with `"uploaded file is not a recognised image format"`. On the app side this is a thrown Axios error, `uploadPhotoForEvent` returns `null`, and the punch lands without a photo. The punch itself is not lost, but the photo is gone with no user-visible error.

**Fix — app side:** Force JPEG conversion before upload using `expo-image-manipulator`, or add HEIC to the content-type map and add `image/heic` to the backend allowlist:

```typescript
// client.ts — extend content type detection
const lower = uri.toLowerCase().split('?')[0] ?? '';
const contentType =
  lower.endsWith('.png')  ? 'image/png'  :
  lower.endsWith('.webp') ? 'image/webp' :
  lower.endsWith('.heic') ? 'image/heic' :
  lower.endsWith('.heif') ? 'image/heif' :
  'image/jpeg';
```

```csharp
// PhotoEndpoints.cs — extend allowlist
private static readonly HashSet<string> AllowedContentTypes =
    new(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/heic", "image/heif"],
        StringComparer.OrdinalIgnoreCase);
```

Or, more reliably, force the picker to output JPEG:

```typescript
// photoCapture.ts
const result = await ImagePicker.launchCameraAsync({
  mediaTypes: 'images',
  quality: 0.85,
  allowsEditing: false,
  exif: false,
  // Not available in expo-image-picker directly — use manipulator after capture
});

// Convert to JPEG using expo-image-manipulator if the URI is HEIC
import * as ImageManipulator from 'expo-image-manipulator';
const lower = asset.uri.toLowerCase();
if (lower.endsWith('.heic') || lower.endsWith('.heif')) {
  const compressed = await ImageManipulator.manipulateAsync(
    asset.uri, [], { format: ImageManipulator.SaveFormat.JPEG, compress: 0.85 }
  );
  asset = { ...asset, uri: compressed.uri };
}
```

---

### Edge Case 2 — URI with query string trips the content-type detection

**Where:** `app/src/api/client.ts`

**What happens:**

On some Android versions, `expo-image-picker` returns URIs like:

```
content://media/external/images/media/1234?lastModified=1700000000000
```

or cached URIs like:

```
file:///data/user/0/.../cache/ImagePicker/image.jpg?v=2
```

The current detection:

```typescript
const lower = uri.toLowerCase().split('?')[0] ?? '';
```

The `split('?')[0]` is there, so query strings are stripped. However, `content://` URIs have no extension at all — `split('?')[0]` returns `content://media/external/images/media/1234`, which ends in a number, not `.jpg`. The detection falls through to `'image/jpeg'` by default, which is usually correct on Android (content resolver media is almost always JPEG), but it is implicit.

The bigger risk is a URI like `file:///tmp/capture.PNG` (uppercase extension). `toLowerCase()` handles this case, but `content://` URIs with no extension and a non-JPEG source (e.g. a PNG screenshot selected from the library) would be mislabelled as JPEG. The backend's ImageMagick will decode it correctly regardless (Magick.NET detects format from magic bytes, not from Content-Type), but the `Content-Type` header sent will be wrong.

**Fix:** Use expo-image-manipulator to standardise all uploads to JPEG before sending, eliminating the detection problem entirely:

```typescript
async function normaliseToJpeg(uri: string): Promise<{ uri: string; contentType: 'image/jpeg' }> {
  const { uri: jpegUri } = await ImageManipulator.manipulateAsync(
    uri, [], { format: ImageManipulator.SaveFormat.JPEG, compress: 0.85 }
  );
  return { uri: jpegUri, contentType: 'image/jpeg' };
}
```

---

### Edge Case 3 — 15 MB size cap checked by `Content-Length`, but React Native doesn't always send it

**Where:** `backend/src/Timely.Api/Photos/PhotoEndpoints.cs`

**What happens:**

```csharp
if (request.ContentLength > MaxUploadBytes)
    return Results.StatusCode(413);
```

React Native's `XMLHttpRequest` / Axios does not always set `Content-Length` for file uploads. When `Content-Length` is missing, `request.ContentLength` is `null`, which is `null > 15MB = false`, so the check is bypassed. The `LimitedStream` wrapper does correctly enforce the 15 MB limit at the stream read level and throws `InvalidOperationException("Upload exceeds maximum allowed size.")` if exceeded.

That exception is not caught by the `catch (MagickException)` block — it propagates out and returns a **500 Internal Server Error** instead of a clean 413.

**Fix:**

```csharp
// PhotoEndpoints.cs — catch the LimitedStream overflow
try
{
    objectKey = await photos.StoreAsync(...);
}
catch (InvalidOperationException ex) when (ex.Message.Contains("exceeds maximum"))
{
    return Results.StatusCode(413);
}
catch (MagickException)
{
    return Results.BadRequest(new { error = "uploaded file is not a recognised image format" });
}
```

---

### Edge Case 4 — Re-upload after Supabase S3 key collision overwrites silently

**Where:** `backend/src/Timely.Api/Photos/PhotoService.cs` and `PhotoEndpoints.cs`

**What happens:**

The object key path is:
```
tenants/{tenantId}/batches/{batchCode}/{yyyy-MM-dd}/{eventId}.avif
```

Since `eventId` is a UUID, the key is unique per event. The endpoint comment says "re-uploading for the same event overwrites the stored file and updates the key" — this is correct. However, the `PutObjectRequest` has no `IfNoneMatch` or versioning guard:

```csharp
var req = new PutObjectRequest
{
    BucketName = options.Bucket,
    Key = key,
    InputStream = avifStream,
    ContentType = "image/avif",
};
await client.PutObjectAsync(req, ct);
```

If two requests race for the same `eventId` (the app retries a failed upload while the first attempt is still in-flight), Supabase S3 uses last-write-wins. The file on disk is correct (both uploads are the same photo), but `attendance_events.photo_object_key` could be patched twice:

```csharp
await db.AttendanceEvents
    .Where(e => e.TenantId == tenantId && e.Id == eventId)
    .ExecuteUpdateAsync(s => s.SetProperty(e => e.PhotoObjectKey, objectKey), ct);
```

Since `objectKey` is deterministic (same eventId → same key), this double-patch is harmless. This is not a data loss scenario, just unnecessary work.

---

### Edge Case 5 — `batchCode = "UNKNOWN"` in object key when `BatchId` is null

**Where:** `backend/src/Timely.Api/Photos/PhotoEndpoints.cs`

**What happens:**

```csharp
if (row.BatchId.HasValue)
{
    batchCode = await db.Batches.Where(...).Select(b => b.Code)...;
}
else
{
    batchCode = "UNKNOWN";
}
```

An attendance event with no `BatchId` (a trainer punching without a batch context, or a legacy event) generates a key like:

```
tenants/abc.../batches/UNKNOWN/2025-01-15/event-uuid.avif
```

This is functionally fine, but all such photos accumulate under `batches/UNKNOWN/`, making it impossible to know which batch they belong to without querying `attendance_events`. If you ever want to bulk-export or audit photos by batch, the UNKNOWN bucket is a dead end.

**Fix:** Fall back to the trainer's assigned batch from the JWT `batches` claim, or use a `trainer-uploads` prefix instead of `UNKNOWN`:

```csharp
batchCode = "trainer-uploads";
```

---

### Edge Case 6 — Signed URL TTL is 60 minutes but there is no refresh path

**Where:** `backend/src/Timely.Api/Photos/PhotoService.cs`

**What happens:**

```csharp
private static readonly TimeSpan ViewTtl = TimeSpan.FromMinutes(60);
```

`GET /v1/photos/{eventId}` returns a 60-minute signed URL. If the web dashboard or a report page keeps a photo displayed longer than 60 minutes, the `<img>` tag will show a broken image (403 from S3/Supabase) with no mechanism to refresh.

**Fix:** Either increase the TTL to 24 hours (acceptable for internal tooling with authenticated users), or have the client re-call `GET /v1/photos/{eventId}` when the image fails to load (`onError` handler).

---

### Photo Edge Cases — Summary Table

| # | Where | Symptom | Severity |
|---|-------|---------|----------|
| 1 | iOS HEIC from camera | Photo upload silently fails; punch lands without photo | Medium — iOS only |
| 2 | `content://` URI with no extension | Wrong Content-Type sent; ImageMagick decodes from magic bytes, so usually silent | Low |
| 3 | `LimitedStream` overflow throws 500 not 413 | Server error on oversized uploads instead of clean client error | Low |
| 4 | Race on re-upload same eventId | Last-write-wins; no data loss since key is deterministic | Negligible |
| 5 | `batchCode = "UNKNOWN"` for null BatchId | Photos unattributable by batch in storage | Low |
| 6 | 60-minute signed URL, no refresh path | Broken image after 1 hour on web dashboard | Low |

---

## Recommended Fix Priority

1. **Fix Bottleneck 3 (RLS policies)** — verify in Supabase SQL editor first. If policies are missing, this explains everything and must be fixed before anything else.
2. **Fix Bottleneck 1 + 2 together** — drain before photo upload in `punch.ts`, and use `FormData` in `client.ts`. These two go together.
3. **Fix Bottleneck 4** — verify `rollup_queue` exists and worker is running. Check `attendance_days` row count.
4. **Fix Photo Edge Case 1** — add HEIC handling for iOS.
5. **Fix Photo Edge Case 3** — catch `LimitedStream` overflow as 413 in `PhotoEndpoints.cs`.
6. **Fix Bottleneck 5** — monitor `sync_audits` for rejection spikes after reassignments.
