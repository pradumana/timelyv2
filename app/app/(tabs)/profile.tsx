import { useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useRouter } from 'expo-router';
import { session } from '../../src/auth/session';
import { api } from '../../src/api/client';
import { pendingCount } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { unregisterScheduler } from '../../src/sync/scheduler';
import { useSession } from '../../src/auth/useSession';

export default function ProfileScreen() {
  const router = useRouter();
  const { state } = useSession();
  const [pending, setPending] = useState(0);

  useEffect(() => { void pendingCount().then(setPending); }, []);

  async function signOut() {
    if (pending > 0) {
      Alert.alert(
        'Unsynced attendance',
        `${pending} records are still pending. Sync now before logging out?`,
        [
          { text: 'Sync and log out', style: 'default', onPress: async () => {
            await drainOutbox();
            await finish();
          } },
          { text: 'Log out anyway', style: 'destructive', onPress: () => void finish() },
          { text: 'Cancel', style: 'cancel' },
        ],
      );
      return;
    }
    await finish();
  }

  async function finish() {
    const refresh = state.refreshToken;
    if (refresh) { try { await api.logout(refresh); } catch { /* offline logout allowed */ } }
    await session.clear();
    await unregisterScheduler();
    router.replace('/login');
  }

  return (
    <View style={styles.root}>
      <Text style={styles.name}>{state.user?.fullName ?? state.user?.employeeCode ?? 'Signed in'}</Text>
      <Text style={styles.meta}>{state.user?.role ?? ''} · {state.user?.employeeCode ?? ''}</Text>
      <Text style={styles.pending}>{pending > 0 ? `${pending} records pending sync` : 'All records synced'}</Text>
      <TouchableOpacity style={styles.sync} onPress={() => void drainOutbox().then(() => pendingCount().then(setPending))}>
        <Text style={styles.syncText}>Sync now</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.logout} onPress={() => void signOut()}>
        <Text style={styles.logoutText}>Log out</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff', padding: 24, gap: 10 },
  name: { fontSize: 22, fontWeight: '700' },
  meta: { color: '#777' },
  pending: { color: '#b45309', fontWeight: '600', marginTop: 16 },
  sync: { borderWidth: 1, borderColor: '#2563eb', borderRadius: 10, padding: 14, alignItems: 'center' },
  syncText: { color: '#2563eb', fontWeight: '600' },
  logout: { backgroundColor: '#dc2626', borderRadius: 10, padding: 14, alignItems: 'center', marginTop: 24 },
  logoutText: { color: '#fff', fontWeight: '700' },
});
