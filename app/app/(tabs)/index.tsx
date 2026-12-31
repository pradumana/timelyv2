import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, FlatList, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import type { BatchDto } from '../../src/api/types';
import { getCachedReference, isMirrorReady, loadCached, fullSync, subscribeReference } from '../../src/sync/reference';
import {
  reloadAttendanceMirror, getAttendanceMirror, subscribeAttendance,
  computeAttendanceCounts, type MemberPunchState, type BatchSessionState,
} from '../../src/db/outbox';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { useSession } from '../../src/auth/useSession';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import {
  fmtClockCountdown, fmtDuration, scheduleLabel, sessionClock,
} from '../../src/lib/sessionClock';
import { colors, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import SkeletonLoader from '../../src/components/SkeletonLoader';

// ─── Types ────────────────────────────────────────────────────────────────────
interface BatchCard {
  batch: BatchDto;
  totalActive: number;
  presentCount: number;
  dropoutPresentCount: number;
  sessionStart: string | null;
  sessionEnd: string | null;
  graceOpen: boolean;
  graceSecsLeft: number | null;
  elapsedSecs: number | null;
  remainingSecs: number | null;
  overrunning: boolean;
  noTimetable: boolean;
  schedLine: string | null;
  schedStartsAt: string | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function fmtRemaining(secs: number): string {
  return fmtClockCountdown(secs);
}

// ─── Cached formatters ────────────────────────────────────────────────────────
const FMT_TIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
});
const FMT_DATE_TIME = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
});
const FMT_DATE_SHORT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short',
});

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  return FMT_TIME.format(new Date(iso));
}

/** Format IST time only, with optional date if not today. */
function fmtSessionStart(isoUtc: string): string {
  const d = new Date(isoUtc);
  const todayStr  = FMT_DATE_TIME.format(new Date());
  const sessionDateStr = FMT_DATE_TIME.format(d);
  const timeStr = FMT_TIME.format(d);
  if (sessionDateStr === todayStr) return `Started ${timeStr}`;
  const dateLabel = FMT_DATE_SHORT.format(d);
  return `Started ${timeStr}, ${dateLabel}`;
}

// ─── Animated progress bar ────────────────────────────────────────────────────
function ProgressBar({ pct, color, empty }: { pct: number; color: string; empty?: boolean }) {
  const anim = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    // If 0 students enrolled, show a flat grey track — no fill at all.
    Animated.timing(anim, {
      toValue: empty ? 0 : Math.max(pct / 100, 0),
      duration: 450,
      useNativeDriver: true,
    }).start();
  }, [pct, anim, empty]);
  return (
    <View style={s.progressTrack}>
      {!empty && (
        <Animated.View style={[s.progressFill, { backgroundColor: color, transform: [{ scaleX: anim }] }]} />
      )}
    </View>
  );
}

