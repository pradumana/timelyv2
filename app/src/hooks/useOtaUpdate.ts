/**
 * useOtaUpdate — checks for an EAS OTA update when the app comes to the
 * foreground and prompts the user to reload if one is available.
 *
 * Uses the expo-updates JS API directly so it works in both Expo Go
 * (where Updates.isEnabled is false and the hook is a no-op) and in
 * production builds served via EAS Update.
 */

import { useEffect, useRef } from 'react';
import { Alert, AppState, type AppStateStatus } from 'react-native';
import * as Updates from 'expo-updates';

export function useOtaUpdate() {
  // Guard against running the check more than once per foreground event.
  const checking = useRef(false);

  async function checkAndPrompt() {
    // expo-updates is disabled in Expo Go and development builds.
    if (!Updates.isEnabled) return;
    if (checking.current) return;
    checking.current = true;

    try {
      const result = await Updates.checkForUpdateAsync();
      if (!result.isAvailable) return;

      await Updates.fetchUpdateAsync();

      Alert.alert(
        'Update available',
        'A new version of Timely has been downloaded. Restart now to apply it.',
        [
          { text: 'Later', style: 'cancel' },
          {
            text: 'Restart',
            style: 'default',
            onPress: () => void Updates.reloadAsync(),
          },
        ],
        { cancelable: true },
      );
    } catch {
      // Silently ignore network errors — the check will retry on the next
      // foreground event.
    } finally {
      checking.current = false;
    }
  }

  useEffect(() => {
    // Check immediately on mount (i.e. fresh app launch).
    void checkAndPrompt();

    // Also check every time the app returns to the foreground.
    const sub = AppState.addEventListener('change', (state: AppStateStatus) => {
      if (state === 'active') void checkAndPrompt();
    });

    return () => sub.remove();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
}
