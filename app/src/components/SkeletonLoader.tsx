/**
 * Animated shimmer skeleton — replaces blocking ActivityIndicators while
 * reference data / punch states load from SQLite.
 */

import { useEffect } from 'react';
import { StyleProp, StyleSheet, View, ViewStyle } from 'react-native';
import Animated, {
  Easing, interpolate, useAnimatedStyle, useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import { colors, radius, spacing } from './theme';

const AnimatedView = Animated.View;

/** One shimmering placeholder block. Give it width/height via `style`. */
export function SkeletonBlock({ style }: { style: StyleProp<ViewStyle> }) {
  const shimmer = useSharedValue(0);

  useEffect(() => {
    shimmer.value = withRepeat(
      withTiming(1, { duration: 1_150, easing: Easing.inOut(Easing.quad) }),
      -1,
      false,
    );
  }, [shimmer]);

  const bandStyle = useAnimatedStyle(() => {
    'worklet';
    // Sweeps a highlight band across the block, left → right, forever.
    const translate = interpolate(shimmer.value, [0, 1], [-110, 260]);
    return { transform: [{ translateX: `${translate}%` }] };
  });

  return (
    <View style={[styles.block, style]}>
      <AnimatedView style={[styles.band, bandStyle]} />
    </View>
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
  band: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: '40%',
    backgroundColor: 'rgba(255,255,255,0.65)',
  },
});
