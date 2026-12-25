/**
 * Checkbox with scale-pop animation using React Native's built-in Animated API.
 * Used by the session screen for every attendance row.
 */
import { useEffect, useRef } from 'react';
import { Animated, StyleSheet } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, ms } from './theme';

export type CheckboxState = 'checked' | 'unchecked' | 'left';

export default function AnimatedCheckbox({
  state,
  size = ms(26),
}: {
  state: CheckboxState;
  size?: number;
}) {
  const scale       = useRef(new Animated.Value(1)).current;
  const tickOpacity = useRef(new Animated.Value(state !== 'unchecked' ? 1 : 0)).current;
  const tickScale   = useRef(new Animated.Value(state !== 'unchecked' ? 1 : 0)).current;
  const prevState   = useRef(state);

  useEffect(() => {
    if (prevState.current === state) return;
    prevState.current = state;
    const filled = state !== 'unchecked';

    Animated.sequence([
      Animated.spring(scale, { toValue: filled ? 1.18 : 0.9, useNativeDriver: true, speed: 40, bounciness: 8 }),
      Animated.spring(scale, { toValue: 1,                   useNativeDriver: true, speed: 30, bounciness: 6 }),
    ]).start();

    Animated.parallel([
      Animated.spring(tickScale,   { toValue: filled ? 1 : 0, useNativeDriver: true, speed: 30, bounciness: 4 }),
      Animated.timing(tickOpacity, { toValue: filled ? 1 : 0, duration: 160, useNativeDriver: true }),
    ]).start();
  }, [state, scale, tickOpacity, tickScale]);

  const fillHex   = state === 'left' ? colors.neutral : colors.success;
  const filled    = state !== 'unchecked';
  const bgColor   = filled ? fillHex : '#ffffff';
  const borderColor = filled ? fillHex : '#d1d5db';
  const tickIcon  = state === 'left' ? 'log-out-outline' : 'checkmark';

  return (
    <Animated.View
      style={[
        styles.box,
        { width: size, height: size, borderRadius: size * 0.24, backgroundColor: bgColor, borderColor },
        { transform: [{ scale }] },
      ]}
    >
      <Animated.View style={{ opacity: tickOpacity, transform: [{ scale: tickScale }] }}>
        <Ionicons name={tickIcon as never} size={Math.round(size * 0.6)} color="#ffffff" />
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
    // Prevent the checkbox from shrinking in a flex row
    flexShrink: 0,
  },
});
