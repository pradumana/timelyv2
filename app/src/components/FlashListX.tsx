/**
 * Loosely typed FlashList alias.
 *
 * FlashList v2 removed `estimatedItemSize` from its prop typings (items are
 * auto-measured now) but still accepts legacy prop names like
 * `stickyHeaderIndices` at runtime. Screens keep passing them — harmless for
 * v2, forward-compatible if the prop returns — so this alias only relaxes
 * prop typing, not behavior.
 */

import type { ComponentType } from 'react';
import { FlashList } from '@shopify/flash-list';

export const FlashListX = FlashList as unknown as ComponentType<Record<string, unknown>>;
