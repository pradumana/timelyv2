// Timely design system tokens — single source of truth for every screen.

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
  field: 10,
  pill:   999,
} as const;

export const spacing = {
  h: 16, // horizontal screen padding
  v: 12, // vertical block padding
} as const;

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
