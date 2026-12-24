/**
 * Slide-up toast — renders above the tab bar, auto-hidden by the parent.
 * Uses React Native's built-in Animated API.
 */

import { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import { colors, radius, shadow } from './theme';

export type ToastType = 'ok' | 'warn' | 'info';

export default function Toast({ message, type = 'info' }: { message: string | null; type?: ToastType }) {
  const translateY = useRef(new Animated.Value(60)).current;
  const opacity    = useRef(new Animated.Value(0)).current;
  // Keep the last non-null message so the content doesn't blank during fade-out
  const [displayMsg, setDisplayMsg] = useState(message);
  const [displayType, setDisplayType] = useState(type);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (message) {
      setDisplayMsg(message);
      setDisplayType(type);
      setVisible(true);
      // Slide in
      Animated.parallel([
        Animated.spring(translateY, { toValue: 0, useNativeDriver: true, speed: 20, bounciness: 6 }),
        Animated.timing(opacity,    { toValue: 1, duration: 150, useNativeDriver: true }),
      ]).start();
    } else if (visible) {
      // Fade out, then hide
      Animated.timing(opacity, { toValue: 0, duration: 120, useNativeDriver: true }).start(() => {
        translateY.setValue(60);
        setVisible(false);
      });
    }
  }, [message, type]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!visible && !message) return null;

  const bg =
    displayType === 'ok'   ? colors.success :
    displayType === 'warn' ? '#b45309'       : '#1f2937';
  const icon = displayType === 'ok' ? '✓' : displayType === 'warn' ? '!' : 'ℹ';

  return (
    <View style={styles.wrap} pointerEvents="none">
      <Animated.View
        style={[styles.toast, { backgroundColor: bg, opacity, transform: [{ translateY }] }]}
      >
        <Text style={styles.icon}>{icon}</Text>
        <Text style={styles.text}>{displayMsg}</Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap:  { position: 'absolute', left: 16, right: 16, bottom: 20 },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: radius.button + 4,
    paddingVertical: 13,
    paddingHorizontal: 16,
    ...shadow.pill,
  },
  icon:  { color: '#ffffff', fontWeight: '800', fontSize: 14 },
  text:  { color: '#ffffff', flex: 1, textAlign: 'center', fontSize: 13, fontWeight: '600' },
});
