/**
 * Dashboard — today's sessions.
 *
 * Visual layer only: data flow (cached reference → local outbox punch states)
 * is unchanged. Lists render through FlashList; every row is memoized so a
 * 10k-member tenant only re-renders the cards whose numbers changed.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, RefreshControl, StyleSheet, Text, View,
} from 'react-native';
import { useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import { FlashListX as FlashList } from '../../src/components/FlashListX';
import Animated, {
  Easing, FadeIn, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import type { BatchDto } from '../../src/api/types';
import { loadCached, refreshReference } from '../../src/sync/reference';
import { pendingCount, todayPunchStates, getSessionStart } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { useSession } from '../../src/auth/useSession';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';
import { GRACE_MINUTES } from '../../src/features/attendance/punch';
import { colors, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import SkeletonLoader from '../../src/components/SkeletonLoader';
import Toast from '../../src/components/Toast';

interface BatchCard {
  batch: BatchDto;
  totalEnrolled: number; // ALL members (active + inactive + dropout)
  presentCount: number;
  leftCount: number;
  sessionStart: string | null;
  graceOpen: boolean;
  graceSecsLeft: number | null;
}

// ── Animated pieces ───────────────────────────────────────────────────────────

/** Attendance progress bar — fills with a spring-driven scaleX sweep. */
function ProgressBar({ pct, color }: { pct: number; color: string }) {
  const progress = useSharedValue(0);

  useEffect(() => {
    progress.value = withTiming(Math.max(pct, 0.02) / 100, { duration: 450, easing: Easing.out(Easing.quad) });
  }, [pct, progress]);

  const fillStyle = useAnimatedStyle(() => ({
    transform: [{ scaleX: progress.value }],
  }));

  return (
    <View style={styles.progressTrack}>
      <Animated.View
        style={[styles.progressFill, { backgroundColor: color }, fillStyle]}
      />
    </View>
  );
}

