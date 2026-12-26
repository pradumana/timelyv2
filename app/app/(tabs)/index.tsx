/**
 * Dashboard — today's sessions.
 *
 * Responsive: all fixed px values replaced with fs()/ms() so the layout
 * works from 320px phones to tablets.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, StyleSheet, Text, View,
} from 'react-native';
import { FlashList } from '@shopify/flash-list';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import type { BatchDto } from '../../src/api/types';
import { loadCached, refreshReference } from '../../src/sync/reference';
import { todayPunchStates, getSessionStart } from '../../src/db/outbox';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { useSession } from '../../src/auth/useSession';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';
import { GRACE_MINUTES } from '../../src/features/attendance/punch';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import SkeletonLoader from '../../src/components/SkeletonLoader';
import Toast from '../../src/components/Toast';

interface BatchCard {
  batch: BatchDto;
  totalEnrolled: number;
  presentCount: number;
  leftCount: number;
  sessionStart: string | null;
  sessionElapsedSecs: number | null;
  graceOpen: boolean;
  graceSecsLeft: number | null;
}

function fmtElapsedDash(secs: number): string {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h > 0) return `${h}h ${m}m running`;
  if (m > 0) return `${m}m running`;
  return `${secs}s running`;
}

// ── Animated pieces ───────────────────────────────────────────────────────────

function ProgressBar({ pct, color }: { pct: number; color: string }) {
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(progress, {
      toValue: Math.max(pct, 2) / 100,
      duration: 450,
      useNativeDriver: true,
    }).start();
  }, [pct, progress]);

  return (
    <View style={styles.progressTrack}>
      <Animated.View
        style={[
          styles.progressFill,
          { backgroundColor: color },
          { transform: [{ scaleX: progress }] },
        ]}
      />
    </View>
  );
}

function GracePill({ label }: { label: string }) {
  const scale = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.loop(
      Animated.sequence([
        Animated.timing(scale, { toValue: 1.07, duration: 550, useNativeDriver: true }),
        Animated.timing(scale, { toValue: 1,    duration: 550, useNativeDriver: true }),
      ])
    ).start();
  }, [scale]);

  return (
    <Animated.View style={[styles.gracePill, { transform: [{ scale }] }]}>
      <View style={styles.graceDot} />
      <Text style={styles.gracePillTxt} numberOfLines={1}>{label}</Text>
    </Animated.View>
  );
}

// ── Row ───────────────────────────────────────────────────────────────────────

const BatchCardRow = memo(function BatchCardRow({
  card, onPress,
}: {
  card: BatchCard;
  onPress: (batchId: string) => void;
}) {
  const pct    = card.totalEnrolled > 0 ? Math.round((card.presentCount / card.totalEnrolled) * 100) : 0;
  const pctClr = pct >= 75 ? colors.success : pct >= 50 ? colors.warning : colors.danger;

  const graceLabel =
    card.graceSecsLeft !== null
      ? `Grace ${Math.floor(card.graceSecsLeft / 60)}m ${card.graceSecsLeft % 60}s`
      : card.sessionStart
        ? 'Grace closed'
        : null;

  return (
    <AnimatedPressable
      style={styles.card}
      onPress={() => onPress(card.batch.id)}
      activeOpacity={0.9}
    >
      {/* Solid-color header band */}
      <View style={styles.cardAccentRow}>
        <View style={[styles.cardAccent, { backgroundColor: colors.primary }]} />
        <View style={[styles.cardAccent, { backgroundColor: pctClr }]} />
        <View style={[styles.cardAccent, { backgroundColor: colors.primarySoft }]} />
      </View>

      <View style={styles.cardHeader}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.cardTitle} numberOfLines={2}>{card.batch.name}</Text>
          <Text style={styles.cardCode}>{card.batch.code}</Text>
        </View>
        {card.graceSecsLeft !== null
          ? <GracePill label={graceLabel ?? ''} />
          : graceLabel
            ? (
              <View style={styles.graceClosedPill}>
                <Text style={styles.graceClosedTxt} numberOfLines={1}>{graceLabel}</Text>
              </View>
            )
            : null}
      </View>

      <ProgressBar pct={pct} color={pctClr} />

      <View style={styles.statsRow}>
        {[
          { label: 'Enrolled', value: card.totalEnrolled,                    color: colors.textSoft },
          { label: 'Present',  value: card.presentCount,                     color: colors.primary },
          { label: 'Absent',   value: card.totalEnrolled - card.presentCount, color: colors.danger },
          { label: 'Left',     value: card.leftCount,                         color: colors.neutral },
        ].map(({ label, value, color }) => (
          <View key={label} style={styles.chip}>
            <Text style={[styles.chipVal, { color }]}>{value}</Text>
            <Text style={styles.chipLbl}>{label}</Text>
          </View>
        ))}
      </View>

      <View style={styles.cardFooter}>
        <Text style={styles.sessionStatus} numberOfLines={1}>
          {card.sessionStart
            ? `Started ${formatIst(card.sessionStart)}${card.sessionElapsedSecs != null ? `  ·  ${fmtElapsedDash(card.sessionElapsedSecs)}` : ''}`
            : 'Not started'}
        </Text>
        <View style={styles.tapHintRow}>
          <Text style={styles.tapHint}>Tap to mark</Text>
          <Ionicons name="arrow-forward" size={ms(12)} color={colors.primary} />
        </View>
      </View>
    </AnimatedPressable>
  );
});

