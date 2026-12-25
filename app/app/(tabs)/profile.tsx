import { useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  TouchableWithoutFeedback,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { session } from '../../src/auth/session';
import { api } from '../../src/api/client';
import { unregisterScheduler } from '../../src/sync/scheduler';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { useSession } from '../../src/auth/useSession';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../../src/components/theme';

// ─── Dialog action button (no Pressable style-function — avoids Fabric crash) ─
function DialogButton({
  label, iconName, onPress, disabled, variant,
}: {
  label: string;
  iconName?: string;
  onPress: () => void;
  disabled?: boolean;
  variant: 'primary' | 'danger' | 'cancel';
}) {
  const scale = useRef(new Animated.Value(1)).current;

  const pressIn = () =>
    Animated.spring(scale, { toValue: 0.97, useNativeDriver: true, speed: 50, bounciness: 0 }).start();
  const pressOut = () =>
    Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 3 }).start();

  const btnStyle =
    variant === 'primary' ? styles.dialogBtnPrimary :
    variant === 'danger'  ? styles.dialogBtnDanger  :
                            styles.dialogBtnCancel;
  const txtStyle =
    variant === 'primary' ? styles.dialogBtnPrimaryTxt :
    variant === 'danger'  ? styles.dialogBtnDangerTxt  :
                            styles.dialogBtnCancelTxt;
  const iconColor =
    variant === 'primary' ? '#ffffff' :
    variant === 'danger'  ? colors.danger : colors.textMuted;

  return (
    <TouchableOpacity
      onPress={onPress}
      onPressIn={pressIn}
      onPressOut={pressOut}
      disabled={disabled}
      activeOpacity={1}
      style={styles.dialogBtnTouch}
    >
      <Animated.View style={[styles.dialogBtn, btnStyle, { transform: [{ scale }] }]}>
        {iconName && <Ionicons name={iconName as never} size={ms(16)} color={iconColor} />}
        <Text style={txtStyle}>{label}</Text>
      </Animated.View>
    </TouchableOpacity>
  );
}