/** Pulsing green grace pill — heartbeat while the grace window is open. */
function GracePill({ label }: { label: string }) {
  const pulse = useSharedValue(1);

  useEffect(() => {
    pulse.value = withRepeat(
      withSequence(
        withTiming(1.07, { duration: 550, easing: Easing.inOut(Easing.quad) }),
        withTiming(1,    { duration: 550, easing: Easing.inOut(Easing.quad) }),
      ),
      -1,
      false,
    );
  }, [pulse]);

  const pulseStyle = useAnimatedStyle(() => ({ transform: [{ scale: pulse.value }] }));

  return (
    <Animated.View style={[styles.gracePill, pulseStyle]}>
      <View style={styles.graceDot} />
      <Text style={styles.gracePillTxt}>{label}</Text>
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
      {/* Solid-color header band — reads like a gradient accent on the card */}
      <View style={styles.cardAccentRow}>
        <View style={[styles.cardAccent, { backgroundColor: colors.primary }]} />
        <View style={[styles.cardAccent, { backgroundColor: pctClr }]} />
        <View style={[styles.cardAccent, { backgroundColor: colors.primarySoft }]} />
      </View>

      <View style={styles.cardHeader}>
        <View style={{ flex: 1 }}>
          <Text style={styles.cardTitle}>{card.batch.name}</Text>
          <Text style={styles.cardCode}>{card.batch.code}</Text>
        </View>
        {card.graceSecsLeft !== null
          ? <GracePill label={graceLabel ?? ''} />
          : graceLabel
            ? <View style={styles.graceClosedPill}><Text style={styles.graceClosedTxt}>{graceLabel}</Text></View>
            : null}
      </View>

      <ProgressBar pct={pct} color={pctClr} />

      <View style={styles.statsRow}>
        {[
          { label: 'Enrolled', value: card.totalEnrolled,                     color: colors.textSoft },
          { label: 'Present',  value: card.presentCount,                      color: colors.primary },
          { label: 'Absent',   value: card.totalEnrolled - card.presentCount,  color: colors.danger },
          { label: 'Left',     value: card.leftCount,                          color: colors.neutral },
        ].map(({ label, value, color }) => (
          <View key={label} style={styles.chip}>
            <Text style={[styles.chipVal, { color }]}>{value}</Text>
            <Text style={styles.chipLbl}>{label}</Text>
          </View>
        ))}
      </View>

      <View style={styles.cardFooter}>
        <Text style={styles.sessionStatus}>
          {card.sessionStart ? `Started ${formatIst(card.sessionStart)}` : 'Not started'}
        </Text>
        <Text style={styles.tapHint}>Tap to mark →</Text>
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
  const [syncing, setSyncing] = useState(false);
  const [pending, setPending] = useState(0);
  const [online,  setOnline]  = useState(true);
  const [notice,  setNotice]  = useState<{ text: string; ok: boolean } | null>(null);
  const [nowMs,   setNowMs]   = useState(Date.now());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { const id = setInterval(() => setNowMs(Date.now()), 1_000); return () => clearInterval(id); }, []);
  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) =>
      setOnline(s.isConnected === true && s.isInternetReachable !== false));
    return unsub;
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
      // Count ALL members (including dropout/transferred) — they can be marked
      const allMembers = cached.members.filter((m) => m.batchId === batch.id);
      const memberIds  = allMembers.map((m) => m.id);
      const [states, sessionStart] = await Promise.all([
        memberIds.length ? todayPunchStates(memberIds, today) : Promise.resolve(new Map()),
        getSessionStart(batch.id, today),
      ]);
      let presentCount = 0, leftCount = 0;
      for (const s of states.values()) {
        if (s.punchedIn && !s.anyPunchOut) presentCount++;  // checked in, not left
        if (s.punchedOut) leftCount++;                       // genuinely left
      }
      const graceMs      = GRACE_MINUTES * 60_000;
      const elapsed      = sessionStart ? Date.now() - new Date(sessionStart).getTime() : null;
      const graceOpen    = elapsed !== null && elapsed < graceMs;
      const graceSecsLeft = graceOpen ? Math.ceil((graceMs - elapsed!) / 1_000) : null;
      result.push({ batch, totalEnrolled: allMembers.length, presentCount, leftCount, sessionStart, graceOpen, graceSecsLeft });
    }
    setCards(result);
    setPending(await pendingCount());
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

  // Live grace countdown without SQLite reads
  const liveCards = useMemo(() => cards.map((c) => {
    if (!c.sessionStart) return c;
    const elapsed      = nowMs - new Date(c.sessionStart).getTime();
    const graceOpen    = elapsed < GRACE_MINUTES * 60_000;
    const graceSecsLeft = graceOpen ? Math.ceil((GRACE_MINUTES * 60_000 - elapsed) / 1_000) : null;
    return { ...c, graceOpen, graceSecsLeft };
  }), [cards, nowMs]);

  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      setPending(await pendingCount());
      await buildCards(); // refresh present counts
      flash(
        r.uploaded > 0
          ? `Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry`
            : 'Already up to date',
        r.failed === 0,
      );
    } catch {
      flash('Sync error — will retry automatically', false);
    } finally {
      setSyncing(false);
    }
  }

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
    <Animated.View entering={FadeIn.duration(180)} style={{ backgroundColor: colors.bg }}>
      {/* Status bar */}
      <View style={styles.statusRow}>
        {!online && <View style={styles.offlineDot} />}
        <View style={[styles.pendingPill, pending > 0 && styles.pendingPillWarn]}>
          <Text style={[styles.pendingTxt, pending > 0 && styles.pendingWarn]}>
            {pending > 0 ? `${pending} pending sync` : '✓ All synced'}
          </Text>
        </View>
        <View style={{ flex: 1 }} />
        <AnimatedPressable
          onPress={() => void syncNow()}
          disabled={syncing}
          scaleTo={0.96}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <View style={styles.syncBtn}>
            {syncing
              ? <ActivityIndicator size="small" color={colors.primary} />
              : <Text style={styles.syncTxt}>Sync now</Text>}
          </View>
        </AnimatedPressable>
      </View>

      {!online && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineText}>Offline — attendance saved, will sync when connected</Text>
        </View>
      )}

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
        estimatedItemSize={176}
        ListHeaderComponent={header}
        ListEmptyComponent={
          busy
            ? <SkeletonLoader rows={4} style={{ paddingTop: spacing.v }} />
            : <Text style={styles.empty}>No batches assigned.</Text>
        }
        contentContainerStyle={{ paddingBottom: 32 }}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} tintColor={colors.primary} />}
      />
      <Toast message={notice?.text ?? null} type={notice && !notice.ok ? 'warn' : 'ok'} />
    </View>
  );
}

