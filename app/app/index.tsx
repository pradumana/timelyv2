/**
 * Index — initial loading screen shown for a frame before AppShell
 * in _layout.tsx redirects to either /login or /(tabs) based on auth state.
 * Contains no routing logic — that all lives in AppShell which is never unmounted.
 */
import { StyleSheet, Text, View } from 'react-native';
import { colors, weight } from '../src/components/theme';
import SkeletonLoader from '../src/components/SkeletonLoader';

export default function IndexScreen() {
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
