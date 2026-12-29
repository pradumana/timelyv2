import { useEffect, useRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { drainOutbox, refreshTodayCache } from '../src/sync/engine';
import { SyncProvider } from '../src/sync/SyncContext';
import SyncBar from '../src/components/SyncBar';
import SkeletonLoader from '../src/components/SkeletonLoader';
import ErrorBoundary from '../src/components/ErrorBoundary';
import { useSession } from '../src/auth/useSession';
import { colors, fs, ms, weight } from '../src/components/theme';
import { getActiveUrl } from '../src/server/profiles';
import { setCurrentApiUrl } from '../src/api/config';
import { updateClientBaseUrl } from '../src/api/client';
import { useOtaUpdate } from '../src/hooks/useOtaUpdate';

function SplashScreen() {
  return (
    <View style={styles.splash}>
      <View style={styles.logoRing}>
        <View style={styles.logo}>
          <Text style={styles.logoTxt}>T</Text>
        </View>
      </View>
      <Text style={styles.brand}>Timely</Text>
      <SkeletonLoader rows={3} style={{ marginTop: ms(32) }} />
    </View>
  );
}

function AppShell() {
  const { ready, authenticated } = useSession();
  const insets   = useSafeAreaInsets();
  const router   = useRouter();
  const segments = useSegments();

  // Check for OTA updates on launch and every time the app foregrounds.
  useOtaUpdate();

  // Load active server profile URL before any network call is made.
  useEffect(() => {
    void getActiveUrl().then((url) => {
      setCurrentApiUrl(url);
      updateClientBaseUrl(url);
    });
  }, []);

  useEffect(() => {
    if (ready) void ensureSchedulerRegistered();
  }, [ready]);

  // A: drain any queued marks immediately after sign-in so marks made
  // before logout (and kept in SQLite) reach the server as soon as
  // the trainer logs in again.
  const prevAuthRef = useRef(false);
  useEffect(() => {
    if (authenticated && !prevAuthRef.current) {
      console.log('[Sync] user signed in — draining outbox and refreshing today cache');
      void drainOutbox('app_foreground').catch(() => undefined);
      void refreshTodayCache().catch(() => undefined);
    }
    prevAuthRef.current = authenticated;
  }, [authenticated]);

  useEffect(() => {
    if (!ready) return;

    // segments[0] is the current top-level segment: '(tabs)', 'login',
    // 'session', 'index', or undefined.
    const inAuthGroup = segments[0] === '(tabs)' || segments[0] === 'session';
    const onLogin     = segments[0] === 'login';

    if (authenticated && !inAuthGroup) {
      // Logged in but not in the app — go to tabs.
      router.replace('/(tabs)');
    } else if (!authenticated && !onLogin) {
      // Not logged in and not already on the login screen — go to login.
      router.replace('/login');
    }
    // Otherwise we're already on the right screen — do nothing.
  }, [ready, authenticated, segments]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ready) return <SplashScreen />;

  return (
    <SyncProvider>
      <View style={styles.root}>
        <StatusBar style="auto" />
        <SyncBar />
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="login" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="session/[batchId]" options={{ presentation: 'card' }} />
        </Stack>
      </View>
    </SyncProvider>
  );
}

export default function RootLayout() {
  return (
    <ErrorBoundary>
      <SafeAreaProvider>
        <AppShell />
      </SafeAreaProvider>
    </ErrorBoundary>
  );
}

const logoSize = ms(88);
const ringSize = ms(104);

const styles = StyleSheet.create({
  root:     { flex: 1, backgroundColor: colors.bg },
  splash:   { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  logoRing: {
    width: ringSize, height: ringSize, borderRadius: ringSize / 2,
    backgroundColor: colors.primarySoft,
    alignItems: 'center', justifyContent: 'center',
  },
  logo:     {
    width: logoSize, height: logoSize, borderRadius: logoSize / 2,
    backgroundColor: colors.primary,
    alignItems: 'center', justifyContent: 'center',
  },
  logoTxt:  { color: '#ffffff', fontSize: fs(42), fontWeight: weight.number },
  brand:    { fontSize: fs(28), fontWeight: weight.heading, color: colors.text, marginTop: ms(16) },
});
