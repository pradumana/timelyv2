/**
 * Animated shimmer skeleton — replaces blocking ActivityIndicators while
 * reference data / punch states load from SQLite.
 * Uses React Native's built-in Animated API.
 */

import { useEffect, useRef } from 'react';
import { Animated, StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import { colors, radius, spacing } from './theme';

/** One shimmering placeholder block. Give it width/height via `style`. */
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

  return (
    <Animated.View style={[styles.block, { opacity }, style]} />
  );
}

/** A stack of card-shaped skeleton rows — drop-in list placeholder. */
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
    gap: 12,
    backgroundColor: colors.card,
    borderRadius: radius.card,
    paddingVertical: spacing.v,
    paddingHorizontal: spacing.h,
    minHeight: 72,
  },
  avatarBlock: { width: 44, height: 44, borderRadius: 22 },
  lines:   { flex: 1, gap: 8 },
  line:    { height: 12, borderRadius: 6 },
  chipBlock: { width: 48, height: 24, borderRadius: radius.pill },
  block:   {
    backgroundColor: colors.neutralSoft,
    borderRadius: 6,
    overflow: 'hidden',
  },
});
