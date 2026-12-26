/**
 * EntryGate — the single source of truth for auth-based routing.
 *
 * login.tsx does NOT call router.replace — it just calls session.apply().
 * This component reacts to auth state changes and handles all routing:
 *   • cold start unauthenticated → /login
 *   • cold start authenticated   → /(tabs)
 *   • login success              → /(tabs)   (authenticated flips true)
 *   • session expiry / logout    → /login    (authenticated flips false)
 *
 * lastRouted tracks the last destination so we don't double-navigate when
 * the effect fires multiple times with the same state.
 */
import { useEffect, useRef } from 'react';
import { useRouter } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { useSession } from '../src/auth/useSession';
import { colors, weight } from '../src/components/theme';
import SkeletonLoader from '../src/components/SkeletonLoader';

export default function EntryGate() {
  const { ready, authenticated } = useSession();
  const router      = useRouter();
  const lastRouted  = useRef<string | null>(null);

  useEffect(() => {
    if (!ready) return;
    const dest = authenticated ? '/(tabs)' : '/login';
    if (lastRouted.current === dest) return;   // already navigated here
    lastRouted.current = dest;
    // requestAnimationFrame ensures the navigator is committed before we push
    requestAnimationFrame(() => {
      router.replace(dest as never);
    });
  }, [ready, authenticated]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <View style={styles.root}>
      <View style={styles.logo}>
        <Text style={styles.logoTxt}>T</Text>
      </View>
      <SkeletonLoader rows={2} style={{ marginTop: 32 }} />
    </View>
  );
}

const styles = StyleSheet.create({
  root:    { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  logo:    { width: 76, height: 76, borderRadius: 38, backgroundColor: colors.primary, alignItems: 'center', justifyContent: 'center' },
  logoTxt: { color: '#ffffff', fontSize: 34, fontWeight: weight.number },
});