// ─── Batch card row (memoized) ────────────────────────────────────────────────
const BatchCardRow = memo(function BatchCardRow({
  card, onPress,
}: { card: BatchCard; onPress: (id: string) => void }) {
  const noStudents = card.totalActive === 0;
  const pct    = !noStudents ? Math.round((card.presentCount / card.totalActive) * 100) : 0;
  const pctClr = pct >= 75 ? colors.success : pct >= 50 ? colors.warning : colors.danger;

  // absent = enrolled - present (a student is present if they have an In mark, with or without Out)
  const absentCount = card.totalActive - card.presentCount;

  const sessionEnded = card.sessionEnd !== null;

  // Single state badge — one of: Not started / Grace / Live / Overrunning / Ended
  function stateBadge() {
    if (sessionEnded) return { label: 'Ended', bg: colors.neutralSoft, fg: colors.textMuted };
    if (card.overrunning) return { label: 'Overrunning', bg: colors.dangerSoft, fg: colors.danger };
    if (card.graceSecsLeft !== null) {
      const m = Math.floor(card.graceSecsLeft / 60);
      const s = card.graceSecsLeft % 60;
      return { label: `Grace ${m}m ${s}s`, bg: colors.successSoft, fg: colors.success };
    }
    if (card.sessionStart) return { label: 'Live', bg: colors.dangerSoft, fg: colors.danger };
    return { label: 'Not started', bg: colors.warningSoft, fg: colors.warning };
  }

  const badge = stateBadge();

  // Present label: "3" for active only, "3 (+1 dropout)" when a dropout is present
  const presentLabel = card.dropoutPresentCount > 0
    ? `${card.presentCount} (+${card.dropoutPresentCount} dropout)`
    : String(card.presentCount);

  return (
    <AnimatedPressable style={s.card} onPress={() => onPress(card.batch.id)} scaleTo={0.98}>
      {/* Header */}
      <View style={s.cardHead}>
        <View style={{ flex: 1 }}>
          <Text style={s.cardTitle} numberOfLines={2}>{card.batch.name}</Text>
          <Text style={s.cardCode}>{card.batch.code}</Text>
          {card.schedLine && (
            <Text style={s.cardSchedule} numberOfLines={1}>Scheduled {card.schedLine} IST</Text>
          )}
        </View>
        <View style={[s.stateBadge, { backgroundColor: badge.bg }]}>
          {badge.label === 'Live' && <View style={[s.liveDot, { backgroundColor: badge.fg }]} />}
          <Text style={[s.stateBadgeTxt, { color: badge.fg }]}>{badge.label}</Text>
        </View>
      </View>

      {/* Progress */}
      {noStudents
        ? <Text style={s.noStudentsTxt}>No students enrolled</Text>
        : <ProgressBar pct={pct} color={pctClr} />
      }

      {/* Stats */}
      {!noStudents && (
        <View style={s.statsRow}>
          <View style={s.chip}>
            <Text style={[s.chipVal, { color: colors.textSoft }]} numberOfLines={1}>{String(card.totalActive)}</Text>
            <Text style={s.chipLbl}>Enrolled</Text>
          </View>
          <View style={s.chip}>
            <Text style={{ fontSize: 20, fontWeight: '700', color: '#059669' }} numberOfLines={1}>
              {card.presentCount}
              {card.dropoutPresentCount > 0 && (
                <Text style={{ fontSize: 11, fontWeight: '500' }}> +{card.dropoutPresentCount} dropout</Text>
              )}
            </Text>
            <Text style={s.chipLbl}>Present</Text>
          </View>
          <View style={s.chip}>
            <Text style={[s.chipVal, { color: colors.danger }]} numberOfLines={1}>{String(absentCount)}</Text>
            <Text style={s.chipLbl}>Absent</Text>
          </View>
        </View>
      )}

      {/* Footer */}
      <View style={s.cardFoot}>
        <Text style={s.sessionTxt} numberOfLines={1}>
          {card.sessionStart
            ? sessionEnded
              ? `Started ${fmtSessionStart(card.sessionStart)} · ${card.elapsedSecs != null ? fmtDuration(card.elapsedSecs) : ''} total`
              : card.remainingSecs != null
                ? card.overrunning
                  ? `Started ${fmtSessionStart(card.sessionStart)} · 00:00 remaining`
                  : `Started ${fmtSessionStart(card.sessionStart)} · ${fmtRemaining(card.remainingSecs)} remaining`
                : card.noTimetable
                  ? `Started ${fmtSessionStart(card.sessionStart)} · ${card.elapsedSecs != null ? fmtDuration(card.elapsedSecs) : ''} elapsed · no end time set`
                  : `Started ${fmtSessionStart(card.sessionStart)}`
            : card.schedStartsAt
              ? `Starts at ${card.schedStartsAt} — tap to begin`
              : noStudents
                ? 'No students enrolled'
                : 'Not started — tap to begin'}
        </Text>
        {sessionEnded
          ? <Text style={s.endedHint}>View Attendance →</Text>
          : !noStudents
            ? <Text style={s.tapHint}>Mark Attendance</Text>
            : null}
      </View>
    </AnimatedPressable>
  );
});

