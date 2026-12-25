/**
 * Controlled search bar with animated focus ring and a clear button.
 * Uses React Native's built-in Animated API.
 */

import { useCallback, useRef } from 'react';
import { Animated, StyleSheet, TextInput, TouchableOpacity, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { colors, fs, ms, radius } from './theme';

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
      <Ionicons name="search" size={ms(17)} color={colors.textMuted} />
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
        <TouchableOpacity
          onPress={clear}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <View style={styles.clearBtn}>
            <Ionicons name="close" size={ms(13)} color={colors.textMuted} />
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
    gap: ms(8),
    borderWidth: 1.5,
    borderRadius: radius.field,
    paddingHorizontal: ms(12),
    paddingVertical: ms(2),
    // Min height ensures a 44pt touch target
    minHeight: ms(44),
  },
  input:    {
    flex: 1,
    fontSize: fs(15),
    color: colors.text,
    paddingVertical: ms(10),
    paddingHorizontal: ms(4),
  },
  clearBtn: {
    width: ms(22), height: ms(22), borderRadius: ms(11),
    backgroundColor: colors.neutralSoft,
    alignItems: 'center', justifyContent: 'center',
  },
});
