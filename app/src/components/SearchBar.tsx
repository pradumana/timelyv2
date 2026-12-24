/**
 * Controlled search bar with animated focus ring and a clear button.
 * Uses React Native's built-in Animated API.
 */

import { useCallback, useRef } from 'react';
import { Animated, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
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
  const focused = useRef(new Animated.Value(0)).current;
  const clear   = useCallback(() => onChange(''), [onChange]);

  const onFocus = useCallback(() => {
    Animated.timing(focused, { toValue: 1, duration: 140, useNativeDriver: false }).start();
  }, [focused]);
  const onBlur = useCallback(() => {
    Animated.timing(focused, { toValue: 0, duration: 140, useNativeDriver: false }).start();
  }, [focused]);

  const borderColor = focused.interpolate({
    inputRange:  [0, 1],
    outputRange: [colors.border, colors.primary],
  });

  const backgroundColor = focused.interpolate({
    inputRange:  [0, 1],
    outputRange: ['#ffffff', colors.primarySoft],
  });

  return (
    <Animated.View style={[styles.frame, { borderColor, backgroundColor }]}>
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
  },
  glass:    { fontSize: 16, color: colors.textMuted, fontWeight: '700' },
  input:    { flex: 1, fontSize: 15, color: colors.text, paddingVertical: 10, paddingHorizontal: spacing.h / 2 },
  clearBtn: { width: 22, height: 22, borderRadius: 11, backgroundColor: colors.neutralSoft, alignItems: 'center', justifyContent: 'center' },
  clearTxt: { fontSize: 11, color: colors.textMuted, fontWeight: '700' },
});
