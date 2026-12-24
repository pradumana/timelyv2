/**
 * TouchableOpacity with a subtle press-down scale (0.98) animated by Reanimated.
 * Drop-in replacement for card / button roots across the app.
 */

import { useCallback, type ReactNode } from 'react';
import { StyleSheet, TouchableOpacity, type TouchableOpacityProps } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';

const AnimatedTouchable = Animated.createAnimatedComponent(TouchableOpacity);

export default function AnimatedPressable({
  children,
  scaleTo = 0.98,
  style,
  ...rest
}: TouchableOpacityProps & { children?: ReactNode; scaleTo?: number }) {
  const scale = useSharedValue(1);

  const pressIn = useCallback(() => {
    scale.value = withTiming(scaleTo, { duration: 90 });
  }, [scale, scaleTo]);
  const pressOut = useCallback(() => {
    scale.value = withSpring(1, { stiffness: 380, damping: 22 });
  }, [scale]);

  const animated = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  return (
    <AnimatedTouchable
      {...rest}
      onPressIn={pressIn}
      onPressOut={pressOut}
      style={[styles.reset, animated, style]}
    >
      {children}
    </AnimatedTouchable>
  );
}

const styles = StyleSheet.create({
  reset: {},
});
