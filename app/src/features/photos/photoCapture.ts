import * as ImagePicker from 'expo-image-picker';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';

export interface CaptureResult {
  objectKey: string;
  localUri: string;
}

/**
 * Camera capture → server-side AVIF conversion flow.
 *
 * The outbox row is written first (in `capturePunch`); photo capture is
 * best-effort enrichment that runs asynchronously and never blocks attendance.
 *
 * The app POSTs the raw image to POST /v1/photos/upload/{eventId}.
 * The server converts to AVIF, stores at
 *   tenants/{tid}/batches/{batchCode}/{yyyy-MM-dd}/{eventId}.avif
 * and patches the attendance_events row in one step.
 *
 * Returns the object key on success, null if the user cancels or permission
 * is denied — the event is still queued without a photo.
 */
export async function captureAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  // 1. Camera permission
  const { status } = await ImagePicker.requestCameraPermissionsAsync();
  if (status !== ImagePicker.PermissionStatus.GRANTED) return null;

  // 2. Launch camera
  const result = await ImagePicker.launchCameraAsync({
    mediaTypes: 'images',
    quality: 0.9,       // keep source quality high — server converts + compresses
    allowsEditing: false,
    exif: false,        // GPS goes via the explicit GPS capture, not EXIF
  });

  if (result.canceled || !result.assets[0]) return null;
  const asset = result.assets[0];
  if (!asset.uri) return null;

  try {
    // 3. Upload to API — single call; server converts to AVIF and stores.
    const { objectKey } = await api.uploadPhoto(eventId, asset.uri);

    // 4. Persist the key in the local outbox row so it survives a crash
    //    before the next sync drain sees it.
    await attachEnrichment(eventId, { photoObjectKey: objectKey });

    return { objectKey, localUri: asset.uri };
  } catch {
    // Photo failure must never fail the punch flow
    return null;
  }
}

/**
 * Photo library picker alternative (for re-submission or correction flows).
 */
export async function pickAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (status !== ImagePicker.PermissionStatus.GRANTED) return null;

  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: 'images',
    quality: 0.9,
    allowsEditing: false,
    exif: false,
  });

  if (result.canceled || !result.assets[0]) return null;
  const asset = result.assets[0];
  if (!asset.uri) return null;

  try {
    const { objectKey } = await api.uploadPhoto(eventId, asset.uri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: asset.uri };
  } catch {
    return null;
  }
}
