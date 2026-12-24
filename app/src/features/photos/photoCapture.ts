import * as Camera from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';

export interface CaptureResult { objectKey: string; localUri: string }

/**
 * Camera capture → server AVIF conversion.
 *
 * Strategy (Android + iOS):
 *   1. Request camera permission via expo-camera (shows the system dialog on
 *      both platforms; expo-image-picker's own request is unreliable on Android
 *      API 34+ when the app was installed without granting).
 *   2. If granted  → open camera via ImagePicker.launchCameraAsync.
 *   3. If denied   → fall back to image library (emulator / no camera device).
 *   4. Any failure → return null; the punch still records without a photo.
 *
 * Photo upload is best-effort — it must never block or fail the punch flow.
 */
export async function captureAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    // Use expo-camera for the permission request — it reliably shows the
    // system dialog on Android API 33+ where expo-image-picker's camera
    // permission request silently returns 'denied' without prompting.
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
      if (result.canceled || !result.assets?.[0]?.uri) return null; // user cancelled
      asset = result.assets[0];
    } else {
      // No camera — try image library (covers emulators and permission-denied cases)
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

    const { objectKey } = await api.uploadPhoto(eventId, asset.uri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: asset.uri };
  } catch {
    return null; // never fail the punch
  }
}

/** Photo library picker — for correction / re-submission flows. */
export async function pickAndUploadPhoto(eventId: string): Promise<CaptureResult | null> {
  try {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== ImagePicker.PermissionStatus.GRANTED) return null;
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: 'images', quality: 0.85, allowsEditing: false, exif: false,
    });
    if (result.canceled || !result.assets?.[0]?.uri) return null;
    const { objectKey } = await api.uploadPhoto(eventId, result.assets[0].uri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: result.assets[0].uri };
  } catch {
    return null;
  }
}
