import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { session } from '../src/auth/session';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { SyncProvider } from '../src/sync/SyncContext';
import SyncBar from '../src/components/SyncBar';
import SkeletonLoader from '../src/components/SkeletonLoader';
import { useSession } from '../src/auth/useSession';
import { colors, weight } from '../src/components/theme';

function SplashScreen() {
  return (
    <View style={styles.splash}>
      <View style={styles.logoRing}>
        <View style={styles.logo}>
          <Text style={styles.logoTxt}>T</Text>
        </View>
      </View>
      <Text style={styles.brand}>Timely</Text>
      <SkeletonLoader rows={3} style={{ marginTop: 32 }} />
    </View>
  );
}

export default function RootLayout() {
  const { ready } = useSession();

  useEffect(() => {
    if (ready) void ensureSchedulerRegistered();
  }, [ready]);

  if (!ready) return <SplashScreen />;

  return (
    <SyncProvider>
      <View style={styles.root}>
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

const styles = StyleSheet.create({
  root:    { flex: 1, backgroundColor: colors.bg },
  splash:  { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  logoRing:{ width: 104, height: 104, borderRadius: 52, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  logo:    { width: 88, height: 88, borderRadius: 44, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
  logoTxt: { color: '#ffffff', fontSize: 42, fontWeight: weight.number },
  brand:   { fontSize: 28, fontWeight: weight.heading, color: colors.text, marginTop: 16 },
});
