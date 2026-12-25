/**
 * Slide-up toast — renders above the tab bar, auto-hidden by the parent.
 * Uses React Native's built-in Animated API.
 */
import { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, fs, ms, radius, shadow } from './theme';

export type ToastType = 'ok' | 'warn' | 'info';

export default function Toast({
  message,
  type = 'info',
}: {
  message: string | null;
  type?: ToastType;
}) {
  const translateY = useRef(new Animated.Value(60)).current;
  const opacity    = useRef(new Animated.Value(0)).current;

  const [displayMsg,  setDisplayMsg]  = useState(message);
  const [displayType, setDisplayType] = useState(type);
  const [visible,     setVisible]     = useState(false);

  useEffect(() => {
    if (message) {
      setDisplayMsg(message);
      setDisplayType(type);
      setVisible(true);
      Animated.parallel([
        Animated.spring(translateY, { toValue: 0, useNativeDriver: true, speed: 20, bounciness: 6 }),
        Animated.timing(opacity,    { toValue: 1, duration: 150, useNativeDriver: true }),
      ]).start();
    } else if (visible) {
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

  const iconName =
    displayType === 'ok'   ? 'checkmark-circle' :
    displayType === 'warn' ? 'warning-outline'  : 'information-circle-outline';

  return (
    <View style={styles.wrap} pointerEvents="none">
      <Animated.View
        style={[styles.toast, { backgroundColor: bg, opacity, transform: [{ translateY }] }]}
      >
        <Ionicons name={iconName as never} size={ms(17)} color="#ffffff" />
        <Text style={styles.text}>{displayMsg}</Text>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap:  { position: 'absolute', left: ms(16), right: ms(16), bottom: ms(20) },
  toast: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: ms(10),
    borderRadius: radius.button + 4,
    paddingVertical: ms(13),
    paddingHorizontal: ms(16),
    ...shadow.pill,
  },
  text:  { color: '#ffffff', flex: 1, textAlign: 'center', fontSize: fs(13), fontWeight: '600' },
});
