/**
 * TouchableOpacity with a subtle press-down scale animated by React Native's
 * built-in Animated API.
 *
 * The outer TouchableOpacity receives the caller's `style` (so flex/margin
 * layout props work correctly in a row parent), and the inner Animated.View
 * applies only the scale transform.
 */

import { useCallback, useRef, type ReactNode } from 'react';
import { Animated, TouchableOpacity, type TouchableOpacityProps } from 'react-native';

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
      // style goes here so layout props (flex, margin, width…) affect the
      // TouchableOpacity, not the inner Animated.View
      style={style}
    >
      <Animated.View style={{ flex: 1, transform: [{ scale }] }}>
        {children}
      </Animated.View>
    </TouchableOpacity>
  );
}
