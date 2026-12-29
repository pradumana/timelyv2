/**
 * Login — full-screen branded sign-in.
 * No Animated.View inside any touchable — permanent Fabric crash fix.
 */

import { memo, useCallback, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '../src/api/client';
import { session } from '../src/auth/session';
import { pendingCount, pendingCountForBatches } from '../src/db/outbox';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../src/components/theme';

/** One focus-animated input field — Animated.View is NOT inside a touchable here, safe. */
const Field = memo(function Field({
  label, value, onChange, secure, autoCapitalize, editable, placeholder,
}: {
  label: string;
  value: string;
  onChange: (t: string) => void;
  secure?: boolean;
  autoCapitalize?: 'none' | 'characters';
  editable?: boolean;
  placeholder: string;
}) {
  const focused = useRef(new Animated.Value(0)).current;

  const onFocus = useCallback(() => {
    Animated.timing(focused, { toValue: 1, duration: 150, useNativeDriver: false }).start();
  }, [focused]);
  const onBlur = useCallback(() => {
    Animated.timing(focused, { toValue: 0, duration: 150, useNativeDriver: false }).start();
  }, [focused]);

  const borderColor = focused.interpolate({
    inputRange: [0, 1],
    outputRange: [colors.border, colors.primary],
  });
  const backgroundColor = focused.interpolate({
    inputRange: [0, 1],
    outputRange: ['#ffffff', '#f8fbff'],
  });

  return (
    <View style={styles.fieldWrap}>
      <Text style={styles.fieldLabel}>{label}</Text>
      {/* Animated.View here is NOT a child of a touchable — no crash */}
      <Animated.View style={[styles.fieldFrame, { borderColor, backgroundColor }]}>
        <TextInput
          style={styles.input}
          placeholder={placeholder}
          placeholderTextColor={colors.textFaint}
          secureTextEntry={secure}
          autoCapitalize={autoCapitalize ?? 'none'}
          value={value}
          onChangeText={onChange}
          editable={editable}
          onFocus={onFocus}
          onBlur={onBlur}
        />
      </Animated.View>
    </View>
  );
});

export default function LoginScreen() {
  const [code,     setCode]     = useState('');
  const [password, setPassword] = useState('');
  const [busy,     setBusy]     = useState(false);

  async function submit() {
    if (!code.trim() || !password) return;
    setBusy(true);
    const t0 = Date.now();
    try {
      const auth = await api.login({ employeeCode: code.trim(), password });
      console.log(`[Perf] login request: ${Date.now() - t0}ms`);
      // Apply session — the root EntryGate subscribes to session changes and
      // will navigate to (tabs) automatically. Do NOT call router.replace here
      // to avoid a double-navigation race that blanks the screen.
      await session.apply(auth);
      console.log(`[Perf] login + session.apply: ${Date.now() - t0}ms`);

      // Warn if this device has pending records for batches the new user isn't
      // assigned to — those records will be held until the original trainer
      // logs back in. We never upload them under the wrong user's JWT.
      try {
        const newBatchIds = auth.accessToken
          ? (() => {
              try {
                const payload = JSON.parse(
                  atob(auth.accessToken.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))
                ) as Record<string, unknown>;
                const b = payload.batches;
                return Array.isArray(b) ? (b as string[]) : typeof b === 'string' ? [b] : [];
              } catch { return [] as string[]; }
            })()
          : [];

        const foreignPending = await pendingCountForBatches(newBatchIds);
        if (foreignPending > 0) {
          Alert.alert(
            'Unsynced records from another user',
            `This device has ${foreignPending} unsynced attendance record${foreignPending !== 1 ? 's' : ''} from a different trainer. They will sync automatically when that trainer logs back in. Your data is safe.`,
            [{ text: 'OK' }],
          );
        }
      } catch { /* warning is best-effort */ }
    } catch (e) {
      const isAxiosError = (err: unknown): err is { response?: { data?: { message?: string; title?: string } }; message?: string } =>
        typeof err === 'object' && err !== null && 'message' in err;
      let message = 'Login failed. Check your employee code and password.';
      if (isAxiosError(e)) {
        const serverMsg = e.response?.data?.message ?? e.response?.data?.title;
        message = serverMsg ?? e.message ?? message;
      }
      Alert.alert('Login failed', message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        style={styles.kav}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 0 : 24}
      >
        <ScrollView
          contentContainerStyle={styles.scroll}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          bounces={false}
        >
          <View style={styles.hero}>
            <View style={styles.logoRing}>
              <View style={styles.logo}>
                <Text style={styles.logoTxt}>T</Text>
              </View>
            </View>
            <Text style={styles.title}>Timely</Text>
            <Text style={styles.subtitle}>Attendance, reliably recorded.</Text>
          </View>

          <View style={styles.form}>
            <Field
              label="EMPLOYEE CODE"
              placeholder="Employee code"
              value={code}
              onChange={setCode}
              autoCapitalize="characters"
              editable={!busy}
            />
            <Field
              label="PASSWORD"
              placeholder="Password"
              value={password}
              onChange={setPassword}
              secure
              editable={!busy}
            />

            {/* Plain TouchableOpacity — no Animated.View child */}
            <TouchableOpacity
              style={[styles.button, busy && styles.buttonBusy]}
              onPress={submit}
              disabled={busy}
              activeOpacity={0.82}
            >
              {busy ? (
                <>
                  <ActivityIndicator color="#ffffff" style={{ marginRight: ms(8) }} />
                  <Text style={styles.buttonText}>Signing in…</Text>
                </>
              ) : (
                <Text style={styles.buttonText}>Sign in</Text>
              )}
            </TouchableOpacity>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const logoSize = ms(88);
const ringSize = ms(104);

const styles = StyleSheet.create({
  safe:   { flex: 1, backgroundColor: colors.bg },
  kav:    { flex: 1 },
  scroll: {
    flexGrow: 1, justifyContent: 'center',
    paddingHorizontal: spacing.h + ms(8), paddingVertical: ms(24),
  },
  hero:     { alignItems: 'center', marginBottom: ms(32) },
  logoRing: { width: ringSize, height: ringSize, borderRadius: ringSize / 2, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  logo:     { width: logoSize, height: logoSize, borderRadius: logoSize / 2, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center', ...shadow.card },
  logoTxt:  { color: '#ffffff', fontSize: fs(42), fontWeight: weight.number },
  title:    { fontSize: fs(32), fontWeight: weight.heading, textAlign: 'center', color: colors.text, marginTop: ms(16) },
  subtitle: { fontSize: fs(14), color: colors.textMuted, textAlign: 'center', marginTop: ms(4), fontWeight: weight.body },

  form:       { gap: ms(14) },
  fieldWrap:  { gap: ms(6) },
  fieldLabel: { fontSize: fs(11), fontWeight: weight.label, color: colors.textMuted, letterSpacing: 0.6 },
  fieldFrame: { borderWidth: 1.5, borderRadius: radius.field, paddingHorizontal: ms(12) },
  input:      { paddingVertical: ms(14), fontSize: fs(16), color: colors.text, fontWeight: weight.body },

  button: {
    backgroundColor: colors.primary, borderRadius: radius.button,
    marginTop: ms(8), minHeight: ms(52),
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    ...shadow.card,
  },
  buttonBusy: { opacity: 0.8 },
  buttonText: { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(16) },
});
