import { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import Animated, { FadeIn } from 'react-native-reanimated';
import { session } from '../src/auth/session';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { useSession } from '../src/auth/useSession';
import { colors, spacing, weight } from '../src/components/theme';
import SkeletonLoader from '../src/components/SkeletonLoader';

export default function RootLayout() {
  const { ready } = useSession();

  useEffect(() => {
    if (ready) void ensureSchedulerRegistered();
  }, [ready]);

  if (!ready) {
    // Branded splash with shimmer skeletons — no bare spinners anywhere.
    return (
      <View style={styles.splash}>
        <View style={styles.logo}>
          <Text style={styles.logoTxt}>T</Text>
        </View>
        <Text style={styles.brand}>Timely</Text>
        <SkeletonLoader rows={3} style={{ marginTop: 32 }} />
      </View>
    );
  }

  return (
    <>
      <StatusBar style="auto" />
      <Animated.View entering={FadeIn.duration(180)} style={{ flex: 1 }}>
        <Stack screenOptions={{ headerShown: false }} initialRouteName={session.snapshot.accessToken ? '(tabs)' : 'login'}>
          <Stack.Screen name="index" />
          <Stack.Screen name="login" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="session/[batchId]" />
        </Stack>
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, justifyContent: 'center', backgroundColor: colors.bg },
  logo:   { width: 84, height: 84, borderRadius: 42, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
  logoTxt:{ color: '#ffffff', fontSize: 38, fontWeight: weight.number },
  brand:  { textAlign: 'center', marginTop: spacing.v, fontSize: 22, fontWeight: weight.heading, color: colors.text },
});
