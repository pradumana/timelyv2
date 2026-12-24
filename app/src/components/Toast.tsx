/**
 * Slide-up toast — renders above the tab bar, auto-hidden by the parent
 * (parents already clear their notice state on a timer).
 */

import { StyleSheet, Text, View } from 'react-native';
import Animated, { FadeOut, SlideInDown } from 'react-native-reanimated';
import { colors, radius, shadow } from './theme';

export type ToastType = 'ok' | 'warn' | 'info';

export default function Toast({ message, type = 'info' }: { message: string | null; type?: ToastType }) {
  if (!message) return null;

  const bg =
    type === 'ok'   ? colors.success :
    type === 'warn' ? '#b45309'     : '#1f2937';
  const icon = type === 'ok' ? '✓' : type === 'warn' ? '!' : 'ℹ';

  return (
    <View style={styles.wrap} pointerEvents="none">
      <Animated.View
        entering={SlideInDown.springify().damping(16).stiffness(220)}
        exiting={FadeOut.duration(120)}
        style={[styles.toast, { backgroundColor: bg }]}
      >
        <Text style={styles.icon}>{icon}</Text>
        <Text style={styles.text}>{message}</Text>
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
