import Constants from 'expo-constants';

// Single resolution order for the API base URL: app config extra → env → localhost.
// Both the HTTP client and the token refresher must hit the same origin.
export const API_BASE_URL =
  (Constants.expoConfig?.extra as { apiUrl?: string } | undefined)?.apiUrl
  ?? process.env.EXPO_PUBLIC_API_BASE_URL
  ?? 'http://localhost:5000';
