import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useRouter } from 'expo-router';
import { session } from '../../src/auth/session';
import { api } from '../../src/api/client';
import { pendingCount } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { unregisterScheduler } from '../../src/sync/scheduler';
import { useSession } from '../../src/auth/useSession';

export default function ProfileScreen() {
  const router  = useRouter();
  const { state } = useSession();

  const [pending,  setPending]  = useState(0);
  const [syncing,  setSyncing]  = useState(false);
  const [notice,   setNotice]   = useState<{ text: string; ok: boolean } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { void pendingCount().then(setPending); }, []);

  function flash(text: string, ok = true) {
    setNotice({ text, ok });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      const p = await pendingCount();
      setPending(p);
      flash(
        r.uploaded > 0
          ? `✓ Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry automatically`
            : '✓ Already up to date',
        r.failed === 0,
      );
    } catch {
      flash('Sync error — will retry automatically', false);
    } finally {
      setSyncing(false);
    }
  }

  async function signOut() {
    if (pending > 0) {
      Alert.alert(
        'Unsynced attendance',
        `${pending} record${pending !== 1 ? 's are' : ' is'} still pending. Sync before logging out?`,
        [
          { text: 'Sync & Log out', onPress: async () => { await syncNow(); await finish(); } },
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
    if (refresh) { try { await api.logout(refresh); } catch { /* offline ok */ } }
    await session.clear();
    await unregisterScheduler();
    router.replace('/login');
  }

  const user = state.user;

  return (
    <View style={styles.root}>

      {/* Avatar + name */}
      <View style={styles.avatarBlock}>
        <View style={styles.avatar}>
          <Text style={styles.avatarTxt}>
            {(user?.fullName ?? user?.employeeCode ?? '?')[0].toUpperCase()}
          </Text>
        </View>
        <Text style={styles.name}>{user?.fullName ?? user?.employeeCode ?? 'Signed in'}</Text>
        <Text style={styles.meta}>
          {user?.role ?? ''}{user?.employeeCode ? ` · ${user.employeeCode}` : ''}
        </Text>
      </View>

      {/* Sync status card */}
      <View style={styles.card}>
        <View style={styles.cardRow}>
          <Text style={styles.cardLabel}>Pending records</Text>
          <Text style={[styles.cardValue, pending > 0 && styles.pendingWarn]}>
            {pending > 0 ? `${pending} unsynced` : '✓ All synced'}
          </Text>
        </View>

        <TouchableOpacity
          style={[styles.syncBtn, syncing && styles.syncBtnBusy]}
          onPress={() => void syncNow()}
          disabled={syncing}
        >
          {syncing
            ? <><ActivityIndicator size="small" color="#fff" style={{ marginRight: 8 }} /><Text style={styles.syncBtnTxt}>Syncing…</Text></>
            : <Text style={styles.syncBtnTxt}>↑  Sync now</Text>
          }
        </TouchableOpacity>
      </View>

      {/* Assigned batches */}
      {user?.assignedBatchIds && user.assignedBatchIds.length > 0 && (
        <View style={styles.card}>
          <Text style={styles.cardLabel}>Assigned batches</Text>
          <Text style={styles.cardValue}>{user.assignedBatchIds.length} batch{user.assignedBatchIds.length !== 1 ? 'es' : ''}</Text>
        </View>
      )}

      {/* Notice toast inline */}
      {notice && (
        <View style={[styles.noticeBanner, { backgroundColor: notice.ok ? '#dcfce7' : '#fef3c7' }]}>
          <Text style={[styles.noticeTxt, { color: notice.ok ? '#166534' : '#92400e' }]}>
            {notice.text}
          </Text>
        </View>
      )}

      <View style={{ flex: 1 }} />

      {/* Log out */}
      <TouchableOpacity style={styles.logoutBtn} onPress={() => void signOut()}>
        <Text style={styles.logoutTxt}>Log out</Text>
      </TouchableOpacity>

    </View>
  );
}

const styles = StyleSheet.create({
  root:        { flex: 1, backgroundColor: '#f3f4f6', padding: 20 },
  avatarBlock: { alignItems: 'center', paddingVertical: 24 },
  avatar:      { width: 72, height: 72, borderRadius: 36, backgroundColor: '#2563eb', alignItems: 'center', justifyContent: 'center', marginBottom: 12 },
  avatarTxt:   { color: '#fff', fontSize: 30, fontWeight: '800' },
  name:        { fontSize: 20, fontWeight: '700', color: '#111', textAlign: 'center' },
  meta:        { fontSize: 13, color: '#6b7280', marginTop: 4, textTransform: 'capitalize' },
  card:        { backgroundColor: '#fff', borderRadius: 12, padding: 16, marginBottom: 12, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.06, shadowRadius: 3, elevation: 1 },
  cardRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  cardLabel:   { fontSize: 13, color: '#6b7280', fontWeight: '600' },
  cardValue:   { fontSize: 13, fontWeight: '700', color: '#111' },
  pendingWarn: { color: '#b45309' },
  syncBtn:     { backgroundColor: '#2563eb', borderRadius: 10, paddingVertical: 12, alignItems: 'center', flexDirection: 'row', justifyContent: 'center' },
  syncBtnBusy: { backgroundColor: '#93c5fd' },
  syncBtnTxt:  { color: '#fff', fontWeight: '700', fontSize: 15 },
  noticeBanner:{ borderRadius: 10, padding: 12, marginBottom: 8 },
  noticeTxt:   { textAlign: 'center', fontWeight: '600', fontSize: 13 },
  logoutBtn:   { backgroundColor: '#dc2626', borderRadius: 12, paddingVertical: 15, alignItems: 'center', marginBottom: 8 },
  logoutTxt:   { color: '#fff', fontWeight: '700', fontSize: 16 },
});
