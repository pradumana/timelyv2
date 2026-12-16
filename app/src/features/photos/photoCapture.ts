import * as ImagePicker from 'expo-image-picker';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';

export interface CaptureResult {
  objectKey: string;
  localUri: string;
}

/**
 * Detect the MIME type from a URI's file extension.
 * Falls back to image/jpeg which is what the camera produces on most devices.
 * Supported by the backend: image/jpeg, image/png, image/webp.
 */
function mimeFromUri(uri: string): string {
  const lower = uri.toLowerCase().split('?')[0] ?? '';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

async function uploadToStorage(uploadUrl: string, uri: string): Promise<boolean> {
  const contentType = mimeFromUri(uri);
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    // React Native's patched fetch accepts { uri, type, name } as a body for file uploads.
    body: { uri, type: contentType, name: 'photo' } as unknown as BodyInit,
  });
  return response.ok;
}

/**
 * Camera capture → S3-presigned upload flow.
 *
 * The outbox row is written first (in `capturePunch`); photo capture is
 * best-effort enrichment that runs asynchronously and never blocks attendance.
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
    quality: 0.75,
    allowsEditing: false,
    exif: false, // never include EXIF GPS — coordinates come from explicit GPS capture
  });
  if (result.canceled || !result.assets[0]) return null;

  const asset = result.assets[0];
  if (!asset.uri) return null;

  try {
    // 3. Presign — pass the actual content type so the backend issues the
    //    correct signed URL and can validate the declared type.
    const contentType = mimeFromUri(asset.uri);
    const { uploadUrl, objectKey } = await api.presignPhoto(eventId, contentType);

    // 4. Upload directly to object storage (never through the API server)
    const uploaded = await uploadToStorage(uploadUrl, asset.uri);
    if (!uploaded) return null;

    // 5. Patch the local outbox row first so the confirmed key is durable
    //    before we notify the server. If the app crashes after this point, the
    //    outbox row already carries the key; a re-drain won't lose it even if
    //    confirmPhoto never fires (the server idempotency guard handles that).
    await attachEnrichment(eventId, { photoObjectKey: objectKey });

    // 6. Confirm on the server so it patches attendance_events.photo_object_key.
    await api.confirmPhoto(eventId, objectKey);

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
    quality: 0.75,
    allowsEditing: false,
    exif: false,
  });
  if (result.canceled || !result.assets[0]) return null;

  const asset = result.assets[0];
  if (!asset.uri) return null;

  try {
    const contentType = mimeFromUri(asset.uri);
    const { uploadUrl, objectKey } = await api.presignPhoto(eventId, contentType);
    const uploaded = await uploadToStorage(uploadUrl, asset.uri);
    if (!uploaded) return null;
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    await api.confirmPhoto(eventId, objectKey);
    return { objectKey, localUri: asset.uri };
  } catch {
    return null;
  }
}
