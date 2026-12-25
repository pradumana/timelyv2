import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { session } from '../src/auth/session';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { SyncProvider } from '../src/sync/SyncContext';
import SyncBar from '../src/components/SyncBar';
import SkeletonLoader from '../src/components/SkeletonLoader';
import ErrorBoundary from '../src/components/ErrorBoundary';
import { useSession } from '../src/auth/useSession';
import { colors, fs, ms, weight } from '../src/components/theme';
import { getActiveUrl } from '../src/server/profiles';
import { setCurrentApiUrl } from '../src/api/config';
import { updateClientBaseUrl } from '../src/api/client';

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
  const { ready } = useSession();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (ready) void ensureSchedulerRegistered();
  }, [ready]);

  // Load active server profile URL and apply it to both the HTTP client
  // and the token-refresh fetch before any network call is made.
  useEffect(() => {
    void getActiveUrl().then((url) => {
      setCurrentApiUrl(url);
      updateClientBaseUrl(url);
    });
  }, []);

  if (!ready) return <SplashScreen />;

  return (
    <SyncProvider>
      {/* paddingTop gives the status-bar / notch clear space */}
      <View style={[styles.root, { paddingTop: insets.top }]}>
        <StatusBar style="auto" />
        <SyncBar />
        <Stack
          screenOptions={{ headerShown: false }}
          initialRouteName={session.snapshot.accessToken ? '(tabs)' : 'login'}
        >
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
