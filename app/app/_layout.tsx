import { useEffect } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { session } from '../src/auth/session';
import { ensureSchedulerRegistered } from '../src/sync/scheduler';
import { useSession } from '../src/auth/useSession';

export default function RootLayout() {
  const { ready } = useSession();

  useEffect(() => {
    if (ready) void ensureSchedulerRegistered();
  }, [ready]);

  if (!ready) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#fff' }}>
        <ActivityIndicator size="large" color="#2563eb" />
      </View>
    );
  }

  return (
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{ headerShown: false }} initialRouteName={session.snapshot.accessToken ? '(tabs)' : 'login'}>
        <Stack.Screen name="index" />
        <Stack.Screen name="login" />
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="session/[batchId]" />
      </Stack>
    </>
  );
}