// ── Styles ────────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  statusRow:   { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: spacing.h, paddingTop: spacing.v, paddingBottom: 4 },
  offlineDot:  { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.danger },
  pendingPill:   { borderRadius: radius.pill, backgroundColor: colors.successSoft, paddingHorizontal: 10, paddingVertical: 4 },
  pendingPillWarn:{ backgroundColor: colors.warningSoft },
  pendingTxt:    { color: colors.success, fontWeight: weight.label, fontSize: 12 },
  pendingWarn:   { color: '#b45309' },
  syncBtn:     { borderRadius: radius.button, backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border, paddingHorizontal: 12, paddingVertical: 6, minWidth: 76, alignItems: 'center' },
  syncTxt:     { color: colors.primary, fontWeight: weight.label, fontSize: 13 },

  offlineBanner: { backgroundColor: '#1f2937', marginHorizontal: spacing.h, borderRadius: radius.button, padding: 8, marginBottom: 4 },
  offlineText: { color: '#ffffff', fontSize: 12, textAlign: 'center' },
  warnBanner:  { backgroundColor: colors.warningSoft, marginHorizontal: spacing.h, borderRadius: radius.button, padding: 10, marginBottom: 4 },
  warnText:    { color: '#92400e', fontSize: 13, textAlign: 'center' },
  sectionLabel:{ fontSize: 12, fontWeight: weight.heading, color: colors.textMuted, textTransform: 'uppercase', letterSpacing: 0.5, paddingHorizontal: spacing.h, paddingTop: spacing.v, paddingBottom: 8 },

  card:        { backgroundColor: colors.card, marginHorizontal: spacing.h, marginBottom: spacing.v, borderRadius: radius.card, ...shadow.card, overflow: 'hidden' },
  cardAccentRow: { flexDirection: 'row', height: 5 },
  cardAccent: { flex: 1 },
  cardHeader:  { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: spacing.h, paddingTop: spacing.v, marginBottom: 10 },
  cardTitle:   { fontSize: 16, fontWeight: weight.heading, color: colors.text, flexWrap: 'wrap' },
  cardCode:    { fontSize: 12, color: colors.textMuted, marginTop: 2, fontWeight: weight.body },

  gracePill:      { flexDirection: 'row', alignItems: 'center', gap: 5, borderRadius: radius.pill, backgroundColor: colors.success, paddingHorizontal: 10, paddingVertical: 5, marginLeft: 8 },
  graceDot:       { width: 6, height: 6, borderRadius: 3, backgroundColor: '#ffffff' },
  gracePillTxt:   { color: '#ffffff', fontWeight: weight.heading, fontSize: 11 },
  graceClosedPill:{ borderRadius: radius.pill, backgroundColor: colors.neutralSoft, paddingHorizontal: 10, paddingVertical: 5, marginLeft: 8 },
  graceClosedTxt: { color: colors.textMuted, fontWeight: weight.label, fontSize: 11 },

  progressTrack: { height: 6, backgroundColor: colors.track, borderRadius: 3, marginBottom: spacing.v, marginHorizontal: spacing.h, overflow: 'hidden' },
  progressFill:  { height: 6, borderRadius: 3, width: '100%', transformOrigin: 'left' },

  statsRow:    { flexDirection: 'row', paddingHorizontal: spacing.h, marginBottom: spacing.v },
  chip:        { flex: 1, alignItems: 'center' },
  chipVal:     { fontSize: 20, fontWeight: weight.number },
  chipLbl:     { fontSize: 11, color: colors.textMuted, marginTop: 1, fontWeight: weight.label },

  cardFooter:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderTopWidth: 1, borderTopColor: colors.bg, paddingTop: 8, paddingBottom: spacing.v, paddingHorizontal: spacing.h },
  sessionStatus: { fontSize: 12, color: colors.textMuted },
  tapHint:     { fontSize: 12, color: colors.primary, fontWeight: weight.label },

  empty:       { color: colors.textFaint, textAlign: 'center', marginTop: 48, fontSize: 15, paddingHorizontal: spacing.h },
});