// ─── Screen ───────────────────────────────────────────────────────────────────
export default function DashboardScreen() {
  const router  = useRouter();
  const { state } = useSession();
  const { syncEpoch } = useSyncStatus();

  const [busy,   setBusy]   = useState(false);
  const [online, setOnline] = useState(true);

  // ── Subscribe to in-memory mirrors — re-render when either updates ─────────
  const [, forceRef]  = useState(0);
  const [, forceAttn] = useState(0);
  useEffect(() => {
    if (!isMirrorReady()) { void loadCached(); }
    const u1 = subscribeReference(() => forceRef(n => n + 1));
    const u2 = subscribeAttendance(() => forceAttn(n => n + 1));
    return () => { u1(); u2(); };
  }, []);

  const today = useMemo(() => istDayKey(utcNowIso()), []); // stable for the day

  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) => setOnline(s.isConnected === true && s.isInternetReachable !== false));
    return unsub;
  }, []);

  const assignedIds = useMemo((): Set<string> | null => {
    const ids = state.user?.assignedBatchIds;
    return ids == null ? null : new Set(ids);
  }, [state.user]);

  // ── Synchronous card derivation — reads from both mirrors, 0ms ────────────
  const { batches: allBatches, members: allMembers } = getCachedReference();
  const { punchStates, sessionStates } = getAttendanceMirror(today);

  const visible = useMemo(
    () => assignedIds === null ? allBatches : allBatches.filter((b) => assignedIds.has(b.id)),
    [allBatches, assignedIds],
  );

  const cards = useMemo(() => {
    const result: BatchCard[] = [];
    for (const batch of visible) {
      const active   = allMembers.filter((m) => m.batchId === batch.id && (!m.status || m.status === 'active'));
      const dropouts = allMembers.filter((m) => m.batchId === batch.id && m.status === 'dropout');
      const ss = sessionStates.get(batch.id);
      const clock = sessionClock({
        scheduledStart: batch.scheduledStartTime ?? null,
        scheduledEnd: batch.scheduledEndTime ?? null,
        scheduledStartUtc: ss?.scheduledStartUtc ?? null,
        scheduledEndUtc: ss?.scheduledEndUtc ?? null,
        sessionStart: ss?.startedAt ?? null,
        sessionEnd: ss?.endedAt ?? null,
        istDay: today,
      });
      const { present: presentCount, dropoutPresent: dropoutPresentCount } =
        computeAttendanceCounts([...active, ...dropouts], punchStates);
      result.push({
        batch, totalActive: active.length, presentCount, dropoutPresentCount,
        sessionStart: ss?.startedAt ?? null,
        sessionEnd: ss?.endedAt ?? null,
        graceOpen: clock.phase === 'grace',
        graceSecsLeft: clock.graceSecsLeft,
        elapsedSecs: clock.elapsedSecs,
        remainingSecs: clock.remainingSecs,
        overrunning: clock.phase === 'overrunning',
        noTimetable: clock.noTimetable,
        schedLine: scheduleLabel(batch),
        schedStartsAt: batch.scheduledStartTime ?? null,
      });
    }
    return result;
  }, [visible, allMembers, sessionStates, punchStates, today]);

  // ── Background: reload attendance mirror from SQLite after marks/drains ────
  const reloadMirror = useCallback(async () => {
    const ref = getCachedReference();
    if (ref.members.length === 0) return;
    await reloadAttendanceMirror(
      ref.members.map((m) => m.id),
      ref.batches.map((b) => b.id),
      today,
    );
  }, [today]);

  // Initial mirror load
  useEffect(() => { void reloadMirror(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // After every drain
  useEffect(() => { void reloadMirror(); }, [syncEpoch, reloadMirror]);

  // ── Live countdown — only tick while a live session exists ────────────────
  const [tick, setTick] = useState(0);
  const hasLiveSession = cards.some((c) => c.sessionStart !== null && c.sessionEnd === null);
  useEffect(() => {
    if (!hasLiveSession) return;
    const id = setInterval(() => setTick(t => t + 1), 1_000);
    return () => clearInterval(id);
  }, [hasLiveSession]);

  // ── On focus: instant repaint from mirror + throttled background refresh ───
  const lastFocusRefreshRef = useRef(0);
  useFocusEffect(useCallback(() => {
    // Mirror is already up to date — render is instant.
    // Background: full server pull at most once per 60s.
    const now = Date.now();
    if (now - lastFocusRefreshRef.current > 60_000) {
      lastFocusRefreshRef.current = now;
      void fullSync().then(() => reloadMirror()).catch(() => undefined);
    }
  }, [reloadMirror]));

  // ── Pull-to-refresh ────────────────────────────────────────────────────────
  const reload = useCallback(async () => {
    setBusy(true);
    try { await fullSync(); await reloadMirror(); }
    catch { await reloadMirror(); }
    finally { setBusy(false); }
  }, [reloadMirror]);

  // ── Live cards (countdown without any DB call) ─────────────────────────────
  const liveCards = useMemo(() => cards.map((c) => {
    const batch = c.batch;
    const ss = sessionStates.get(batch.id);
    const clock = sessionClock({
      scheduledStart: batch.scheduledStartTime ?? null,
      scheduledEnd: batch.scheduledEndTime ?? null,
      scheduledStartUtc: ss?.scheduledStartUtc ?? null,
      scheduledEndUtc: ss?.scheduledEndUtc ?? null,
      sessionStart: c.sessionStart,
      sessionEnd: c.sessionEnd,
      istDay: today,
    });
    return {
      ...c,
      graceOpen: clock.phase === 'grace',
      graceSecsLeft: clock.graceSecsLeft,
      elapsedSecs: clock.elapsedSecs,
      remainingSecs: clock.remainingSecs,
      overrunning: clock.phase === 'overrunning',
      noTimetable: clock.noTimetable,
    };
  }), [cards, sessionStates, today, tick]);

  const openBatch  = useCallback((id: string) => router.push(`/session/${id}` as never), [router]);
  const renderCard = useCallback(({ item }: { item: BatchCard }) => <BatchCardRow card={item} onPress={openBatch} />, [openBatch]);
  const dateLabel  = useMemo(() => new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
  }).format(new Date()), []);

  return (
    <View style={s.root}>
      {!online && (
        <View style={s.offlineBanner}>
          <Text style={s.offlineTxt}>Offline — attendance saved locally</Text>
        </View>
      )}
      <FlatList
        data={liveCards}
        renderItem={renderCard}
        keyExtractor={(c) => c.batch.id}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} tintColor={colors.primary} />}
        ListHeaderComponent={
          <View>
            {assignedIds !== null && assignedIds.size === 0 && (
              <View style={s.warnBanner}><Text style={s.warnTxt}>No batch assigned — contact your admin.</Text></View>
            )}
            <Text style={s.sectionLbl}>Today's Sessions · {dateLabel}</Text>
          </View>
        }
        ListEmptyComponent={
          busy
            ? <SkeletonLoader rows={3} style={{ paddingTop: 8 }} />
            : !online && liveCards.length === 0
              ? (
                <View style={s.offlineEmpty}>
                  <Text style={s.offlineEmptyTitle}>No internet connection</Text>
                  <Text style={s.offlineEmptyHint}>Connect to load your batches and attendance</Text>
                </View>
              )
              : !isMirrorReady()
                ? <SkeletonLoader rows={3} style={{ paddingTop: 8 }} />
                : <Text style={s.empty}>No batches assigned.</Text>
        }
        contentContainerStyle={{ paddingBottom: 32 }}
        initialNumToRender={10}
        removeClippedSubviews
      />
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const s = StyleSheet.create({
  root:         { flex: 1, backgroundColor: colors.bg },
  offlineBanner:{ backgroundColor: '#1f2937', padding: 7 },
  offlineTxt:   { color: '#fff', fontSize: 12, textAlign: 'center' },
  warnBanner:   { backgroundColor: colors.warningSoft, marginHorizontal: spacing.h, borderRadius: radius.button, padding: 10, marginBottom: 4 },
  warnTxt:      { color: '#92400e', fontSize: 13, textAlign: 'center' },
  sectionLbl:   { fontSize: 11, fontWeight: weight.heading, color: colors.textMuted, textTransform: 'uppercase', letterSpacing: 0.5, paddingHorizontal: spacing.h, paddingTop: 12, paddingBottom: 8 },

  card:         { backgroundColor: colors.card, marginHorizontal: spacing.h, marginBottom: spacing.v, borderRadius: radius.card, ...shadow.card, overflow: 'hidden' },
  cardHead:     { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: spacing.h, paddingTop: spacing.v, marginBottom: 10 },
  cardTitle:    { fontSize: 15, fontWeight: weight.heading, color: colors.text, flexShrink: 1 },
  cardCode:     { fontSize: 12, color: colors.textMuted, marginTop: 2 },
  cardSchedule: { fontSize: 11, color: colors.textFaint, marginTop: 2 },

  // Single state badge (replaces grace/ended/closed pills)
  stateBadge:    { flexDirection: 'row', alignItems: 'center', gap: 4, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 4, marginLeft: 8, flexShrink: 0 },
  stateBadgeTxt: { fontWeight: weight.label, fontSize: 11 },
  liveDot:       { width: 6, height: 6, borderRadius: 3 },

  progressTrack:  { height: 6, backgroundColor: colors.border, marginHorizontal: spacing.h, borderRadius: 3, marginBottom: spacing.v, overflow: 'hidden' },
  progressFill:   { height: 6, borderRadius: 3, width: '100%', transformOrigin: 'left' },
  noStudentsTxt:  { fontSize: 12, color: colors.textFaint, marginHorizontal: spacing.h, marginBottom: spacing.v, fontStyle: 'italic' },

  statsRow:     { flexDirection: 'row', paddingHorizontal: spacing.h, marginBottom: spacing.v },
  chip:         { flex: 1, alignItems: 'center' },
  chipVal:      { fontSize: 20, fontWeight: weight.number },
  chipLbl:      { fontSize: 10, color: colors.textMuted, marginTop: 2, fontWeight: weight.label },

  cardFoot:     { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderTopWidth: 1, borderTopColor: colors.bg, paddingTop: 8, paddingBottom: spacing.v, paddingHorizontal: spacing.h },
  sessionTxt:   { fontSize: 12, color: colors.textMuted, flexShrink: 1 },
  tapHint:      { fontSize: 12, color: '#ffffff', fontWeight: weight.heading, backgroundColor: colors.primary, paddingHorizontal: 10, paddingVertical: 4, borderRadius: radius.button },

  endedHint:    { fontSize: 12, color: colors.textMuted, fontWeight: weight.label },

  empty:        { color: colors.textFaint, textAlign: 'center', marginTop: 48, fontSize: 14, paddingHorizontal: spacing.h },
  offlineEmpty: { alignItems: 'center', marginTop: 64, paddingHorizontal: spacing.h },
  offlineEmptyTitle: { fontSize: 16, fontWeight: weight.heading, color: colors.textSoft, marginBottom: 8 },
  offlineEmptyHint:  { fontSize: 13, color: colors.textFaint, textAlign: 'center' },
});
