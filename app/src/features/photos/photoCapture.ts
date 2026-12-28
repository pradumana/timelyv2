/**
 * Photo capture → persist → queue → upload.
 *
 * The upload is decoupled from the punch flow in two stages:
 *
 *   Stage 1 (capture time, this module)
 *     - Normalise camera asset to JPEG.
 *     - Copy the JPEG into documentDirectory (survives kills and OS cache eviction).
 *     - Insert a photo_queue row (idempotent, survives kills).
 *     - Attempt an immediate upload — succeeds on a good network connection.
 *       On failure (offline, 404 because the punch hasn't landed yet, any error)
 *       the row stays in the queue; the local file is NOT deleted.
 *
 *   Stage 2 (after every outbox drain, engine.ts → drainPhotoQueue)
 *     - Re-attempts every pending photo whose attendance_events row is confirmed
 *       synced, eliminating the 404 race.
 *     - Deletes the local file only after the server confirms the upload.
 *     - Increments attempt counter with exponential backoff; quarantines at 10.
 */

import * as Camera from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { enqueuePendingPhoto, markPhotoDone } from '../../db/photoQueue';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';
import * as FileSystem from 'expo-file-system/legacy';

export interface CaptureResult { objectKey: string; localUri: string }

// ─── JPEG normalisation ───────────────────────────────────────────────────────

/**
 * Re-encode any image format as JPEG at 82% quality.
 *
 * iOS camera writes HEIC when "High Efficiency" is selected in Settings.
 * Magick.NET on the backend (Linux/Docker) cannot decode HEIC without libheif,
 * so we always convert client-side. This also unifies content-type handling.
 */
export async function normaliseToJpeg(uri: string): Promise<string> {
  try {
    const result = await ImageManipulator.manipulateAsync(
      uri,
      [],
      { format: ImageManipulator.SaveFormat.JPEG, compress: 0.82 },
    );
    return result.uri;
  } catch {
    // Fallback: use original URI. The punch is already recorded; best effort.
    return uri;
  }
}

// ─── Shared upload helper ─────────────────────────────────────────────────────

/**
 * Attempt an immediate upload of a photo that is already persisted locally.
 *
 * Returns the objectKey on success, null on any failure (the queue row was
 * already written before this is called, so failure is safe to swallow here).
 */
async function attemptImmediateUpload(
  eventId: string,
  persistedUri: string,
): Promise<string | null> {
  try {
    const { objectKey } = await api.uploadPhoto(eventId, persistedUri);
    // Confirm: patch the outbox payload so re-uploads send photo_object_key.
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    // Success — delete the local file now; drainPhotoQueue won't re-upload.
    await FileSystem.deleteAsync(persistedUri, { idempotent: true }).catch(() => undefined);
    // Mark the queue row done so the drain loop skips it.
    await markPhotoDone(eventId);
    console.log(`[Photo] immediate upload OK for event ${eventId} → ${objectKey}`);
    return objectKey;
  } catch (err: unknown) {
    const e = err as { response?: { status?: number; data?: unknown }; message?: string };
    const status = e.response?.status;
    // Log the real failure reason — this is what was previously swallowed.
    console.log(
      `[Photo] immediate upload deferred for event ${eventId} — HTTP ${status ?? 'network'} "${e.message ?? ''}" — queued for retry`,
      e.response?.data ?? '',
    );
    // Don't delete the local file; leave the queue row as 'pending' for drainPhotoQueue.
    return null;
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Camera capture flow for a single punch-in.
 *
 * Returns CaptureResult if the upload succeeded immediately, or
 * { objectKey: '', localUri } if the photo is queued for a later retry.
 * Always returns non-null when a photo was taken (the punch still records
 * even if null is returned — this never blocks the punch flow).
 */
export async function captureAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    const { status } = await Camera.Camera.requestCameraPermissionsAsync();
    const cameraGranted = status === Camera.PermissionStatus.GRANTED;

    let asset: ImagePicker.ImagePickerAsset | null = null;

    if (cameraGranted) {
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: 'images',
        quality: 0.85,
        allowsEditing: false,
        exif: false,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return null;
      asset = result.assets[0];
    } else {
      const libPerm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (libPerm.status !== ImagePicker.PermissionStatus.GRANTED) return null;
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: 'images',
        quality: 0.85,
        allowsEditing: false,
        exif: false,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return null;
      asset = result.assets[0];
    }

    if (!asset?.uri) return null;

    // 1. Normalise to JPEG — deterministic format, strips HEIC.
    const jpegUri = await normaliseToJpeg(asset.uri);

    // 2. Persist to documentDirectory and enqueue — survives app kill from here.
    const persistedUri = await enqueuePendingPhoto(eventId, jpegUri);

    // 3. Attempt immediate upload (fast path; queued retry covers the rest).
    const objectKey = await attemptImmediateUpload(eventId, persistedUri);

    return objectKey
      ? { objectKey, localUri: persistedUri }
      : { objectKey: '', localUri: persistedUri }; // queued; objectKey set later by drain
  } catch (err) {
    console.error(`[Photo] captureAndUploadPhoto error for event ${eventId}`, err);
    return null;
  }
}

/**
 * Queue a class photo for a batch of punch events (multi-mark path).
 *
 * Uses the durable photo queue — same as the single-mark path — so a 404
 * (punch not yet synced) or any network failure leaves the photo queued with
 * a persistent local copy instead of silently dropping it (A5).
 *
 * Returns the objectKey when the immediate upload succeeds, null when the
 * photo is queued for retry (the drain will attach it later).
 */
export async function queueClassPhoto(eventId: string, rawUri: string): Promise<string | null> {
  try {
    const jpegUri = await normaliseToJpeg(rawUri);
    const persistedUri = await enqueuePendingPhoto(eventId, jpegUri);
    return await attemptImmediateUpload(eventId, persistedUri);
  } catch (err) {
    console.error(`[Photo] queueClassPhoto error for event ${eventId}`, err);
    return null;
  }
}

/** Photo library picker — for correction / re-submission flows. */
export async function pickAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== ImagePicker.PermissionStatus.GRANTED) return null;

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: 'images',
      quality: 0.85,
      allowsEditing: false,
      exif: false,
    });
    if (result.canceled || !result.assets?.[0]?.uri) return null;

    const jpegUri = await normaliseToJpeg(result.assets[0].uri);
    const persistedUri = await enqueuePendingPhoto(eventId, jpegUri);
    const objectKey = await attemptImmediateUpload(eventId, persistedUri);

    return objectKey
      ? { objectKey, localUri: persistedUri }
      : { objectKey: '', localUri: persistedUri };
  } catch (err) {
    console.error(`[Photo] pickAndUploadPhoto error for event ${eventId}`, err);
    return null;
  }
}
