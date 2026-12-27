import * as Camera from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { api } from '../../api/client';
import { attachEnrichment } from '../../db/outbox';

export interface CaptureResult { objectKey: string; localUri: string }

/**
 * Normalise any image asset to JPEG using expo-image-manipulator.
 *
 * iOS camera returns HEIC/HEIF on devices where "High Efficiency" is enabled
 * in Settings → Camera → Formats. The backend accepts HEIC in its allowlist,
 * but Magick.NET on Linux (Render/Docker) is built without the HEIC codec —
 * ImageMagick cannot decode HEIC unless libheif is compiled in.
 *
 * Converting to JPEG client-side before upload:
 *   - Guarantees the backend always receives a format it can decode.
 *   - Reduces file size (HEIC ≈ 3–5 MB, JPEG q85 ≈ 1–2 MB for a typical class photo).
 *   - Makes content-type detection trivial and deterministic.
 *
 * We always normalise regardless of original format so the upload path is
 * uniform across iOS and Android.
 */
async function normaliseToJpeg(uri: string): Promise<string> {
  try {
    const result = await ImageManipulator.manipulateAsync(
      uri,
      [], // no geometric transforms — just re-encode
      { format: ImageManipulator.SaveFormat.JPEG, compress: 0.82 },
    );
    return result.uri;
  } catch {
    // Fallback: use original URI. The server may still be able to handle it,
    // and the punch was already recorded — the photo is best-effort.
    return uri;
  }
}

/**
 * Camera capture → normalise to JPEG → upload → attach to outbox row.
 *
 * Strategy (Android + iOS):
 *   1. Request camera permission via expo-camera (reliable on Android API 34+).
 *   2. If granted  → open camera via ImagePicker.launchCameraAsync.
 *   3. If denied   → fall back to image library (emulator / no camera device).
 *   4. Normalise asset to JPEG (strips HEIC, ensures consistent upload format).
 *   5. Upload to server.
 *   6. Any failure → return null; the punch still records without a photo.
 *
 * Photo upload is best-effort — it must never block or fail the punch flow.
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

    // Normalise to JPEG before upload — strips HEIC, unifies format.
    const jpegUri = await normaliseToJpeg(asset.uri);

    const { objectKey } = await api.uploadPhoto(eventId, jpegUri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: jpegUri };
  } catch {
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
    const { objectKey } = await api.uploadPhoto(eventId, jpegUri);
    await attachEnrichment(eventId, { photoObjectKey: objectKey });
    return { objectKey, localUri: jpegUri };
  } catch {
    return null;
  }
}
