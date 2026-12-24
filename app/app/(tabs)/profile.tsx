import { useMemo, useState } from 'react';
import {
  Alert, SafeAreaView, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { session } from '../../src/auth/session';
import { api } from '../../src/api/client';
import { unregisterScheduler } from '../../src/sync/scheduler';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { useSession } from '../../src/auth/useSession';
import { colors, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedPressable from '../../src/components/AnimatedPressable';

// ─── Stat card ────────────────────────────────────────────────────────────────
function StatCard({
  value, label, color, iconName,
}: { value: string; label: string; color: string; iconName?: string }) {
  return (
    <View style={styles.statCard}>
      {iconName
        ? <Ionicons name={iconName as never} size={24} color={color} />
        : <Text style={[styles.statNum, { color }]}>{value}</Text>}
      <Text style={styles.statLbl}>{label}</Text>
    </View>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function ProfileScreen() {
  const router    = useRouter();
  const { state } = useSession();
  // Sync state is global — identical to what the bar at the top of every
  // screen shows. No per-page sync button or message here anymore.
  const { pending, syncState, online, triggerSync } = useSyncStatus();
  const [busy, setBusy] = useState(false);

  const user = state.user;
  const initials = useMemo(() => {
    const src    = user?.fullName ?? user?.employeeCode ?? '';
    if (!src) return '?';
    const parts  = src.trim().split(/\s+/).filter(Boolean);
    const first  = parts[0]?.[0] ?? '?';
    const second = parts.length > 1 ? (parts[parts.length - 1]?.[0] ?? '') : '';
    return `${first}${second}`.toUpperCase();
  }, [user]);
  const batchCount = user?.assignedBatchIds?.length ?? null;
  const roleLabel  = user?.role
    ? user.role.charAt(0).toUpperCase() + user.role.slice(1)
    : null;

  async function signOut() {
    if (pending > 0) {
      Alert.alert(
        'Unsynced attendance',
        `${pending} record${pending !== 1 ? 's are' : ' is'} still pending. Sync before logging out?`,
        [
          { text: 'Sync & log out', onPress: () => { void finish(true); } },
          { text: 'Log out anyway', style: 'destructive', onPress: () => void finish(false) },
          { text: 'Cancel', style: 'cancel' },
        ],
      );
      return;
    }
    await finish(false);
  }
  async function finish(syncFirst: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (syncFirst) await triggerSync();
      const refresh = state.refreshToken;
      if (refresh) { try { await api.logout(refresh); } catch { /* offline ok */ } }
      await session.clear();
      await unregisterScheduler();
      router.replace('/login');
    } finally {
      setBusy(false);
    }
  }

  // Sync status card visuals — mirror the global SyncBar state.
  const syncIcon: string =
    syncState === 'syncing' ? 'sync' :
    !online                 ? 'cloud-offline-outline' :
    syncState === 'auth_error' ? 'lock-closed-outline' :
    syncState === 'failed'  ? 'alert-circle-outline' :
    pending > 0             ? 'cloud-upload-outline' :
                              'cloud-done-outline';
  const syncColor =
    syncState === 'syncing' ? colors.primary :
    !online || pending > 0 || syncState === 'failed' || syncState === 'auth_error'
      ? '#b45309' : colors.success;
  const statusText: string =
    syncState === 'syncing' ? 'Syncing…' :
    !online                 ? 'Offline — saved locally' :
    syncState === 'auth_error' ? 'Sign-in issue — will retry' :
    syncState === 'failed'  ? 'Retrying failed events' :
    pending > 0             ? `${pending} record${pending !== 1 ? 's' : ''} waiting to sync` :
                              'All synced';
  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {/* Avatar + name */}
        <View style={styles.avatarBlock}>
          <View style={styles.avatarRing}>
            <View style={styles.avatar}>
              <Text style={styles.avatarTxt}>{initials}</Text>
            </View>
          </View>
          <Text style={styles.name}>
            {user?.fullName ?? user?.employeeCode ?? 'Signed in'}
          </Text>
          {roleLabel && (
            <View style={styles.rolePill}>
              <Text style={styles.roleTxt}>{roleLabel}</Text>
            </View>
          )}
          {user?.employeeCode && (
            <Text style={styles.meta}>{user.employeeCode}</Text>
          )}
        </View>
        {/* Stats row */}
        <View style={styles.statRow}>
          <StatCard
            value={String(pending)}
            label="Pending"
            color={pending > 0 ? '#b45309' : colors.success}
          />
          <StatCard
            value=""
            label="Sync"
            color={syncColor}
            iconName={syncIcon}
          />
          <StatCard
            value={batchCount !== null ? String(batchCount) : '—'}
            label="Batches"
            color={colors.text}
          />
        </View>
        {/* Sync status card — read-only; syncing happens from the global bar */}
        <View style={styles.card}>
          <View style={styles.cardRow}>
            <Text style={styles.cardLabel}>Sync status</Text>
            <View style={[
              styles.pendingPill,
              { backgroundColor: pending > 0 || !online ? colors.warningSoft : colors.successSoft },
            ]}>
              <Ionicons
                name={(pending > 0 || !online ? 'cloud-upload-outline' : 'checkmark-circle-outline') as never}
                size={13}
                color={pending > 0 || !online ? '#92400e' : '#065f46'}
              />
              <Text style={[
                styles.pendingPillTxt,
                { color: pending > 0 || !online ? '#92400e' : '#065f46' },
              ]}>
                {statusText}
              </Text>
            </View>
          </View>
          <Text style={styles.hint}>
            Records sync automatically whenever the app is open and online. Tap the status bar at the top of any screen to sync immediately.
          </Text>
        </View>
      </ScrollView>
      {/* Fixed footer */}
      <View style={styles.footer}>
        <AnimatedPressable
          style={styles.logoutBtn}
          onPress={() => void signOut()}
          scaleTo={0.97}
        >
          <Ionicons name="log-out-outline" size={18} color="#ffffff" />
          <Text style={styles.logoutTxt}>Log out</Text>
        </AnimatedPressable>
      </View>
    </SafeAreaView>
  );
}
const styles = StyleSheet.create({
  safe:   { flex: 1, backgroundColor: colors.bg },
  scroll:        { flex: 1 },
  scrollContent: { padding: spacing.h, paddingBottom: 8 },
  // Avatar
  avatarBlock: { alignItems: 'center', paddingVertical: 24 },
  avatarRing:  {
    width: 88, height: 88, borderRadius: 44,
    backgroundColor: colors.primarySoft,
    alignItems: 'center', justifyContent: 'center',
  },
  avatar:    {
    width: 74, height: 74, borderRadius: 37,
    backgroundColor: colors.primary,
    alignItems: 'center', justifyContent: 'center',
    ...shadow.card,
  },
  avatarTxt: { color: '#ffffff', fontSize: 28, fontWeight: weight.number },
  name:      { fontSize: 20, fontWeight: weight.heading, color: colors.text, textAlign: 'center', marginTop: 10 },
  rolePill:  { borderRadius: radius.pill, backgroundColor: colors.primarySoft, paddingHorizontal: 14, paddingVertical: 4, marginTop: 6 },
  roleTxt:   { color: colors.primary, fontWeight: weight.label, fontSize: 12 },
  meta:      { fontSize: 12, color: colors.textMuted, marginTop: 4 },
  // Stats
  statRow:  { flexDirection: 'row', gap: 10, marginBottom: 14 },
  statCard: {
    flex: 1, backgroundColor: colors.card, borderRadius: radius.card,
    paddingVertical: 14, alignItems: 'center', justifyContent: 'center', gap: 4, ...shadow.card,
  },
  statNum:  { fontSize: 22, fontWeight: weight.number },
  statLbl:  { fontSize: 11, color: colors.textMuted, marginTop: 4, fontWeight: weight.label },
  // Sync card
  card:    {
    backgroundColor: colors.card, borderRadius: radius.card,
    padding: spacing.h, marginBottom: 14, ...shadow.card,
  },
  cardRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  cardLabel: { fontSize: 13, color: colors.textMuted, fontWeight: weight.label },
  pendingPill:   { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  pendingPillTxt:{ fontSize: 12, fontWeight: weight.label },
  hint: { fontSize: 12, color: colors.textFaint, lineHeight: 17 },
  // Fixed footer
  footer:    { paddingHorizontal: spacing.h, paddingBottom: 12, paddingTop: 8, backgroundColor: colors.bg },
  logoutBtn: {
    backgroundColor: colors.danger, borderRadius: radius.card,
    paddingVertical: 16, alignItems: 'center', justifyContent: 'center',
    flexDirection: 'row', gap: 8, ...shadow.card,
  },
  logoutTxt: { color: '#ffffff', fontWeight: weight.heading, fontSize: 16 },
});
