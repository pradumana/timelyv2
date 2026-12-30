/**
 * Server settings screen — manage server profiles for multi-server support.
 * Trainers can add, switch, and delete server connections.
 * Switching while logged in shows a warning (requires re-login on the new server).
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator, Modal, ScrollView, StyleSheet,
  Text, TouchableOpacity, TouchableWithoutFeedback,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import {
  loadProfiles, addProfile, removeProfile, updateProfile,
  getActiveProfileId, setActiveProfileId,
  type ServerProfile,
} from '../src/server/profiles';
import { setCurrentApiUrl } from '../src/api/config';
import { updateClientBaseUrl } from '../src/api/client';
import { session } from '../src/auth/session';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../src/components/theme';

// ─── Add / Edit modal ─────────────────────────────────────────────────────────
function ProfileModal({
  initial,
  onSave,
  onClose,
}: {
  initial?: ServerProfile;
  onSave: (label: string, url: string) => Promise<void>;
  onClose: () => void;
}) {
  const [label, setLabel] = useState(initial?.label ?? '');
  const [url,   setUrl]   = useState(initial?.url   ?? '');
  const [busy,  setBusy]  = useState(false);
  const [err,   setErr]   = useState('');

  async function save() {
    if (!label.trim()) { setErr('Label is required'); return; }
    if (!url.trim())   { setErr('Server URL is required'); return; }
    setBusy(true);
    try {
      await onSave(label, url);
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to save');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View style={styles.dialog}>
              <Text style={styles.dialogTitle}>{initial ? 'Edit server' : 'Add server'}</Text>

              <View style={styles.fieldWrap}>
                <Text style={styles.fieldLabel}>Label</Text>
                <TouchableWithoutFeedback>
                  <View style={styles.fieldFrame}>
                    <Text
                      style={styles.inputSimple}
                      onPress={() => {/* native TextInput below handles focus */}}
                    />
                  </View>
                </TouchableWithoutFeedback>
                {/* Use a real TextInput */}
                {renderInput(label, setLabel, 'e.g. Anudip Foundation', false)}
              </View>

              <View style={styles.fieldWrap}>
                <Text style={styles.fieldLabel}>Server URL</Text>
                {renderInput(url, setUrl, 'https://api.example.org', false, 'url')}
              </View>

              {!!err && <Text style={styles.errorTxt}>{err}</Text>}

              <View style={styles.dialogDivider} />

              <TouchableOpacity
                style={[styles.dialogBtn, styles.dialogBtnPrimary]}
                onPress={save}
                disabled={busy}
                activeOpacity={0.82}
              >
                {busy
                  ? <ActivityIndicator color="#fff" size="small" />
                  : <Text style={styles.dialogBtnPrimaryTxt}>{initial ? 'Save changes' : 'Add server'}</Text>}
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.dialogBtn, styles.dialogBtnCancel]}
                onPress={onClose}
                activeOpacity={0.7}
              >
                <Text style={styles.dialogBtnCancelTxt}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

// TextInput can't live in JSX returned from a non-component function cleanly —
// import it here and use it properly
import { TextInput } from 'react-native';

function renderInput(
  value: string,
  onChange: (v: string) => void,
  placeholder: string,
  secure: boolean,
  keyboardType: 'default' | 'url' = 'default',
) {
  return (
    <View style={styles.fieldFrame}>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.textFaint}
        secureTextEntry={secure}
        autoCapitalize="none"
        keyboardType={keyboardType === 'url' ? 'url' : 'default'}
        autoCorrect={false}
      />
    </View>
  );
}

