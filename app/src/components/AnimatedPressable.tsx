/**
 * AnimatedPressable — Fabric-safe press feedback.
 *
 * All previous implementations (TouchableOpacity + Animated.View child,
 * Animated.createAnimatedComponent(Pressable)) caused the Fabric
 * "addViewAt: failed to insert view at index N, count=0" crash on Android
 * New Architecture because Fabric's synchronous mount pass inserts animated
 * child views before the parent native view is committed.
 *
 * Solution: use a plain TouchableOpacity with activeOpacity for visual
 * feedback. No Animated.View, no nested animated wrappers, no extra native
 * view nodes. The press-dimming from activeOpacity is instant, reliable,
 * and works identically on Old and New Architecture.
 */

import { type ReactNode } from 'react';
import {
  TouchableOpacity,
  type TouchableOpacityProps,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

interface Props extends Omit<TouchableOpacityProps, 'activeOpacity'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  /** Ignored — kept so call sites that pass scaleTo don't need changes. */
  scaleTo?: number;
  activeOpacity?: number;
}

export default function AnimatedPressable({
  children,
  scaleTo: _ignored,
  activeOpacity = 0.7,
  style,
  ...rest
}: Props) {
  return (
    <TouchableOpacity
      activeOpacity={activeOpacity}
      style={style}
      {...rest}
    >
      {children}
    </TouchableOpacity>
  );
}
