/**
 * FlashListX — re-exports React Native's FlatList so callers that previously
 * imported FlashListX continue to compile without changes to their import line.
 * The `estimatedItemSize` prop is intentionally ignored (not a FlatList prop).
 */

import type { ComponentType } from 'react';
import { FlatList } from 'react-native';

export const FlashListX = FlatList as unknown as ComponentType<Record<string, unknown>>;
