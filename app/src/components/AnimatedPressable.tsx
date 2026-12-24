/**
 * TouchableOpacity with a subtle press-down scale animated by React Native's
 * built-in Animated API. Drop-in replacement for card / button roots.
 */

import { useCallback, useRef, type ReactNode } from 'react';
import { Animated, StyleSheet, TouchableOpacity, type TouchableOpacityProps } from 'react-native';

export default function AnimatedPressable({
  children,
  scaleTo = 0.98,
  style,
  ...rest
}: TouchableOpacityProps & { children?: ReactNode; scaleTo?: number }) {
  const scale = useRef(new Animated.Value(1)).current;

  const pressIn = useCallback(() => {
    Animated.spring(scale, { toValue: scaleTo, useNativeDriver: true, speed: 50, bounciness: 0 }).start();
  }, [scale, scaleTo]);

  const pressOut = useCallback(() => {
    Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 4 }).start();
  }, [scale]);

  return (
    <TouchableOpacity
      {...rest}
      onPressIn={pressIn}
      onPressOut={pressOut}
      activeOpacity={1}
      style={styles.reset}
    >
      <Animated.View style={[{ transform: [{ scale }] }, style]}>
        {children}
      </Animated.View>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  reset: {},
});
