import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View, ActivityIndicator } from 'react-native';
import { Stack, useRouter, useSegments } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Sentry from '@sentry/react-native';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { drainOutbox, refreshTodayCache } from '../src/sync/engine';
import { fullSync } from '../src/sync/reference';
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
import { initSentry, setSentryUser, clearSentryUser } from '../src/lib/sentry';

// Initialise Sentry once at module load time.
// When EXPO_PUBLIC_SENTRY_DSN is unset (local dev without a DSN), initSentry is a no-op.
initSentry();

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

function SyncingScreen({ onSkip }: { onSkip: () => void }) {
  return (
    <View style={styles.splash}>
      <ActivityIndicator size="large" color={colors.primary} />
      <Text style={[styles.brand, { fontSize: fs(16), marginTop: ms(16) }]}>
        Loading your data…
      </Text>
      <Text style={{ color: colors.textMuted, fontSize: fs(13), marginTop: ms(8), textAlign: 'center', paddingHorizontal: ms(32) }}>
        Connecting to server for the first time
      </Text>
      <Text
        style={{ color: colors.primary, fontSize: fs(13), marginTop: ms(24), fontWeight: weight.heading }}
        onPress={onSkip}
      >
        Skip — use cached data
      </Text>
    </View>
  );
}

function AppShell() {
  const { ready, authenticated, state } = useSession();
  const insets   = useSafeAreaInsets();
  const router   = useRouter();
  const segments = useSegments();
  // syncing is true only during the very first pull after a fresh login
  // when SQLite has NO data yet. If SQLite already has cached data, we
  // show that immediately and sync in the background — no blocking loader.
  const [syncing, setSyncing] = useState(false);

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

  const prevAuthRef = useRef(false);
  useEffect(() => {
    if (authenticated && !prevAuthRef.current) {
      // Set Sentry user context immediately on login.
      // We read the user from useSession which decodes the JWT claims — no PII.
      import('../src/auth/session').then(({ session: s }) => {
        const u = s.snapshot.user;
        if (u) setSentryUser(u.userId, u.role);
      }).catch(() => undefined);

      void (async () => {
        try {
          // Check whether SQLite already has data for this user.
          const { loadCached } = await import('../src/sync/reference');
          const cached = await loadCached();
          const hasLocalData = cached.batches.length > 0 && cached.members.length > 0;

          if (!hasLocalData) {
            // Fresh install or first login on this device — show loader,
            // block navigation until data arrives.
            setSyncing(true);
          }

          // Auto-skip after 30s so a cold Render server never blocks indefinitely.
          const skipTimer = setTimeout(() => setSyncing(false), 30_000);

          try {
            // Push pending records first, then pull everything in parallel.
            await drainOutbox('app_foreground').catch(() => undefined);
            await fullSync().catch(() => undefined);
          } finally {
            clearTimeout(skipTimer);
          }
        } finally {
          setSyncing(false);
        }
      })();
    }
    prevAuthRef.current = authenticated;
    // Clear Sentry user on logout.
    if (!authenticated && prevAuthRef.current) clearSentryUser();
  }, [authenticated]);

  useEffect(() => {
    if (!ready) return;

    // segments[0] is the current top-level segment: '(tabs)', 'login',
    // 'session', 'change-password', 'index', or undefined.
    const inAuthGroup = segments[0] === '(tabs)' || segments[0] === 'session';
    const onLogin     = segments[0] === 'login';
    const onChangePwd = segments[0] === 'change-password';
    const needsPasswordChange = authenticated
      && state.user?.mustChangePassword === true;

    if (authenticated && needsPasswordChange && !onChangePwd) {
      // Temporary password still active — the tabs stay blocked until it is
      // replaced (the API also rejects attendance writes for such sessions).
      router.replace('/change-password');
    } else if (authenticated && !inAuthGroup && !onChangePwd) {
      // Logged in but not in the app — go to tabs.
      router.replace('/(tabs)');
    } else if (!authenticated && !onLogin) {
      // Not logged in and not already on the login screen — go to login.
      router.replace('/login');
    }
    // Otherwise we're already on the right screen — do nothing.
  }, [ready, authenticated, segments, state.user?.mustChangePassword]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ready) return <SplashScreen />;
  if (syncing) return <SyncingScreen onSkip={() => setSyncing(false)} />;

  return (
    <SyncProvider>
      <View style={styles.root}>
        <StatusBar style="auto" />
        <SyncBar />
        <Stack screenOptions={{ headerShown: false }}>
          <Stack.Screen name="index" />
          <Stack.Screen name="login" />
          <Stack.Screen name="change-password" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="session/[batchId]" options={{ presentation: 'card' }} />
        </Stack>
      </View>
    </SyncProvider>
  );
}

export default function RootLayout() {
  return (
    <Sentry.ErrorBoundary
      fallback={({ error, resetError }) => (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <Text style={{ fontSize: 16, fontWeight: '600', marginBottom: 8 }}>Something went wrong</Text>
          <Text style={{ color: '#6b7280', marginBottom: 16 }}>{String((error as Error | null)?.message ?? '')}</Text>
          <Text onPress={resetError} style={{ color: '#2563eb', fontWeight: '600' }}>Try again</Text>
        </View>
      )}
    >
      <ErrorBoundary>
        <SafeAreaProvider>
          <AppShell />
        </SafeAreaProvider>
      </ErrorBoundary>
    </Sentry.ErrorBoundary>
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
