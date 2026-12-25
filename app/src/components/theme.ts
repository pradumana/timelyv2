// Timely design system tokens — single source of truth for every screen.

import { Dimensions, PixelRatio } from 'react-native';

// ── Responsive scaling ───────────────────────────────────────────────────────
// Portrait-locked app so module-load dimensions are stable.
// widthScale: 320px phones → 0.85×, baseline 375px → 1×, tablets cap at 1.25×.
// fontScale: honours the OS accessibility font setting, capped at 1.3× so it
//   doesn't double-scale on wide tablets that also have "Large" text enabled.
const BASE_WIDTH  = 375;
const windowWidth = Dimensions.get('window').width;
const widthScale  = Math.min(Math.max(windowWidth / BASE_WIDTH, 0.85), 1.25);
const fontScale   = Math.min(Math.max(PixelRatio.getFontScale(), 0.9), 1.3);
const uiScale     = Math.min(Math.max(widthScale, 0.9), 1.2);

/** Responsive font size — scales with device width and the OS font setting. */
export function fs(base: number): number {
  return Math.round(PixelRatio.roundToNearestPixel(base * widthScale * fontScale));
}

/** Responsive UI dimension (paddings, avatars, touch targets). */
export function ms(base: number): number {
  return Math.round(PixelRatio.roundToNearestPixel(base * uiScale));
}

export const colors = {
  primary:      '#2563eb',
  primarySoft:  '#dbeafe',
  success:      '#059669',
  successSoft:  '#d1fae5',
  danger:       '#dc2626',
  dangerSoft:   '#fee2e2',
  warning:      '#d97706',
  warningSoft:  '#fef3c7',
  neutral:      '#6b7280',
  neutralSoft:  '#f3f4f6',
  bg:           '#f8fafc',
  card:         '#ffffff',
  text:         '#111827',
  textSoft:     '#374151',
  textMuted:    '#6b7280',
  textFaint:    '#9ca3af',
  border:       '#e5e7eb',
  track:        '#e5e7eb',
} as const;

export const radius = {
  card:   12,
  button: 8,
  field:  10,
  pill:   999,
} as const;

export const spacing = {
  h: ms(16), // horizontal screen padding
  v: ms(12), // vertical block padding
};

export const shadow = {
  card: {
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 2,
  },
  pill: {
    shadowColor: '#0f172a',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 3,
    elevation: 1,
  },
} as const;

/** fontWeight tokens: 800 numbers, 700 headings, 600 labels, 400 body. */
export const weight = { number: '800', heading: '700', label: '600', body: '400' } as const;
