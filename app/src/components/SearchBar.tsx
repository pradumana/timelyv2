/**
 * Controlled search bar with animated focus ring and a clear button.
 * Built for the 10k-member roster: typing filters the FlashList instantly.
 */

import { useCallback } from 'react';
import { StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import Animated, { interpolateColor, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { colors, radius, spacing } from './theme';

export default function SearchBar({
  value,
  onChange,
  placeholder = 'Search students…',
}: {
  value: string;
  onChange: (text: string) => void;
  placeholder?: string;
}) {
  const focus = useSharedValue(0);

  const onFocus = useCallback(() => { focus.value = withTiming(1, { duration: 140 }); }, [focus]);
  const onBlur  = useCallback(() => { focus.value = withTiming(0, { duration: 140 }); }, [focus]);
  const clear   = useCallback(() => onChange(''), [onChange]);

  const frameStyle = useAnimatedStyle(() => {
    'worklet';
    return {
      borderColor: interpolateColor(focus.value, [0, 1], [colors.border, colors.primary]),
      backgroundColor: interpolateColor(focus.value, [0, 1], ['#ffffff', colors.primarySoft]),
    };
  });

  return (
    <Animated.View style={[styles.frame, frameStyle]}>
      <Text style={styles.glass}>⌕</Text>
      <TextInput
        style={styles.input}
        value={value}
        onChangeText={onChange}
        placeholder={placeholder}
        placeholderTextColor={colors.textFaint}
        onFocus={onFocus}
        onBlur={onBlur}
        autoCorrect={false}
        autoCapitalize="none"
        returnKeyType="search"
      />
      {value.length > 0 && (
        <TouchableOpacity onPress={clear} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
          <View style={styles.clearBtn}>
            <Text style={styles.clearTxt}>✕</Text>
          </View>
        </TouchableOpacity>
      )}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  frame: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1.5,
    borderRadius: radius.field,
    paddingHorizontal: 12,
    paddingVertical: 2,
    backgroundColor: '#ffffff',
  },
  glass:    { fontSize: 16, color: colors.textMuted, fontWeight: '700' },
  input:    { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 10, paddingHorizontal: spacing.h / 2 },
  clearBtn: { width: 22, height: 22, borderRadius: 11, backgroundColor: colors.neutralSoft, alignItems: 'center', justifyContent: 'center' },
  clearTxt: { fontSize: 11, color: colors.textMuted, fontWeight: '700' },
});
