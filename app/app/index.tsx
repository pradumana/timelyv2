import { useEffect } from 'react';
import { useRouter } from 'expo-router';
import { ActivityIndicator, View } from 'react-native';
import { useSession } from '../src/auth/useSession';

export default function EntryGate() {
  const { ready, authenticated } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (!ready) return;
    router.replace(authenticated ? '/(tabs)' : '/login');
  }, [ready, authenticated, router]);

  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <ActivityIndicator size="large" />
    </View>
  );
}
