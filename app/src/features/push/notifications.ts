import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import { Platform } from 'react-native';
import { api } from '../../api/client';
import { session } from '../../auth/session';
import { drainOutbox } from '../../sync/engine';

// ── Notification handler: show banners for foreground notifications. ──────────
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: false,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

export async function registerForPushNotificationsAsync(): Promise<string | null> {
  if (!Device.isDevice) return null; // simulators do not support push

  const { status: existing } = await Notifications.getPermissionsAsync();
  let finalStatus = existing;
  if (existing !== 'granted') {
    const { status } = await Notifications.requestPermissionsAsync();
    finalStatus = status;
  }
  if (finalStatus !== 'granted') return null;

  // Android: create a notification channel.
  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('attendance-sync', {
      name: 'Attendance Sync',
      importance: Notifications.AndroidImportance.DEFAULT,
      vibrationPattern: [0, 250, 250, 250],
    });
  }

  try {
    const tokenData = await Notifications.getExpoPushTokenAsync();
    const expoPushToken = tokenData.data;

    // Register with the backend so the PushWorker can nudge this device.
    if (session.snapshot.accessToken) {
      await api.registerDeviceToken(expoPushToken, Platform.OS === 'ios' ? 'ios' : 'android');
    }

    return expoPushToken;
  } catch {
    return null;
  }
}

/**
 * Wire up notification response handler (tapped notification opens the app
 * and triggers a sync drain).
 */
export function setupNotificationListeners(): () => void {
  const sub = Notifications.addNotificationResponseReceivedListener(() => {
    // Any tapped notification triggers an outbox drain — covers the
    // server-sent sync nudge scenario.
    void drainOutbox('app_foreground');
  });
  return () => sub.remove();
}
