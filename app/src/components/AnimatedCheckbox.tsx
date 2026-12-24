/**
 * Checkbox with scale-pop animation using React Native's built-in Animated API.
 * Used by the session screen for every attendance row.
 */

import { useEffect, useRef } from 'react';
import { Animated, StyleSheet } from 'react-native';
import { colors } from './theme';

export type CheckboxState = 'checked' | 'unchecked' | 'left';

export default function AnimatedCheckbox({
  state,
  size = 26,
}: {
  state: CheckboxState;
  size?: number;
}) {
  const scale    = useRef(new Animated.Value(1)).current;
  const tickOpacity = useRef(new Animated.Value(state !== 'unchecked' ? 1 : 0)).current;
  const tickScale   = useRef(new Animated.Value(state !== 'unchecked' ? 1 : 0)).current;

  const prevState = useRef(state);

  useEffect(() => {
    if (prevState.current === state) return;
    prevState.current = state;

    const filled = state !== 'unchecked';

    // Pop scale
    Animated.sequence([
      Animated.spring(scale, { toValue: filled ? 1.18 : 0.9, useNativeDriver: true, speed: 40, bounciness: 8 }),
      Animated.spring(scale, { toValue: 1, useNativeDriver: true, speed: 30, bounciness: 6 }),
    ]).start();

    // Tick appear/disappear
    Animated.parallel([
      Animated.spring(tickScale,   { toValue: filled ? 1 : 0, useNativeDriver: true, speed: 30, bounciness: 4 }),
      Animated.timing(tickOpacity, { toValue: filled ? 1 : 0, duration: 160, useNativeDriver: true }),
    ]).start();
  }, [state, scale, tickOpacity, tickScale]);

  const fillHex   = state === 'left' ? colors.neutral : colors.success;
  const filled    = state !== 'unchecked';
  const bgColor   = filled ? fillHex : '#ffffff';
  const borderColor = filled ? fillHex : '#d1d5db';
  const tickChar  = state === 'left' ? '→' : '✓';

  return (
    <Animated.View
      style={[
        styles.box,
        { width: size, height: size, borderRadius: size * 0.24, backgroundColor: bgColor, borderColor },
        { transform: [{ scale }] },
      ]}
    >
      <Animated.Text
        style={[styles.tick, { opacity: tickOpacity, transform: [{ scale: tickScale }] }]}
      >
        {tickChar}
      </Animated.Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  box: {
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tick: { color: '#ffffff', fontWeight: '900', fontSize: 14, lineHeight: 16 },
});