// ─── Switch warning modal ─────────────────────────────────────────────────────
function SwitchWarningModal({
  profile,
  onConfirm,
  onCancel,
}: {
  profile: ServerProfile;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={onCancel}>
      <TouchableWithoutFeedback onPress={onCancel}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View style={styles.dialog}>
              <View style={styles.warnIconWrap}>
                <Ionicons name="swap-horizontal-outline" size={ms(28)} color={colors.warning} />
              </View>
              <Text style={styles.dialogTitle}>Switch server?</Text>
              <Text style={styles.dialogBody}>
                You'll be switched to{'\n'}
                <Text style={{ fontWeight: weight.heading }}>{profile.label}</Text>{'\n'}
                {profile.url}{'\n\n'}
                You'll need to sign in again on the new server. Your local attendance data is safe and will not be deleted.
              </Text>
              <View style={styles.dialogDivider} />
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogBtnPrimary]} onPress={onConfirm} activeOpacity={0.82}>
                <Text style={styles.dialogBtnPrimaryTxt}>Switch &amp; log out</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogBtnCancel]} onPress={onCancel} activeOpacity={0.7}>
                <Text style={styles.dialogBtnCancelTxt}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

// ─── Main screen ──────────────────────────────────────────────────────────────
export default function SettingsScreen() {
  const router = useRouter();
  const [profiles,  setProfiles]  = useState<ServerProfile[]>([]);
  const [activeId,  setActiveId]  = useState<string | null>(null);
  const [loading,   setLoading]   = useState(true);
  const [addOpen,   setAddOpen]   = useState(false);
  const [editTarget, setEditTarget] = useState<ServerProfile | null>(null);
  const [switchTarget, setSwitchTarget] = useState<ServerProfile | null>(null);

  const refresh = useCallback(async () => {
    const [p, a] = await Promise.all([loadProfiles(), getActiveProfileId()]);
    setProfiles(p);
    setActiveId(a ?? p[0]?.id ?? null);
    setLoading(false);
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function handleSwitch(profile: ServerProfile) {
    if (profile.id === activeId) return; // already active
    const isLoggedIn = Boolean(session.snapshot.accessToken);
    if (isLoggedIn) {
      setSwitchTarget(profile);
    } else {
      await activateProfile(profile);
    }
  }

  async function activateProfile(profile: ServerProfile) {
    await setActiveProfileId(profile.id);
    setCurrentApiUrl(profile.url);
    updateClientBaseUrl(profile.url);
    setActiveId(profile.id);
  }

  async function confirmSwitch() {
    if (!switchTarget) return;
    await activateProfile(switchTarget);
    setSwitchTarget(null);
    await session.clear();
    router.replace('/login');
  }

  async function handleDelete(id: string) {
    await removeProfile(id);
    await refresh();
  }

  if (loading) {
    return (
      <SafeAreaView style={styles.safe}>
        <View style={styles.center}><ActivityIndicator color={colors.primary} /></View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      {/* Header */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }} activeOpacity={0.7} style={styles.backRow}>
          <Ionicons name="chevron-back" size={ms(18)} color={colors.primary} />
          <Text style={styles.backTxt}>Back</Text>
        </TouchableOpacity>
        <Text style={styles.heading}>Server settings</Text>
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        <Text style={styles.sectionLabel}>Connected servers</Text>
        <Text style={styles.sectionHint}>Tap a server to make it active. The app will use it for all syncs and logins.</Text>

        {profiles.map((p) => {
          const isActive = p.id === activeId;
          return (
            <TouchableOpacity
              key={p.id}
              style={[styles.profileCard, isActive && styles.profileCardActive]}
              onPress={() => void handleSwitch(p)}
              activeOpacity={0.8}
            >
              <View style={styles.profileLeft}>
                <View style={[styles.profileDot, { backgroundColor: isActive ? colors.success : colors.border }]} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={styles.profileLabel} numberOfLines={1}>{p.label}</Text>
                  <Text style={styles.profileUrl} numberOfLines={1}>{p.url}</Text>
                </View>
              </View>
              <View style={styles.profileActions}>
                {isActive && (
                  <View style={styles.activeBadge}>
                    <Ionicons name="checkmark-circle" size={ms(14)} color={colors.success} />
                    <Text style={styles.activeBadgeTxt}>Active</Text>
                  </View>
                )}
                <TouchableOpacity
                  onPress={() => setEditTarget(p)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  activeOpacity={0.7}
                >
                  <Ionicons name="pencil-outline" size={ms(17)} color={colors.textMuted} />
                </TouchableOpacity>
                {profiles.length > 1 && (
                  <TouchableOpacity
                    onPress={() => void handleDelete(p.id)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    activeOpacity={0.7}
                  >
                    <Ionicons name="trash-outline" size={ms(17)} color={colors.danger} />
                  </TouchableOpacity>
                )}
              </View>
            </TouchableOpacity>
          );
        })}

        <TouchableOpacity style={styles.addBtn} onPress={() => setAddOpen(true)} activeOpacity={0.82}>
          <Ionicons name="add-circle-outline" size={ms(18)} color={colors.primary} />
          <Text style={styles.addBtnTxt}>Add server</Text>
        </TouchableOpacity>

        <View style={styles.infoBox}>
          <Ionicons name="information-circle-outline" size={ms(16)} color={colors.primary} />
          <Text style={styles.infoTxt}>
            Each server is an independent Timely deployment. Your local attendance data stays on this device — switching servers only changes where syncs are sent.
          </Text>
        </View>
      </ScrollView>

      {/* Sentry test button — dev builds only, never shown in production */}
      {__DEV__ && (
        <TouchableOpacity
          style={{ margin: 16, padding: 12, backgroundColor: '#fef3c7', borderRadius: 8, alignItems: 'center' }}
          onPress={() => {
            // This throw is intentional and disabled in production.
            // It verifies the Sentry DSN, source-maps and ErrorBoundary.
            throw new Error('Timely App: intentional Sentry test error — ignore in dev.');
          }}
        >
          <Text style={{ color: '#92400e', fontWeight: '600', fontSize: 13 }}>
            🧪 Trigger Sentry test error (dev only)
          </Text>
        </TouchableOpacity>
      )}

      {/* Add modal */}
      {addOpen && (
        <ProfileModal
          onSave={async (label, url) => { await addProfile(label, url); await refresh(); }}
          onClose={() => setAddOpen(false)}
        />
      )}

      {/* Edit modal */}
      {editTarget && (
        <ProfileModal
          initial={editTarget}
          onSave={async (label, url) => { await updateProfile(editTarget.id, label, url); await refresh(); }}
          onClose={() => setEditTarget(null)}
        />
      )}

      {/* Switch warning */}
      {switchTarget && (
        <SwitchWarningModal
          profile={switchTarget}
          onConfirm={() => void confirmSwitch()}
          onCancel={() => setSwitchTarget(null)}
        />
      )}
    </SafeAreaView>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  safe:   { flex: 1, backgroundColor: colors.bg },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },

  topBar:  {
    flexDirection: 'row', alignItems: 'center', gap: ms(12),
    paddingHorizontal: spacing.h, paddingVertical: ms(12),
    borderBottomWidth: 1, borderBottomColor: colors.border,
    backgroundColor: colors.card,
  },
  backRow: { flexDirection: 'row', alignItems: 'center', flexShrink: 0 },
  backTxt: { color: colors.primary, fontWeight: weight.heading, fontSize: fs(15) },
  heading: { flex: 1, fontWeight: weight.heading, fontSize: fs(16), color: colors.text },

  scroll:        { flex: 1 },
  scrollContent: { padding: spacing.h, paddingBottom: ms(32) },
  sectionLabel:  { fontSize: fs(13), fontWeight: weight.heading, color: colors.text, marginBottom: ms(4) },
  sectionHint:   { fontSize: fs(12), color: colors.textMuted, marginBottom: ms(16), lineHeight: fs(18) },

  profileCard: {
    backgroundColor: colors.card,
    borderRadius: radius.card,
    padding: ms(14),
    marginBottom: ms(10),
    flexDirection: 'row',
    alignItems: 'center',
    ...shadow.card,
    borderWidth: 1.5,
    borderColor: 'transparent',
  },
  profileCardActive: { borderColor: colors.success },
  profileLeft:  { flex: 1, flexDirection: 'row', alignItems: 'center', gap: ms(10), minWidth: 0 },
  profileDot:   { width: ms(10), height: ms(10), borderRadius: ms(5), flexShrink: 0 },
  profileLabel: { fontSize: fs(14), fontWeight: weight.heading, color: colors.text },
  profileUrl:   { fontSize: fs(11), color: colors.textMuted, marginTop: ms(2) },
  profileActions: { flexDirection: 'row', alignItems: 'center', gap: ms(14), flexShrink: 0, marginLeft: ms(8) },
  activeBadge:  { flexDirection: 'row', alignItems: 'center', gap: ms(3), backgroundColor: colors.successSoft, borderRadius: radius.pill, paddingHorizontal: ms(8), paddingVertical: ms(3) },
  activeBadgeTxt: { fontSize: fs(11), fontWeight: weight.label, color: colors.success },

  addBtn:    { flexDirection: 'row', alignItems: 'center', gap: ms(8), paddingVertical: ms(14), justifyContent: 'center', borderWidth: 1.5, borderColor: colors.primary, borderRadius: radius.card, marginBottom: ms(20), borderStyle: 'dashed' },
  addBtnTxt: { color: colors.primary, fontWeight: weight.heading, fontSize: fs(15) },

  infoBox: { flexDirection: 'row', gap: ms(10), backgroundColor: colors.primarySoft, borderRadius: radius.card, padding: ms(14) },
  infoTxt: { flex: 1, fontSize: fs(12), color: colors.primary, lineHeight: fs(18) },

  // Dialog
  backdrop:  { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', alignItems: 'center', justifyContent: 'center', padding: ms(24) },
  dialog:    { width: '100%', backgroundColor: colors.card, borderRadius: ms(20), paddingTop: ms(24), paddingBottom: ms(16), paddingHorizontal: ms(20), shadowColor: '#000', shadowOffset: { width: 0, height: 8 }, shadowOpacity: 0.18, shadowRadius: 24, elevation: 12 },
  dialogTitle: { fontSize: fs(17), fontWeight: weight.heading, color: colors.text, textAlign: 'center', marginBottom: ms(16) },
  dialogBody:  { fontSize: fs(14), color: colors.textMuted, textAlign: 'center', lineHeight: fs(22), marginBottom: ms(16) },
  dialogDivider: { height: 1, backgroundColor: colors.border, marginBottom: ms(12) },
  warnIconWrap:{ width: ms(52), height: ms(52), borderRadius: ms(26), backgroundColor: colors.warningSoft, alignSelf: 'center', alignItems: 'center', justifyContent: 'center', marginBottom: ms(14) },

  fieldWrap:  { marginBottom: ms(12) },
  fieldLabel: { fontSize: fs(11), fontWeight: weight.label, color: colors.textMuted, marginBottom: ms(5), letterSpacing: 0.5 },
  fieldFrame: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.field, paddingHorizontal: ms(12) },
  input:      { paddingVertical: ms(12), fontSize: fs(15), color: colors.text },
  inputSimple:{ display: 'none' },
  errorTxt:   { fontSize: fs(12), color: colors.danger, marginBottom: ms(8) },

  dialogBtn:          { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', borderRadius: radius.button + 2, paddingVertical: ms(14), minHeight: ms(50), marginBottom: ms(8) },
  dialogBtnPrimary:   { backgroundColor: colors.primary },
  dialogBtnPrimaryTxt:{ color: '#ffffff', fontWeight: weight.heading, fontSize: fs(15) },
  dialogBtnCancel:    { backgroundColor: colors.neutralSoft },
  dialogBtnCancelTxt: { color: colors.textMuted, fontWeight: weight.label, fontSize: fs(15) },
});
