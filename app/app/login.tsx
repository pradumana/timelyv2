/**
 * Login — full-screen branded sign-in.
 * Auth flow (api.login → session.apply → router.replace) is unchanged.
 */

import { memo, useCallback, useState } from 'react';
import {
  ActivityIndicator, Alert, KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { useRouter } from 'expo-router';
import Animated, {
  interpolateColor, useAnimatedStyle, useSharedValue, withSpring, withTiming,
} from 'react-native-reanimated';
import { api } from '../src/api/client';
import { session } from '../src/auth/session';
import { colors, radius, shadow, spacing, weight } from '../src/components/theme';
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
  const focus = useSharedValue(0);
  const onFocus = useCallback(() => { focus.value = withTiming(1, { duration: 150 }); }, []);
  const onBlur  = useCallback(() => { focus.value = withTiming(0, { duration: 150 }); }, []);

  const frameStyle = useAnimatedStyle(() => {
    'worklet';
    return {
      borderColor: interpolateColor(focus.value, [0, 1], [colors.border, colors.primary]),
      backgroundColor: interpolateColor(focus.value, [0, 1], ['#ffffff', '#f8fbff']),
      transform: [{ scale: 1 + focus.value * 0.01 }],
    };
  });

  return (
    <View style={styles.fieldWrap}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Animated.View style={[styles.fieldFrame, frameStyle]}>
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

  const btnScale = useSharedValue(1);
  const btnStyle = useAnimatedStyle(() => ({ transform: [{ scale: btnScale.value }] }));

  async function submit() {
    if (!code.trim() || !password) return;
    setBusy(true);
    try {
      const auth = await api.login({ employeeCode: code.trim(), password });
      await session.apply(auth);
      router.replace('/(tabs)');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'login failed';
      btnScale.value = withSpring(0.97, { stiffness: 400, damping: 12 }, () => {
        btnScale.value = withSpring(1, { stiffness: 300, damping: 16 });
      });
      Alert.alert('Login failed', message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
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

        <AnimatedPressable style={styles.button} onPress={submit} disabled={busy} scaleTo={0.97}>
          <Animated.View style={[styles.buttonInner, btnStyle]}>
            {busy
              ? <>
                <ActivityIndicator color="#ffffff" style={{ marginRight: 8 }} />
                <Text style={styles.buttonText}>Signing in…</Text>
              </>
              : <Text style={styles.buttonText}>Sign in</Text>
            }
          </Animated.View>
        </AnimatedPressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'center', padding: spacing.h + 8, backgroundColor: colors.bg },
  hero: { alignItems: 'center', marginBottom: 36 },
  logoRing:  { width: 104, height: 104, borderRadius: 52, backgroundColor: colors.primarySoft, alignItems: 'center', justifyContent: 'center' },
  logo:      { width: 88, height: 88, borderRadius: 44, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center', ...shadow.card },
  logoTxt:   { color: '#ffffff', fontSize: 42, fontWeight: weight.number },
  title:     { fontSize: 34, fontWeight: weight.heading, textAlign: 'center', color: colors.text, marginTop: spacing.v + 4 },
  subtitle:  { fontSize: 14, color: colors.textMuted, textAlign: 'center', marginTop: 4, fontWeight: weight.body },

  form: { gap: spacing.v + 2 },

  fieldWrap:  { gap: 6 },
  fieldLabel: { fontSize: 11, fontWeight: weight.label, color: colors.textMuted, letterSpacing: 0.6 },
  fieldFrame: { borderWidth: 1.5, borderRadius: radius.field, backgroundColor: '#ffffff', paddingHorizontal: spacing.h - 4 },
  input:      { paddingVertical: 14, fontSize: 16, color: colors.text, fontWeight: weight.body },

  button:     { backgroundColor: colors.primary, borderRadius: radius.button, marginTop: spacing.v, ...shadow.card },
  buttonInner:{ paddingVertical: 16, alignItems: 'center', justifyContent: 'center', flexDirection: 'row' },
  buttonText: { color: '#ffffff', fontWeight: weight.heading, fontSize: 16 },
});
