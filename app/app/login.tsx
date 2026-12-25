/**
 * Login — full-screen branded sign-in.
 * Responsive: scales fonts/sizes via fs()/ms() so it works from 320px phones
 * to tablets. ScrollView prevents the form being clipped by the keyboard on
 * short screens.
 */

import { memo, useCallback, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, Animated, KeyboardAvoidingView,
  Platform, ScrollView, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { api } from '../src/api/client';
import { session } from '../src/auth/session';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../src/components/theme';
import AnimatedPressable from '../src/components/AnimatedPressable';

/** One focus-animated input field. */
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
  const router = useRouter();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const btnScale = useRef(new Animated.Value(1)).current;

  async function submit() {
    if (!code.trim() || !password) return;
    setBusy(true);
    try {
      const auth = await api.login({ employeeCode: code.trim(), password });
      await session.apply(auth);
      router.replace('/(tabs)');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'login failed';
      Animated.sequence([
        Animated.spring(btnScale, { toValue: 0.97, useNativeDriver: true, speed: 40, bounciness: 8 }),
        Animated.spring(btnScale, { toValue: 1,    useNativeDriver: true, speed: 30, bounciness: 6 }),
      ]).start();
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

            <AnimatedPressable
              style={styles.button}
              onPress={submit}
              disabled={busy}
              scaleTo={0.97}
            >
              <Animated.View
                style={[styles.buttonInner, { transform: [{ scale: btnScale }] }]}
              >
                {busy ? (
                  <>
                    <ActivityIndicator color="#ffffff" style={{ marginRight: 8 }} />
                    <Text style={styles.buttonText}>Signing in…</Text>
                  </>
                ) : (
                  <Text style={styles.buttonText}>Sign in</Text>
                )}
              </Animated.View>
            </AnimatedPressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const logoSize   = ms(88);
const ringSize   = ms(104);

const styles = StyleSheet.create({
  safe:   { flex: 1, backgroundColor: colors.bg },
  kav:    { flex: 1 },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.h + ms(8),
    paddingVertical: ms(24),
  },

  hero:      { alignItems: 'center', marginBottom: ms(32) },
  logoRing:  {
    width: ringSize, height: ringSize, borderRadius: ringSize / 2,
    backgroundColor: colors.primarySoft,
    alignItems: 'center', justifyContent: 'center',
  },
  logo:      {
    width: logoSize, height: logoSize, borderRadius: logoSize / 2,
    backgroundColor: colors.primary,
    alignItems: 'center', justifyContent: 'center',
    ...shadow.card,
  },
  logoTxt:   { color: '#ffffff', fontSize: fs(42), fontWeight: weight.number },
  title:     { fontSize: fs(32), fontWeight: weight.heading, textAlign: 'center', color: colors.text, marginTop: ms(16) },
  subtitle:  { fontSize: fs(14), color: colors.textMuted, textAlign: 'center', marginTop: ms(4), fontWeight: weight.body },

  form: { gap: ms(14) },

  fieldWrap:  { gap: ms(6) },
  fieldLabel: { fontSize: fs(11), fontWeight: weight.label, color: colors.textMuted, letterSpacing: 0.6 },
  fieldFrame: { borderWidth: 1.5, borderRadius: radius.field, paddingHorizontal: ms(12) },
  input:      { paddingVertical: ms(14), fontSize: fs(16), color: colors.text, fontWeight: weight.body },

  button:     { backgroundColor: colors.primary, borderRadius: radius.button, marginTop: ms(8), ...shadow.card },
  buttonInner:{ paddingVertical: ms(16), alignItems: 'center', justifyContent: 'center', flexDirection: 'row' },
  buttonText: { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(16) },
});
