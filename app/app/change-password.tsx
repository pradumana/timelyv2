/**
 * Change password — forced the first time a trainer signs in with an
 * admin-issued temporary password, and reachable any time from Profile.
 * On success the API revokes every refresh token and returns a fresh pair,
 * which is applied here so the session continues without re-login.
 */

import { useState } from 'react';
import {
  ActivityIndicator, Alert, KeyboardAvoidingView, Platform,
  ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { api } from '../src/api/client';
import { session } from '../src/auth/session';
import { useSession } from '../src/auth/useSession';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../src/components/theme';

export default function ChangePasswordScreen() {
  const router  = useRouter();
  const { state } = useSession();
  const forced = state.user?.mustChangePassword === true;

  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!current || !next || !confirm) {
      Alert.alert('Missing details', 'Fill in all three fields.');
      return;
    }
    if (next.length < 8) {
      Alert.alert('Password too short', 'Use at least 8 characters.');
      return;
    }
    if (next !== confirm) {
      Alert.alert('Passwords do not match', 'Re-type the new password.');
      return;
    }
    setBusy(true);
    try {
      const auth = await api.changePassword(current, next);
      await session.apply(auth);
      await session.markPasswordChanged();
      if (forced) router.replace('/(tabs)' as never);
      else router.back();
    } catch (e) {
      const msg = (e as { response?: { data?: { error?: string } }; message?: string })
        ?.response?.data?.error
        ?? (e instanceof Error ? e.message : 'Could not change the password.');
      Alert.alert('Change failed', msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        style={styles.kav}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={styles.hero}>
            <View style={styles.iconRing}>
              <Ionicons name="key-outline" size={ms(34)} color={colors.primary} />
            </View>
            <Text style={styles.title}>
              {forced ? 'Set your new password' : 'Change password'}
            </Text>
            <Text style={styles.subtitle}>
              {forced
                ? 'Your temporary password is one-time. Pick a new one to start marking attendance.'
                : 'Pick a strong new password for your account.'}
            </Text>
          </View>

          <View style={styles.form}>
            <Field label="CURRENT PASSWORD" value={current} onChange={setCurrent} secure />
            <Field label="NEW PASSWORD" value={next} onChange={setNext} secure />
            <Field label="CONFIRM NEW PASSWORD" value={confirm} onChange={setConfirm} secure />

            <TouchableOpacity
              style={[styles.button, busy && styles.buttonBusy]}
              onPress={submit}
              disabled={busy}
              activeOpacity={0.82}
            >
              {busy
                ? <ActivityIndicator color="#ffffff" style={{ marginRight: ms(8) }} />
                : null}
              <Text style={styles.buttonText}>Save new password</Text>
            </TouchableOpacity>

            {!forced && (
              <TouchableOpacity onPress={() => router.back()} activeOpacity={0.7}>
                <Text style={styles.cancelTxt}>Cancel</Text>
              </TouchableOpacity>
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function Field({ label, value, onChange, secure }: {
  label: string; value: string; onChange: (t: string) => void; secure?: boolean;
}) {
  return (
    <View style={styles.fieldWrap}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <View style={styles.fieldFrame}>
        <TextInput
          style={styles.input}
          value={value}
          onChangeText={onChange}
          secureTextEntry={secure}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder="••••••••"
          placeholderTextColor={colors.textFaint}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  safe:   { flex: 1, backgroundColor: colors.bg },
  kav:    { flex: 1 },
  scroll: {
    flexGrow: 1, justifyContent: 'center',
    paddingHorizontal: spacing.h + ms(8), paddingVertical: ms(24),
  },
  hero:     { alignItems: 'center', marginBottom: ms(28) },
  iconRing: {
    width: ms(84), height: ms(84), borderRadius: ms(42),
    backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center',
  },
  title:    { fontSize: fs(24), fontWeight: weight.heading, textAlign: 'center', color: colors.text, marginTop: ms(16) },
  subtitle: { fontSize: fs(13), color: colors.textMuted, textAlign: 'center', marginTop: ms(6), lineHeight: fs(19) },

  form:       { gap: ms(14) },
  fieldWrap:  { gap: ms(6) },
  fieldLabel: { fontSize: fs(11), fontWeight: weight.label, color: colors.textMuted, letterSpacing: 0.6 },
  fieldFrame: { borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.field, paddingHorizontal: ms(12), backgroundColor: '#ffffff' },
  input:      { paddingVertical: ms(14), fontSize: fs(16), color: colors.text },

  button: {
    backgroundColor: colors.primary, borderRadius: radius.button,
    marginTop: ms(8), minHeight: ms(52),
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    ...shadow.card,
  },
  buttonBusy: { opacity: 0.8 },
  buttonText:{ color: '#ffffff', fontWeight: weight.heading, fontSize: fs(16) },
  cancelTxt: { color: colors.primary, textAlign: 'center', paddingVertical: ms(10), fontWeight: weight.label },
});
