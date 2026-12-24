import * as ImagePicker from 'expo-image-picker';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';

export interface CaptureResult {
  objectKey: string;
  localUri: string;
}

/**
 * Camera capture → server-side AVIF conversion.
 *
 * On physical devices: opens the camera directly.
 * On emulators without a hardware camera: falls back to the image library
 * so testing is not blocked (emulator camera is unreliable).
 *
 * Photo capture is best-effort — it never blocks the punch flow.
 * Returns null if the user cancels, permission is denied, or upload fails.
 */
export async function captureAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    // Request camera permission
    const camPerm = await ImagePicker.requestCameraPermissionsAsync();

    let asset: ImagePicker.ImagePickerAsset | null = null;

    if (camPerm.status === ImagePicker.PermissionStatus.GRANTED) {
      // Try the camera first
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: 'images',
        quality: 0.9,
        allowsEditing: false,
        exif: false,
      });

      if (result.canceled || !result.assets?.[0]?.uri) {
        // User cancelled — not an error
        return null;
      }
      asset = result.assets[0];
    } else {
      // No camera permission or no camera hardware (emulator) —
      // fall back to image library so QA testing still works.
      const libPerm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (libPerm.status !== ImagePicker.PermissionStatus.GRANTED) return null;

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: 'images',
        quality: 0.9,
        allowsEditing: false,
        exif: false,
      });

      if (result.canceled || !result.assets?.[0]?.uri) return null;
      asset = result.assets[0];
    }

    if (!asset?.uri) return null;

    // Upload — server converts to AVIF and patches the attendance_events row
    const { objectKey } = await api.uploadPhoto(eventId, asset.uri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: asset.uri };
  } catch {
    // Any failure (network, server error, camera crash) must not fail the punch
    return null;
  }
}

/**
 * Photo library picker — for re-submission or correction flows.
 */
export async function pickAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== ImagePicker.PermissionStatus.GRANTED) return null;

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: 'images',
      quality: 0.9,
      allowsEditing: false,
      exif: false,
    });

    if (result.canceled || !result.assets?.[0]?.uri) return null;
    const asset = result.assets[0];

    const { objectKey } = await api.uploadPhoto(eventId, asset.uri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: asset.uri };
  } catch {
    return null;
  }
}