// ── Screen ────────────────────────────────────────────────────────────────────

export default function DashboardScreen() {
  const router  = useRouter();
  const { state } = useSession();

  const [cards,   setCards]   = useState<BatchCard[]>([]);
  const [busy,    setBusy]    = useState(false);
  const [notice,  setNotice]  = useState<{ text: string; ok: boolean } | null>(null);
  const [nowMs,   setNowMs]   = useState(Date.now());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { pending, triggerSync, syncEpoch } = useSyncStatus();

  const headerOpacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(headerOpacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [headerOpacity]);

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);

  const assignedBatchIds = useMemo((): Set<string> | null => {
    const ids = state.user?.assignedBatchIds;
    return ids == null ? null : new Set(ids);
  }, [state.user]);

  function flash(text: string, ok = true) {
    setNotice({ text, ok });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  const buildCards = useCallback(async () => {
    const cached = await loadCached();
    const today  = istDayKey(utcNowIso());
    const visible = assignedBatchIds === null
      ? cached.batches
      : cached.batches.filter((b) => assignedBatchIds.has(b.id));

    const result: BatchCard[] = [];
    for (const batch of visible) {
      const allMembers    = cached.members.filter((m) => m.batchId === batch.id);
      const activeMembers = allMembers.filter((m) => !m.status || m.status === 'active');
      const memberIds     = activeMembers.map((m) => m.id);
      const [states, sessionStart] = await Promise.all([
        memberIds.length ? todayPunchStates(memberIds, today) : Promise.resolve(new Map()),
        getSessionStart(batch.id, today),
      ]);
      let presentCount = 0, leftCount = 0;
      for (const s of states.values()) {
        if (s.punchedIn && !s.anyPunchOut) presentCount++;
        if (s.punchedOut) leftCount++;
      }
      const graceMs            = GRACE_MINUTES * 60_000;
      const elapsed            = sessionStart ? Date.now() - new Date(sessionStart).getTime() : null;
      const graceOpen          = elapsed !== null && elapsed < graceMs;
      const graceSecsLeft      = graceOpen ? Math.ceil((graceMs - elapsed!) / 1_000) : null;
      const sessionElapsedSecs = elapsed !== null ? Math.floor(elapsed / 1_000) : null;
      result.push({
        batch,
        totalEnrolled: activeMembers.length,
        presentCount,
        leftCount,
        sessionStart,
        sessionElapsedSecs,
        graceOpen,
        graceSecsLeft,
      });
    }
    setCards(result);
  }, [assignedBatchIds]);

  const reload = useCallback(async () => {
    setBusy(true);
    try {
      await buildCards();
      try { await refreshReference(); await buildCards(); }
      catch { flash('Showing cached data — could not reach server.', false); }
    } finally { setBusy(false); }
  }, [buildCards]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Re-build cards whenever the outbox changes (punch recorded or synced).
  // syncEpoch is bumped by SyncContext after every pendingCount change.
  // Skip epoch=0 (initial mount) since reload() already handles that.
  const isFirstEpoch = useRef(true);
  useEffect(() => {
    if (isFirstEpoch.current) { isFirstEpoch.current = false; return; }
    void buildCards();
  }, [syncEpoch]); // eslint-disable-line react-hooks/exhaustive-deps

  const liveCards = useMemo(() => cards.map((c) => {
    if (!c.sessionStart) return c;
    const elapsed       = nowMs - new Date(c.sessionStart).getTime();
    const graceOpen     = elapsed < GRACE_MINUTES * 60_000;
    const graceSecsLeft = graceOpen ? Math.ceil((GRACE_MINUTES * 60_000 - elapsed) / 1_000) : null;
    const effectivelyEnded = c.leftCount > 0 && c.leftCount >= c.totalEnrolled;
    return {
      ...c,
      sessionElapsedSecs: Math.floor(elapsed / 1_000),
      graceOpen: effectivelyEnded ? false : graceOpen,
      graceSecsLeft: effectivelyEnded ? null : graceSecsLeft,
    };
  }), [cards, nowMs]);

  const openBatch = useCallback(
    (batchId: string) => { router.push(`/session/${batchId}` as never); },
    [router],
  );

  const renderCard = useCallback(
    ({ item }: { item: BatchCard }) => <BatchCardRow card={item} onPress={openBatch} />,
    [openBatch],
  );

  const dateLabel = useMemo(() => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date()), []);

  const header = (
    <Animated.View style={[{ backgroundColor: colors.bg }, { opacity: headerOpacity }]}>
      {assignedBatchIds !== null && assignedBatchIds.size === 0 && (
        <View style={styles.warnBanner}>
          <Text style={styles.warnText}>No batch assigned — contact your admin.</Text>
        </View>
      )}
      <Text style={styles.sectionLabel}>Today&apos;s Sessions · {dateLabel}</Text>
    </Animated.View>
  );

  return (
    <View style={styles.root}>
      <FlashList
        data={liveCards}
        renderItem={renderCard}
        keyExtractor={(item: BatchCard) => item.batch.id}
        getItemType={() => 'card'}
        ListHeaderComponent={header}
        ListEmptyComponent={
          busy
            ? <SkeletonLoader rows={4} style={{ paddingTop: spacing.v }} />
            : <Text style={styles.empty}>No batches assigned.</Text>
        }
        contentContainerStyle={{ paddingBottom: ms(32) }}
        onRefresh={reload}
        refreshing={busy}
      />
      <Toast message={notice?.text ?? null} type={notice && !notice.ok ? 'warn' : 'ok'} />
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root:         { flex: 1, backgroundColor: colors.bg },
  warnBanner:   {
    backgroundColor: colors.warningSoft,
    marginHorizontal: spacing.h,
    borderRadius: radius.button,
    padding: ms(10),
    marginBottom: ms(4),
  },
  warnText:     { color: '#92400e', fontSize: fs(13), textAlign: 'center' },
  sectionLabel: {
    fontSize: fs(12),
    fontWeight: weight.heading,
    color: colors.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
    paddingHorizontal: spacing.h,
    paddingTop: spacing.v,
    paddingBottom: ms(8),
  },

  card:         {
    backgroundColor: colors.card,
    marginHorizontal: spacing.h,
    marginBottom: spacing.v,
    borderRadius: radius.card,
    ...shadow.card,
    overflow: 'hidden',
  },
  cardAccentRow:{ flexDirection: 'row', height: ms(5) },
  cardAccent:   { flex: 1 },
  cardHeader:   {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingHorizontal: spacing.h,
    paddingTop: spacing.v,
    marginBottom: ms(10),
  },
  cardTitle:    { fontSize: fs(15), fontWeight: weight.heading, color: colors.text, flexShrink: 1 },
  cardCode:     { fontSize: fs(12), color: colors.textMuted, marginTop: ms(2), fontWeight: weight.body },

  gracePill:       {
    flexDirection: 'row', alignItems: 'center', gap: ms(5),
    borderRadius: radius.pill,
    backgroundColor: colors.success,
    paddingHorizontal: ms(8), paddingVertical: ms(5),
    marginLeft: ms(8), flexShrink: 0,
  },
  graceDot:        { width: ms(6), height: ms(6), borderRadius: ms(3), backgroundColor: '#ffffff' },
  gracePillTxt:    { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(11) },
  graceClosedPill: {
    borderRadius: radius.pill,
    backgroundColor: colors.neutralSoft,
    paddingHorizontal: ms(8), paddingVertical: ms(5),
    marginLeft: ms(8), flexShrink: 0,
  },
  graceClosedTxt:  { color: colors.textMuted, fontWeight: weight.label, fontSize: fs(11) },

  progressTrack:{ height: ms(6), backgroundColor: colors.track, borderRadius: ms(3), marginBottom: spacing.v, marginHorizontal: spacing.h, overflow: 'hidden' },
  progressFill: { height: ms(6), borderRadius: ms(3), width: '100%', transformOrigin: 'left' },

  statsRow:     { flexDirection: 'row', paddingHorizontal: spacing.h, marginBottom: spacing.v },
  chip:         { flex: 1, alignItems: 'center' },
  chipVal:      { fontSize: fs(19), fontWeight: weight.number },
  chipLbl:      { fontSize: fs(10), color: colors.textMuted, marginTop: ms(1), fontWeight: weight.label },

  cardFooter:   {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    borderTopWidth: 1, borderTopColor: colors.bg,
    paddingTop: ms(8), paddingBottom: spacing.v, paddingHorizontal: spacing.h,
  },
  sessionStatus:{ fontSize: fs(12), color: colors.textMuted, flexShrink: 1 },
  tapHint:      { fontSize: fs(12), color: colors.primary, fontWeight: weight.label },
  tapHintRow:   { flexDirection: 'row', alignItems: 'center', gap: ms(3), flexShrink: 0 },

  empty:        {
    color: colors.textFaint, textAlign: 'center',
    marginTop: ms(48), fontSize: fs(15), paddingHorizontal: spacing.h,
  },
});
