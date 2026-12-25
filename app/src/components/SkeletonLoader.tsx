/**
 * Animated shimmer skeleton — replaces blocking ActivityIndicators while
 * reference data / punch states load from SQLite.
 * Uses React Native's built-in Animated API.
 */

import { useEffect, useRef } from 'react';
import { Animated, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import { colors, ms, radius, spacing } from './theme';

export function SkeletonBlock({ style }: { style: StyleProp<ViewStyle> }) {
  const opacity = useRef(new Animated.Value(0.3)).current;

  useEffect(() => {
    Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1,   duration: 800, useNativeDriver: true }),
        Animated.timing(opacity, { toValue: 0.3, duration: 800, useNativeDriver: true }),
      ])
    ).start();
  }, [opacity]);

  return <Animated.View style={[styles.block, { opacity }, style]} />;
}

export default function SkeletonLoader({
  rows = 4,
  gap = spacing.v,
  style,
}: {
  rows?: number;
  gap?: number;
  style?: StyleProp<ViewStyle>;
}) {
  return (
    <View style={[styles.stack, { gap }, style]}>
      {Array.from({ length: rows }, (_, i) => (
        <View key={i} style={styles.rowCard}>
          <SkeletonBlock style={styles.avatarBlock} />
          <View style={styles.lines}>
            <SkeletonBlock style={[styles.line, { width: i % 2 === 0 ? '70%' : '52%' }]} />
            <SkeletonBlock style={[styles.line, { width: '34%' }]} />
          </View>
          <SkeletonBlock style={styles.chipBlock} />
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  stack:   { paddingHorizontal: spacing.h },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: ms(12),
    backgroundColor: colors.card,
    borderRadius: radius.card,
    paddingVertical: spacing.v,
    paddingHorizontal: spacing.h,
    minHeight: ms(72),
  },
  avatarBlock: { width: ms(44), height: ms(44), borderRadius: ms(22) },
  lines:       { flex: 1, gap: ms(8) },
  line:        { height: ms(12), borderRadius: ms(6) },
  chipBlock:   { width: ms(48), height: ms(24), borderRadius: radius.pill },
  block:       { backgroundColor: colors.neutralSoft, borderRadius: ms(6), overflow: 'hidden' },
});
