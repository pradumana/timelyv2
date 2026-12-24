/**
 * Reanimated checkbox — scale-pop plus animated fill/border color.
 * Used by the session screen for every attendance row.
 */

import { useEffect } from 'react';
import { StyleSheet } from 'react-native';
import Animated, {
  interpolateColor, useAnimatedStyle, useSharedValue, withSequence, withSpring, withTiming,
} from 'react-native-reanimated';
import { colors } from './theme';

export type CheckboxState = 'checked' | 'unchecked' | 'left';

export default function AnimatedCheckbox({
  state,
  size = 26,
}: {
  state: CheckboxState;
  size?: number;
}) {
  const fill = useSharedValue(0);   // 0 = empty box, 1 = filled box
  const pop = useSharedValue(1);    // scale pop on state change
  const tick = useSharedValue(0);   // tick glyph scale

  useEffect(() => {
    const filled = state !== 'unchecked' ? 1 : 0;
    fill.value = withTiming(filled, { duration: 160 });
    tick.value = withSpring(filled, { stiffness: 320, damping: 18 });
    pop.value = withSequence(
      withSpring(filled ? 1.18 : 0.9, { stiffness: 400, damping: 14 }),
      withSpring(1, { stiffness: 400, damping: 16 }),
    );
  }, [state, fill, pop, tick]);

  const animatedBox = useAnimatedStyle(() => {
    'worklet';
    const fillHex = state === 'left' ? colors.neutral : colors.success;
    return {
      backgroundColor: interpolateColor(fill.value, [0, 1], ['#ffffff', fillHex]),
      borderColor: interpolateColor(fill.value, [0, 1], ['#d1d5db', fillHex]),
      transform: [{ scale: pop.value }],
    };
  });

  const animatedTick = useAnimatedStyle(() => ({
    transform: [{ scale: tick.value }],
    opacity: tick.value,
  }));

  return (
    <Animated.View style={[styles.box, { width: size, height: size, borderRadius: size * 0.24 }, animatedBox]}>
      <Animated.Text style={[styles.tick, animatedTick]}>
        {state === 'left' ? '→' : '✓'}
      </Animated.Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box:  {
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ffffff',
  },
  tick: { color: '#ffffff', fontWeight: '900', fontSize: 14, lineHeight: 16 },
});
