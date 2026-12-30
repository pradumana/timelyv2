import type { ExpoConfig } from 'expo/config';

const config: ExpoConfig = {
  name: 'Timely',
  slug: 'timely-v2',
  version: '2.0.0',
  scheme: 'timelyv2',
  orientation: 'portrait',
  icon: './assets/icon.png',
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  platforms: ['ios', 'android'],
  ios: {
    bundleIdentifier: 'org.anudip.timely.v2',
    supportsTablet: true,
    infoPlist: {
      NSCameraUsageDescription: 'Timely uses the camera to capture attendance photos.',
      NSLocationWhenInUseUsageDescription: 'Timely attaches your location to attendance punches for verification.',
      NSPhotoLibraryAddUsageDescription: 'Timely saves attendance photos to your photo library.',
    },
  },
  android: {
    package: 'org.anudip.timely.v2',
    adaptiveIcon: { foregroundImage: './assets/adaptive-icon.png', backgroundColor: '#ffffff' },
    edgeToEdgeEnabled: true,
    permissions: [
      // Least-privilege set; replaces the legacy manifest's broad permission list.
      'android.permission.CAMERA',
      'android.permission.ACCESS_FINE_LOCATION',
      'android.permission.ACCESS_COARSE_LOCATION',
      'android.permission.INTERNET',
      'android.permission.ACCESS_NETWORK_STATE',
      'android.permission.POST_NOTIFICATIONS',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_LOCATION',
      'android.permission.RECEIVE_BOOT_COMPLETED',
    ],
  },
  plugins: [
    // Sentry plugin: wires source-map upload into the EAS build and adds the
    // native crash handler. SENTRY_AUTH_TOKEN and SENTRY_ORG / SENTRY_PROJECT
    // must be set in the EAS secret environment (never in this file).
    // When EXPO_PUBLIC_SENTRY_DSN is empty the SDK is a no-op at runtime.
    ['@sentry/react-native/expo', {
      organization:  process.env.SENTRY_ORG     ?? 'CHANGE_ME',
      project:       process.env.SENTRY_PROJECT  ?? 'timely-app',
      // authToken is only used at build time (source-map upload); never bundled.
      authToken:     process.env.SENTRY_AUTH_TOKEN ?? '',
    }],
    'expo-router',
    'expo-sqlite',
    ['expo-camera', { cameraPermission: 'Allow Timely to use the camera for attendance photos.', recordAudioAndroid: false }],
    ['expo-location', { locationWhenInUsePermission: 'Timely attaches your location to attendance punches.' }],
    ['expo-notifications', { defaultChannel: 'attendance-sync' }],
  ],
  extra: {
    apiUrl: process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://localhost:5000',
    eas: {
      projectId: 'b431d0d0-5b0c-4413-978a-ccccd1ef61ee',
    },
  },
  updates: {
    url: 'https://u.expo.dev/b431d0d0-5b0c-4413-978a-ccccd1ef61ee',
  },
  runtimeVersion: {
    policy: 'appVersion',
  },
  owner: 'praduman94',
};

export default config;
