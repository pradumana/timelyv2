import { useState } from 'react';
import {
  ActivityIndicator, Alert, KeyboardAvoidingView, Platform,
  StyleSheet, Text, TextInput, TouchableOpacity,
} from 'react-native';
import { useRouter } from 'expo-router';
import { api } from '../src/api/client';
import { session } from '../src/auth/session';

export default function LoginScreen() {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit() {
    if (!code.trim() || !password) return;
    setBusy(true);
    try {
      const auth = await api.login({ employeeCode: code.trim(), password });
      await session.apply(auth);
      router.replace('/(tabs)');
    } catch (e) {
      const message = e instanceof Error ? e.message : 'login failed';
      Alert.alert('Login failed', message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.root} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Text style={styles.title}>Timely</Text>
      <Text style={styles.subtitle}>Attendance, reliably recorded.</Text>
      <TextInput
        style={styles.input} placeholder="Employee code" autoCapitalize="characters"
        value={code} onChangeText={setCode} editable={!busy}
      />
      <TextInput
        style={styles.input} placeholder="Password" secureTextEntry
        value={password} onChangeText={setPassword} editable={!busy}
      />
      <TouchableOpacity style={styles.button} onPress={submit} disabled={busy}>
        {busy ? <ActivityIndicator color="#fff" /> : <Text style={styles.buttonText}>Sign in</Text>}
      </TouchableOpacity>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'center', padding: 24, gap: 12, backgroundColor: '#fff' },
  title: { fontSize: 34, fontWeight: '700', textAlign: 'center' },
  subtitle: { fontSize: 14, color: '#666', textAlign: 'center', marginBottom: 16 },
  input: { borderWidth: 1, borderColor: '#ddd', borderRadius: 10, padding: 14, fontSize: 16 },
  button: { backgroundColor: '#2563eb', borderRadius: 10, padding: 16, alignItems: 'center', marginTop: 8 },
  buttonText: { color: '#fff', fontWeight: '600', fontSize: 16 },
});