// ─── Custom dialog ────────────────────────────────────────────────────────────
function ConfirmDialog({
  visible, pending, busy, onSyncLogout, onLogoutAnyway, onCancel,
}: {
  visible: boolean;
  pending: number;
  busy: boolean;
  onSyncLogout: () => void;
  onLogoutAnyway: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onCancel}
    >
      {/* Backdrop — TouchableWithoutFeedback avoids Fabric style-fn issues */}
      <TouchableWithoutFeedback onPress={onCancel}>
        <View style={styles.backdrop}>
          {/* Inner card — stop touches propagating to backdrop */}
          <TouchableWithoutFeedback>
            <View style={styles.dialog}>

              <View style={styles.dialogIconWrap}>
                <Ionicons name="cloud-upload-outline" size={ms(28)} color={colors.warning} />
              </View>

              <Text style={styles.dialogTitle}>Unsynced attendance</Text>

              <Text style={styles.dialogBody}>
                {pending} record{pending !== 1 ? 's are' : ' is'} still pending.{'\n'}
                Sync before logging out?
              </Text>

              <View style={styles.dialogDivider} />

              {busy ? (
                <View style={styles.dialogLoadingRow}>
                  <ActivityIndicator color={colors.primary} />
                  <Text style={styles.dialogLoadingTxt}>Working…</Text>
                </View>
              ) : (
                <>
                  <DialogButton
                    label="Sync & log out"
                    iconName="sync"
                    variant="primary"
                    onPress={onSyncLogout}
                    disabled={busy}
                  />
                  <DialogButton
                    label="Log out anyway"
                    iconName="log-out-outline"
                    variant="danger"
                    onPress={onLogoutAnyway}
                    disabled={busy}
                  />
                  <DialogButton
                    label="Cancel"
                    variant="cancel"
                    onPress={onCancel}
                    disabled={busy}
                  />
                </>
              )}

            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

// ─── Stat card ────────────────────────────────────────────────────────────────
function StatCard({
  value, label, color, iconName,
}: { value: string; label: string; color: string; iconName?: string }) {
  return (
    <View style={styles.statCard}>
      {iconName
        ? <Ionicons name={iconName as never} size={ms(24)} color={color} />
        : <Text style={[styles.statNum, { color }]}>{value}</Text>}
      <Text style={styles.statLbl}>{label}</Text>
    </View>
  );
}

// ─── Screen ───────────────────────────────────────────────────────────────────
export default function ProfileScreen() {
  const router    = useRouter();
  const { state } = useSession();
  const { pending, syncState, online, triggerSync } = useSyncStatus();
  const [busy,       setBusy]       = useState(false);
  const [showDialog, setShowDialog] = useState(false);

  const user = state.user;
  const initials = useMemo(() => {
    const src = user?.fullName ?? user?.employeeCode ?? '';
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

  function signOut() {
    if (pending > 0) { setShowDialog(true); return; }
    void finish(false);
  }

  async function finish(syncFirst: boolean) {
    if (busy) return;
    setShowDialog(false);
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

  const syncIcon: string =
    syncState === 'syncing'    ? 'sync' :
    !online                    ? 'cloud-offline-outline' :
    syncState === 'auth_error' ? 'lock-closed-outline' :
    syncState === 'failed'     ? 'alert-circle-outline' :
    pending > 0                ? 'cloud-upload-outline' :
                                 'cloud-done-outline';
  const syncColor =
    syncState === 'syncing' ? colors.primary :
    !online || pending > 0 || syncState === 'failed' || syncState === 'auth_error'
      ? '#b45309' : colors.success;
  const statusText: string =
    syncState === 'syncing'    ? 'Syncing…' :
    !online                    ? 'Offline — saved locally' :
    syncState === 'auth_error' ? 'Sign-in issue — will retry' :
    syncState === 'failed'     ? 'Retrying failed events' :
    pending > 0                ? `${pending} record${pending !== 1 ? 's' : ''} waiting to sync` :
                                 'All synced';

  // Logout button scale animation
  const logoutScale = useRef(new Animated.Value(1)).current;
  const logoutPressIn  = () =>
    Animated.spring(logoutScale, { toValue: 0.97, useNativeDriver: true, speed: 50, bounciness: 0 }).start();
  const logoutPressOut = () =>
    Animated.spring(logoutScale, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 4 }).start();

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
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
          <StatCard value={String(pending)} label="Pending" color={pending > 0 ? '#b45309' : colors.success} />
          <StatCard value="" label="Sync" color={syncColor} iconName={syncIcon} />
          <StatCard value={batchCount !== null ? String(batchCount) : '—'} label="Batches" color={colors.text} />
        </View>

        {/* Sync status card */}
        <View style={styles.card}>
          <View style={styles.cardRow}>
            <Text style={styles.cardLabel}>Sync status</Text>
            <View style={[
              styles.pendingPill,
              { backgroundColor: pending > 0 || !online ? colors.warningSoft : colors.successSoft },
            ]}>
              <Ionicons
                name={(pending > 0 || !online ? 'cloud-upload-outline' : 'checkmark-circle-outline') as never}
                size={ms(13)}
                color={pending > 0 || !online ? '#92400e' : '#065f46'}
              />
              <Text
                style={[styles.pendingPillTxt, { color: pending > 0 || !online ? '#92400e' : '#065f46' }]}
                numberOfLines={1}
              >
                {statusText}
              </Text>
            </View>
          </View>
          <Text style={styles.hint}>
            Records sync automatically whenever the app is open and online. Tap the status bar at the top of any screen to sync immediately.
          </Text>
        </View>
      </ScrollView>

      {/* Footer logout button */}
      <View style={styles.footer}>
        <TouchableOpacity
          onPress={signOut}
          onPressIn={logoutPressIn}
          onPressOut={logoutPressOut}
          disabled={busy}
          activeOpacity={1}
        >
          <Animated.View style={[styles.logoutBtn, { transform: [{ scale: logoutScale }] }]}>
            {busy
              ? <ActivityIndicator color="#ffffff" />
              : (
                <>
                  <Ionicons name="log-out-outline" size={ms(20)} color="#ffffff" />
                  <Text style={styles.logoutTxt}>Log out</Text>
                </>
              )}
          </Animated.View>
        </TouchableOpacity>
      </View>

      <ConfirmDialog
        visible={showDialog}
        pending={pending}
        busy={busy}
        onSyncLogout={() => void finish(true)}
        onLogoutAnyway={() => void finish(false)}
        onCancel={() => setShowDialog(false)}
      />
    </SafeAreaView>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const avatarSize = ms(74);
const ringSize   = ms(88);

const styles = StyleSheet.create({
  safe:          { flex: 1, backgroundColor: colors.bg },
  scroll:        { flex: 1 },
  scrollContent: { padding: spacing.h, paddingBottom: ms(8) },

  avatarBlock: { alignItems: 'center', paddingVertical: ms(24) },
  avatarRing:  {
    width: ringSize, height: ringSize, borderRadius: ringSize / 2,
    backgroundColor: colors.primarySoft,
    alignItems: 'center', justifyContent: 'center',
  },
  avatar:    {
    width: avatarSize, height: avatarSize, borderRadius: avatarSize / 2,
    backgroundColor: colors.primary,
    alignItems: 'center', justifyContent: 'center',
    ...shadow.card,
  },
  avatarTxt: { color: '#ffffff', fontSize: fs(28), fontWeight: weight.number },
  name:      { fontSize: fs(20), fontWeight: weight.heading, color: colors.text, textAlign: 'center', marginTop: ms(10) },
  rolePill:  {
    borderRadius: radius.pill, backgroundColor: colors.primarySoft,
    paddingHorizontal: ms(14), paddingVertical: ms(4), marginTop: ms(6),
  },
  roleTxt:   { color: colors.primary, fontWeight: weight.label, fontSize: fs(12) },
  meta:      { fontSize: fs(12), color: colors.textMuted, marginTop: ms(4) },

  statRow:  { flexDirection: 'row', gap: ms(10), marginBottom: ms(14) },
  statCard: {
    flex: 1, backgroundColor: colors.card, borderRadius: radius.card,
    paddingVertical: ms(14), alignItems: 'center', justifyContent: 'center',
    gap: ms(4), ...shadow.card, minWidth: 0,
  },
  statNum:  { fontSize: fs(22), fontWeight: weight.number },
  statLbl:  { fontSize: fs(11), color: colors.textMuted, marginTop: ms(4), fontWeight: weight.label },

  card:      {
    backgroundColor: colors.card, borderRadius: radius.card,
    padding: spacing.h, marginBottom: ms(14), ...shadow.card,
  },
  cardRow:   { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: ms(12), gap: ms(8) },
  cardLabel: { fontSize: fs(13), color: colors.textMuted, fontWeight: weight.label, flexShrink: 0 },
  pendingPill:    {
    flexDirection: 'row', alignItems: 'center', gap: ms(5),
    borderRadius: radius.pill, paddingHorizontal: ms(10), paddingVertical: ms(4),
    flexShrink: 1, minWidth: 0,
  },
  pendingPillTxt: { fontSize: fs(12), fontWeight: weight.label, flexShrink: 1 },
  hint:      { fontSize: fs(12), color: colors.textFaint, lineHeight: fs(18) },

  // ── Footer ──────────────────────────────────────────────────────────────────
  footer:    {
    paddingHorizontal: spacing.h, paddingBottom: ms(12), paddingTop: ms(8),
    backgroundColor: colors.bg,
  },
  logoutBtn: {
    backgroundColor: colors.danger,
    borderRadius: radius.card,
    minHeight: ms(54),
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: ms(10),
    ...shadow.card,
  },
  logoutTxt: { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(16) },

  // ── Dialog ──────────────────────────────────────────────────────────────────
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: ms(24),
  },
  dialog: {
    width: '100%',
    backgroundColor: colors.card,
    borderRadius: ms(20),
    paddingTop: ms(28),
    paddingBottom: ms(16),
    paddingHorizontal: ms(20),
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.18,
    shadowRadius: 24,
    elevation: 12,
  },

  dialogIconWrap: {
    width: ms(56), height: ms(56), borderRadius: ms(28),
    backgroundColor: colors.warningSoft,
    alignSelf: 'center',
    alignItems: 'center', justifyContent: 'center',
    marginBottom: ms(16),
  },
  dialogTitle: {
    fontSize: fs(18), fontWeight: weight.heading, color: colors.text,
    textAlign: 'center', marginBottom: ms(8),
  },
  dialogBody: {
    fontSize: fs(14), color: colors.textMuted,
    textAlign: 'center', lineHeight: fs(22),
    marginBottom: ms(20),
  },
  dialogDivider: {
    height: 1, backgroundColor: colors.border, marginBottom: ms(12),
  },
  dialogLoadingRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: ms(12), paddingVertical: ms(16),
  },
  dialogLoadingTxt: { fontSize: fs(14), color: colors.textMuted, fontWeight: weight.label },

  // Each button's TouchableOpacity wrapper — full width, no extra style on the
  // touchable itself to avoid Fabric view-hierarchy issues
  dialogBtnTouch: { marginBottom: ms(8) },

  dialogBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: ms(8),
    borderRadius: radius.button + 2,
    paddingVertical: ms(14),
    minHeight: ms(50),
  },

  dialogBtnPrimary:    { backgroundColor: colors.primary },
  dialogBtnPrimaryTxt: { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(15) },

  dialogBtnDanger:    { backgroundColor: colors.dangerSoft, borderWidth: 1.5, borderColor: colors.danger },
  dialogBtnDangerTxt: { color: colors.danger, fontWeight: weight.heading, fontSize: fs(15) },

  dialogBtnCancel:    { backgroundColor: colors.neutralSoft },
  dialogBtnCancelTxt: { color: colors.textMuted, fontWeight: weight.label, fontSize: fs(15) },
});
