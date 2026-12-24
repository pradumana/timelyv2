import { useEffect } from 'react';
import { useRouter } from 'expo-router';
import { StyleSheet, Text, View } from 'react-native';
import { useSession } from '../src/auth/useSession';
import { colors, spacing, weight } from '../src/components/theme';
import SkeletonLoader from '../src/components/SkeletonLoader';

export default function EntryGate() {
  const { ready, authenticated } = useSession();
  const router = useRouter();

  useEffect(() => {
    if (!ready) return;
    router.replace(authenticated ? '/(tabs)' : '/login');
  }, [ready, authenticated, router]);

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
