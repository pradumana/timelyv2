import { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { session } from '../src/auth/session';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { useSession } from '../src/auth/useSession';
import { colors, spacing, weight } from '../src/components/theme';
import SkeletonLoader from '../src/components/SkeletonLoader';

function FadeInView({ children }: { children: React.ReactNode }) {
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [opacity]);
  return <Animated.View style={[{ flex: 1 }, { opacity }]}>{children}</Animated.View>;
}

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
      <FadeInView>
        <Stack screenOptions={{ headerShown: false }} initialRouteName={session.snapshot.accessToken ? '(tabs)' : 'login'}>
          <Stack.Screen name="index" />
          <Stack.Screen name="login" />
          <Stack.Screen name="(tabs)" />
          <Stack.Screen name="session/[batchId]" />
        </Stack>
      </FadeInView>
    </>
  );
}

const styles = StyleSheet.create({
  splash: { flex: 1, justifyContent: 'center', backgroundColor: colors.bg },
  logo:   { width: 84, height: 84, borderRadius: 42, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center', alignSelf: 'center' },
  logoTxt:{ color: '#ffffff', fontSize: 38, fontWeight: weight.number },
  brand:  { textAlign: 'center', marginTop: spacing.v, fontSize: 22, fontWeight: weight.heading, color: colors.text },
});
