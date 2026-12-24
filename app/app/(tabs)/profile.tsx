/**
 * Profile — avatar, sync status, stats cards, logout.
 * Visual layer only; session/outbox logic is unchanged.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Animated, StyleSheet, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import { session } from '../../src/auth/session';
import { api } from '../../src/api/client';
import { pendingCount } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { unregisterScheduler } from '../../src/sync/scheduler';
import { useSession } from '../../src/auth/useSession';
import { colors, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import Toast from '../../src/components/Toast';

function FadeInView({ children }: { children: React.ReactNode }) {
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [opacity]);
  return <Animated.View style={[styles.root, { opacity }]}>{children}</Animated.View>;
}

export default function ProfileScreen() {
  const router  = useRouter();
  const { state } = useSession();

  const [pending,  setPending]  = useState(0);
  const [syncing,  setSyncing]  = useState(false);
  const [notice,   setNotice]   = useState<{ text: string; ok: boolean } | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { void pendingCount().then(setPending); }, []);

  const user = state.user;

  const initials = useMemo(() => {
    const src = user?.fullName ?? user?.employeeCode ?? '?';
    const parts = src.trim().split(/\s+/).filter(Boolean);
    const first  = parts[0]?.[0] ?? '?';
    const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
    return `${first}${second}`.toUpperCase();
  }, [user]);

  const batchCount = user?.assignedBatchIds?.length ?? null;
  const roleLabel   = user?.role ? user.role.charAt(0).toUpperCase() + user.role.slice(1) : null;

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
          ? `Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry automatically`
            : 'Already up to date',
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

  return (
    <FadeInView>

      {/* Avatar + name */}
      <View style={styles.avatarBlock}>
        <View style={styles.avatarRing}>
          <View style={styles.avatar}>
            <Text style={styles.avatarTxt}>{initials}</Text>
          </View>
        </View>
        <Text style={styles.name}>{user?.fullName ?? user?.employeeCode ?? 'Signed in'}</Text>
        {roleLabel && (
          <View style={styles.rolePill}>
            <Text style={styles.roleTxt}>{roleLabel}</Text>
          </View>
        )}
        {user?.employeeCode && <Text style={styles.meta}>Employee · {user.employeeCode}</Text>}
      </View>

      {/* Stats cards */}
      <View style={styles.statGrid}>
        <View style={styles.statCard}>
          <Text style={[styles.statNum, pending > 0 ? { color: '#b45309' } : { color: colors.success }]}>
            {pending}
          </Text>
          <Text style={styles.statLbl}>Pending{'\n'}records</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={[styles.statNum, { color: colors.primary }]}>
            {pending > 0 ? '!' : '✓'}
          </Text>
          <Text style={styles.statLbl}>Sync{'\n'}status</Text>
        </View>
        <View style={styles.statCard}>
          <Text style={[styles.statNum, { color: colors.text }]}>
            {batchCount ?? '—'}
          </Text>
          <Text style={styles.statLbl}>Assigned{'\n'}batches</Text>
        </View>
      </View>

      {/* Sync card */}
      <View style={styles.card}>
        <View style={styles.cardRow}>
          <Text style={styles.cardLabel}>Pending records</Text>
          <Text style={[styles.cardValue, pending > 0 && styles.pendingWarn]}>
            {pending > 0 ? `${pending} unsynced` : '✓ All synced'}
          </Text>
        </View>

        <AnimatedPressable
          style={[styles.syncBtn, syncing && styles.syncBtnBusy]}
          onPress={() => void syncNow()}
          disabled={syncing}
          scaleTo={0.97}
        >
          {syncing
            ? <>
              <ActivityIndicator size="small" color="#ffffff" style={{ marginRight: 8 }} />
              <Text style={styles.syncBtnTxt}>Syncing…</Text>
            </>
            : <Text style={styles.syncBtnTxt}>↑  Sync now</Text>
          }
        </AnimatedPressable>
      </View>

      <Toast message={notice?.text ?? null} type={notice && !notice.ok ? 'warn' : 'ok'} />

      <View style={{ flex: 1 }} />

      {/* Log out */}
      <AnimatedPressable style={styles.logoutBtn} onPress={() => void signOut()} scaleTo={0.97}>
        <Text style={styles.logoutTxt}>Log out</Text>
      </AnimatedPressable>

    </FadeInView>
  );
}

const styles = StyleSheet.create({
  root:        { flex: 1, backgroundColor: colors.bg, padding: spacing.h },

  avatarBlock: { alignItems: 'center', paddingVertical: 24 },
  avatarRing:  { width: 84, height: 84, borderRadius: 42, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  avatar:      { width: 72, height: 72, borderRadius: 36, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
  avatarTxt:   { color: '#ffffff', fontSize: 28, fontWeight: weight.number },
  name:        { fontSize: 20, fontWeight: weight.heading, color: colors.text, textAlign: 'center', marginTop: spacing.v },
  rolePill:    { borderRadius: radius.pill, backgroundColor: colors.primarySoft, paddingHorizontal: 12, paddingVertical: 3, marginTop: 6 },
  roleTxt:     { color: colors.primary, fontWeight: weight.label, fontSize: 12 },
  meta:        { fontSize: 13, color: colors.textMuted, marginTop: 6 },

  statGrid:  { flexDirection: 'row', gap: spacing.v - 2, marginBottom: spacing.v },
  statCard:  { flex: 1, backgroundColor: colors.card, borderRadius: radius.card, paddingVertical: spacing.v, alignItems: 'center', ...shadow.card },
  statNum:   { fontSize: 22, fontWeight: weight.number },
  statLbl:   { fontSize: 11, color: colors.textMuted, marginTop: 4, textAlign: 'center', fontWeight: weight.label },

  card:        { backgroundColor: colors.card, borderRadius: radius.card, padding: spacing.v + 2, marginBottom: spacing.v, ...shadow.card },
  cardRow:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: spacing.v },
  cardLabel:   { fontSize: 13, color: colors.textMuted, fontWeight: weight.label },
  cardValue:   { fontSize: 13, fontWeight: weight.heading, color: colors.text },
  pendingWarn: { color: '#b45309' },
  syncBtn:     { backgroundColor: colors.primary, borderRadius: radius.button, paddingVertical: spacing.v + 1, alignItems: 'center', flexDirection: 'row', justifyContent: 'center' },
  syncBtnBusy: { backgroundColor: '#93c5fd' },
  syncBtnTxt:  { color: '#ffffff', fontWeight: weight.heading, fontSize: 15 },

  logoutBtn:   { backgroundColor: colors.danger, borderRadius: radius.card, paddingVertical: 15, alignItems: 'center', marginBottom: 8, ...shadow.card },
  logoutTxt:   { color: '#ffffff', fontWeight: weight.heading, fontSize: 16 },
});
