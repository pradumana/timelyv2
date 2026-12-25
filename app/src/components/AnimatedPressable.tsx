/**
 * Fabric-safe pressable with scale feedback.
 *
 * Root cause of the "addViewAt" crash:
 *   TouchableOpacity / Pressable + nested Animated.View with flex:1 makes
 *   Fabric insert a child view BEFORE the parent's native view is committed,
 *   producing "failed to insert view at index N, count=0".
 *
 * Fix: AnimatedPressable IS the Animated.View. We use
 *   Animated.createAnimatedComponent(Pressable) so there is exactly ONE
 *   native view — no wrapper, no nesting. Layout props (flex, margin, width)
 *   go on that one view. The scale transform animates the same view.
 *
 * Children are rendered directly inside without any extra container.
 */

import { useCallback, useRef, type ReactNode } from 'react';
import {
  Animated,
  Pressable,
  StyleSheet,
  type PressableProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

// One animated Pressable class — created once at module level, never recreated.
const AnimatedPressableBase = Animated.createAnimatedComponent(Pressable);

interface Props extends Omit<PressableProps, 'style'> {
  children?: ReactNode;
  scaleTo?: number;
  style?: StyleProp<ViewStyle>;
  /** Ignored — kept for call-site compatibility. */
  activeOpacity?: number;
}

export default function AnimatedPressable({
  children,
  scaleTo = 0.98,
  style,
  onPress,
  onPressIn: outerPressIn,
  onPressOut: outerPressOut,
  disabled,
  hitSlop,
  activeOpacity: _ignored,
  ...rest
}: Props) {
  const scale = useRef(new Animated.Value(1)).current;

  const handlePressIn = useCallback(() => {
    Animated.spring(scale, {
      toValue: scaleTo,
      useNativeDriver: true,
      speed: 50,
      bounciness: 0,
    }).start();
    // @ts-ignore — event shape not needed by callers
    outerPressIn?.();
  }, [scale, scaleTo, outerPressIn]);

  const handlePressOut = useCallback(() => {
    Animated.spring(scale, {
      toValue: 1,
      useNativeDriver: true,
      speed: 30,
      bounciness: 4,
    }).start();
    // @ts-ignore
    outerPressOut?.();
  }, [scale, outerPressOut]);

  return (
    <AnimatedPressableBase
      onPress={onPress}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      disabled={disabled}
      hitSlop={hitSlop}
      {...rest}
      style={[style, { transform: [{ scale }] }]}
    >
      {children}
    </AnimatedPressableBase>
  );
}
