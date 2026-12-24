/**
 * Session screen — checkbox-based attendance marking.
 *
 * UX model (unchanged):
 *   1. Trainer taps "Start Session" → grace window opens, ALL students get
 *      a checked checkbox (punch_in queued for every enrolled student).
 *   2. Trainer unchecks absent students → their punch_in is voided (if not yet
 *      synced) or a corrective punch_out is sent immediately (if already uploaded).
 *   3. Trainer can re-check a student who arrives late → new punch_in with late reason.
 *   4. "End Session" → punch_out for all currently-checked students.
 *
 * Grace / late rules (unchanged):
 *   • Within 15 min of session start → check = on_time (full attendance).
 *   • After grace closes → check = late_Xmin, attendance docked proportionally.
 *   • Before session starts → checking an individual starts the session for them (early).
 *
 * Edge cases (unchanged): void-before-sync, corrective punch_out after sync,
 * dropout/transferred/completed badges, session lock, offline outbox ops,
 * double-tap guard, bulk re-mark.
 *
 * Rendering: FlashList (estimatedItemSize 72) with precomputed row data and
 * memoized rows, so a 10,000-member roster scrolls smoothly and only rows whose
 * punch state changed re-render. Sticky section headers + live search filter.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, RefreshControl, StyleSheet, Text, View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import { FlashListX as FlashList } from '../../src/components/FlashListX';
import Animated, {
  Easing, FadeIn, useAnimatedStyle, useSharedValue, withRepeat, withSequence, withTiming,
} from 'react-native-reanimated';
import type { BatchDto, MemberDto } from '../../src/api/types';
import {
  captureBulkPunchIn, captureBulkPunchOut, capturePunch, GRACE_MINUTES,
} from '../../src/features/attendance/punch';
import { loadCached, refreshReference } from '../../src/sync/reference';
import {
  pendingCount, todayPunchStates, getSessionStart, voidPunchIn,
  type MemberPunchState,
} from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import { captureAndUploadPhoto } from '../../src/features/photos/photoCapture';
import { colors, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedCheckbox from '../../src/components/AnimatedCheckbox';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import SearchBar from '../../src/components/SearchBar';
import SkeletonLoader from '../../src/components/SkeletonLoader';
import Toast from '../../src/components/Toast';

// ─── Pure helpers ─────────────────────────────────────────────────────────────
function isActive(m: MemberDto) { return !m.status || m.status === 'active'; }

function statusLabel(s: MemberDto['status']): string {
  switch (s) {
    case 'dropout':     return 'Dropout';
    case 'transferred': return 'Transferred';
    case 'completed':   return 'Completed';
    default:            return '';
  }
}
function statusColor(s: MemberDto['status']): string {
  switch (s) {
    case 'dropout':     return colors.danger;
    case 'transferred': return colors.warning;
    case 'completed':   return colors.success;
    default:            return colors.neutral;
  }
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

const SESSION_DURATION_MIN = 420; // 7-hour session for late-attendance estimate

// ─── List row model (precomputed primitives → cheap memo compares) ────────────
type SessionRow =
  | { kind: 'header'; key: string; title: string }
  | {
      kind: 'member'; key: string; member: MemberDto;
      checked: boolean; left: boolean;
      lateMin: number | null; latePct: number | null;
      histPct: number | null; timeLabel: string | null;
      statusBadge: string | null; statusBadgeColor: string;
      rowDimmed: boolean; rowDisabled: boolean;
    };

// ─── Animated pieces ──────────────────────────────────────────────────────────

/** Heartbeat dot used in the live grace banner. */
function PulseDot({ color }: { color: string }) {
  const pulse = useSharedValue(1);
  useEffect(() => {
    pulse.value = withRepeat(
      withSequence(
        withTiming(1.35, { duration: 500, easing: Easing.inOut(Easing.quad) }),
        withTiming(1,    { duration: 500, easing: Easing.inOut(Easing.quad) }),
      ),
      -1,
      false,
    );
  }, [pulse]);
  const style = useAnimatedStyle(() => ({ transform: [{ scale: pulse.value }] }));
  return <Animated.View style={[styles.pulseDot, { backgroundColor: color }, style]} />;
}

// ─── Memoized rows ────────────────────────────────────────────────────────────

const HeaderRow = memo(function HeaderRow({ title }: { title: string }) {
  return (
    <View style={styles.sectionHeader}>
      <Text style={styles.sectionTitle}>{title}</Text>
    </View>
  );
});

const MemberRow = memo(function MemberRow({
  item, onToggle,
}: {
  item: Extract<SessionRow, { kind: 'member' }>;
  onToggle: (member: MemberDto) => void;
}) {
  const cbState: 'checked' | 'unchecked' | 'left' =
    item.left    ? 'left'    :
    item.checked ? 'checked' : 'unchecked';

  const histColor = item.histPct == null ? colors.textFaint
    : item.histPct >= 75 ? colors.success : item.histPct >= 50 ? colors.warning : colors.danger;

  return (
    <AnimatedPressable
      style={[styles.row, item.rowDimmed && styles.rowInactive]}
      onPress={() => !item.rowDisabled && onToggle(item.member)}
      activeOpacity={item.rowDisabled ? 1 : 0.75}
      disabled={item.rowDisabled}
    >
      {/* Animated checkbox */}
      <AnimatedCheckbox state={cbState} size={26} />

      {/* Student info */}
      <View style={{ flex: 1 }}>
        <View style={styles.nameRow}>
          <Text style={[
            styles.name,
            item.member.status === 'dropout' && styles.nameDropout,
            item.left && styles.nameLeft,
          ]}>
            {item.member.firstName} {item.member.lastName ?? ''}
          </Text>
          {/* Status badge */}
          {item.statusBadge && (
            <View style={[styles.badge, { backgroundColor: item.statusBadgeColor }]}>
              <Text style={styles.badgeTxt}>{item.statusBadge}</Text>
            </View>
          )}
          {/* Late badge */}
          {item.lateMin !== null && (
            <View style={styles.lateBadge}>
              <Text style={styles.lateTxt}>{item.lateMin}m late · ~{item.latePct}%</Text>
            </View>
          )}
          {/* Left badge */}
          {item.left && (
            <View style={styles.leftBadge}>
              <Text style={styles.leftTxt}>Left</Text>
            </View>
          )}
        </View>

        <View style={styles.metaRow}>
          <Text style={styles.code}>{item.member.code}</Text>
          {item.histPct !== null && (
            <Text style={[styles.histPct, { color: histColor }]}>{item.histPct.toFixed(0)}% hist.</Text>
          )}
        </View>

        {/* Punch times */}
        {item.timeLabel && <Text style={styles.timeNote}>{item.timeLabel}</Text>}
      </View>

      {/* Right-side hint when session ended */}
      {item.rowDisabled && item.member.status !== 'dropout' && (
        <Text style={styles.doneHint}>
          {item.left ? 'done' : item.checked ? 'present' : 'absent'}
        </Text>
      )}
    </AnimatedPressable>
  );
});

// ─── Component ────────────────────────────────────────────────────────────────
export default function SessionScreen() {
  const { batchId } = useLocalSearchParams<{ batchId: string }>();
  const router = useRouter();

  const [batch,         setBatch]         = useState<BatchDto | null>(null);
  const [members,       setMembers]       = useState<MemberDto[]>([]);
  const [punchStates,   setPunchStates]   = useState<Map<string, MemberPunchState>>(new Map());
  const [sessionStart,  setSessionStart]  = useState<string | null>(null);
  const [sessionEnd,    setSessionEnd]    = useState<string | null>(null);
  const [graceSecsLeft, setGraceSecsLeft] = useState<number | null>(null);
  const [syncing,       setSyncing]       = useState(false);
  const [pending,       setPending]       = useState(0);
  const [busy,          setBusy]          = useState(false);
  const [online,        setOnline]        = useState(true);
  const [notice,        setNotice]        = useState<{ text: string; type: 'info'|'warn'|'ok' } | null>(null);
  const [query,         setQuery]         = useState('');

  const bulkBusy        = useRef(false);
  const inFlight        = useRef<Set<string>>(new Set());
  const noticeTimer     = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Network ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) =>
      setOnline(s.isConnected === true && s.isInternetReachable !== false));
    return unsub;
  }, []);

  // ── Toast ──────────────────────────────────────────────────────────────────
  function flash(text: string, type: 'info'|'warn'|'ok' = 'info') {
    setNotice({ text, type });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_500);
  }

  // ── Derive session-end from outbox ─────────────────────────────────────────
  function deriveSessionEnd(states: Map<string, MemberPunchState>): string | null {
    let latest: string | null = null;
    for (const s of states.values()) {
      // Only count genuine departures (not corrective punch_outs) as session end
      if (s.punchedOut && s.punchOutTime && (!latest || s.punchOutTime > latest))
        latest = s.punchOutTime;
    }
    return latest;
  }

  // ── Refresh punch states ───────────────────────────────────────────────────
  const refreshStates = useCallback(async (mems: MemberDto[]) => {
    if (!batchId) return;
    const today = istDayKey(utcNowIso());
    const ids = mems.filter((m) => m.batchId === batchId).map((m) => m.id);
    if (!ids.length) { setPunchStates(new Map()); setSessionStart(null); setSessionEnd(null); return; }
    const [states, start] = await Promise.all([
      todayPunchStates(ids, today),
      getSessionStart(batchId, today),
    ]);
    setPunchStates(states);
    setSessionStart(start);
    setSessionEnd(deriveSessionEnd(states));
  }, [batchId]);

  // ── Load data ──────────────────────────────────────────────────────────────
  const reload = useCallback(async () => {
    if (!batchId) return;
    setBusy(true);
    try {
      const cached = await loadCached();
      setBatch(cached.batches.find((x) => x.id === batchId) ?? null);
      setMembers(cached.members.filter((m) => m.batchId === batchId));
      await refreshStates(cached.members);
      setPending(await pendingCount());
      try {
        await refreshReference(batchId);
        const fresh = await loadCached();
        setBatch(fresh.batches.find((x) => x.id === batchId) ?? null);
        setMembers(fresh.members.filter((m) => m.batchId === batchId));
        await refreshStates(fresh.members);
        setPending(await pendingCount());
      } catch {
        flash('Showing cached data — could not reach server.', 'warn');
      }
    } finally {
      setBusy(false);
    }
  }, [batchId, refreshStates]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Grace countdown — stops once session ended ─────────────────────────────
  useEffect(() => {
    if (!sessionStart || sessionEnd) { setGraceSecsLeft(null); return; }
    function tick() {
      const left = GRACE_MINUTES * 60_000 - (Date.now() - new Date(sessionStart!).getTime());
      setGraceSecsLeft(left > 0 ? Math.ceil(left / 1_000) : null);
    }
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [sessionStart, sessionEnd]);

  // ── Derived ────────────────────────────────────────────────────────────────
  const activeMembers = useMemo(() => members.filter(isActive), [members]);

  const { checkedCount, leftCount } = useMemo(() => {
    let checked = 0, left = 0;
    for (const m of members) {
      const s = punchStates.get(m.id);
      if (s?.punchedIn && !s.anyPunchOut) checked++;   // present and still in
      if (s?.punchedOut) left++;                         // genuinely left (> 60s gap)
    }
    return { checkedCount: checked, leftCount: left };
  }, [members, punchStates]);

  const presentTotal = checkedCount + leftCount;
  const absentCount  = members.length - presentTotal;

  const sessionOpen  = sessionStart !== null;
  const graceOpen    = graceSecsLeft !== null;
  const graceClosed  = sessionOpen && !graceOpen;
  const sessionEnded  = sessionEnd !== null;

  // ── Late attendance estimate ───────────────────────────────────────────────
  function lateEstimate(punchInIso: string): { lateMin: number; pct: number } | null {
    if (!sessionStart) return null;
    const diffMin = (new Date(punchInIso).getTime() - new Date(sessionStart).getTime()) / 60_000;
    if (diffMin <= GRACE_MINUTES) return null;
    const lateMin = Math.round(diffMin - GRACE_MINUTES);
    return { lateMin, pct: Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100)) };
  }

  // ── Sync ───────────────────────────────────────────────────────────────────
  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      setPending(await pendingCount());
      flash(
        r.uploaded > 0
          ? `Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry`
            : 'Already up to date',
        r.failed > 0 ? 'warn' : 'ok',
      );
    } catch {
      flash('Sync error — will retry automatically', 'warn');
    } finally {
      setSyncing(false);
    }
  }

  // ── Start session + check all ──────────────────────────────────────────────
  async function startSession() {
    if (bulkBusy.current || !batch) return;
    const freshCache  = await loadCached();
    const freshActive = freshCache.members.filter((m) => m.batchId === batch.id); // ALL including dropout
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const unmarked    = freshActive.filter((m) => !freshStates.get(m.id)?.punchedIn);

    if (unmarked.length === 0 && sessionOpen) {
      flash('All students already marked present.', 'ok'); return;
    }

    bulkBusy.current = true;
    try {
      await captureBulkPunchIn(unmarked.length ? unmarked : freshActive, batch);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);
      setSessionEnd(null);
      await refreshStates(freshCache.members);
      setPending(await pendingCount());
      flash(`${unmarked.length || freshActive.length} students checked present — grace window open`, 'ok');
    } finally {
      bulkBusy.current = false;
    }
  }

  async function endSession() {
    if (bulkBusy.current || !batch) return;
    const freshCache  = await loadCached();
    const freshActive = freshCache.members.filter((m) => m.batchId === batch.id); // ALL including dropout
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const present     = freshActive.filter(
      (m) => freshStates.get(m.id)?.punchedIn && !freshStates.get(m.id)?.anyPunchOut,
    );

    Alert.alert(
      'End Session',
      present.length
        ? `Punch out ${present.length} present student${present.length !== 1 ? 's' : ''} and end session?`
        : 'All students already left. Mark session as ended?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'End Session', style: 'destructive',
          onPress: async () => {
            bulkBusy.current = true;
            try {
              if (present.length) await captureBulkPunchOut(present, batch);
              setSessionEnd(utcNowIso());
              await refreshStates(freshCache.members);
              setPending(await pendingCount());
              flash(present.length ? `Session ended — ${present.length} punched out` : 'Session ended', 'ok');
            } finally {
              bulkBusy.current = false;
            }
          },
        },
      ],
    );
  }

  // ── Toggle checkbox ────────────────────────────────────────────────────────
  async function toggleMember(member: MemberDto) {
    const key = member.id;
    if (inFlight.current.has(key) || !batch || sessionEnded) return;
    inFlight.current.add(key);

    const today = istDayKey(utcNowIso());
    const ps    = punchStates.get(member.id);

    try {
      if (!ps?.punchedIn) {
        // ── CHECK: punch_in ────────────────────────────────────────────────
        const outcome = await capturePunch({ kind: 'punch_in', member, batch });
        setPending(outcome.pendingAfter);

        // Best-effort photo
        void captureAndUploadPhoto(outcome.eventId).catch(() => null);

        const freshCache = await loadCached();
        await refreshStates(freshCache.members);

        if (graceClosed && sessionStart) {
          const diffMin = (Date.now() - new Date(sessionStart).getTime()) / 60_000;
          const lateMin = Math.round(diffMin - GRACE_MINUTES);
          const est     = Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100));
          flash(`${member.firstName} checked in — ${lateMin}m late · ~${est}% attendance`, 'warn');
        }
      } else if (!ps.anyPunchOut) {
        // ── UNCHECK: void or corrective punch_out ──────────────────────────
        const voided = await voidPunchIn(member.id, today);

        if (voided) {
          // Not yet synced — simply removed from outbox
          setPending(await pendingCount());
          const freshCache = await loadCached();
          await refreshStates(freshCache.members);
          flash(`${member.firstName} unchecked — marked absent`, 'info');
        } else {
          // Already synced — send corrective punch_out immediately
          Alert.alert(
            'Mark Absent',
            `${member.firstName} ${member.lastName ?? ''} has already been synced to the server. Send a correction to mark them absent?`,
            [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Mark Absent',
                style: 'destructive',
                onPress: async () => {
                  const outcome = await capturePunch({ kind: 'punch_out', member, batch });
                  setPending(outcome.pendingAfter);
                  const freshCache = await loadCached();
                  await refreshStates(freshCache.members);
                  flash(`${member.firstName} corrected — marked absent`, 'warn');
                },
              },
            ],
          );
        }
      }
      // If already punched_out (left), tapping does nothing — session ended for them
    } finally {
      inFlight.current.delete(key);
    }
  }

  const handleToggle = useCallback((member: MemberDto) => { void toggleMember(member); }, [
    batch, sessionEnded, punchStates, graceClosed, sessionStart,
  ]);

  // ── Rows + sticky section headers (search-aware) ──────────────────────────
  // Order: Unmarked/Absent first (action needed) → Present → Left. ALL members
  // regardless of lifecycle status — dropouts can still be marked present.
  const { rows, stickyHeaderIndices } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const scoped = q
      ? members.filter((m) =>
          `${m.firstName} ${m.lastName ?? ''}`.toLowerCase().includes(q) ||
          m.code.toLowerCase().includes(q))
      : members;

    const absent   = scoped.filter((m) => !punchStates.get(m.id)?.punchedIn);
    const present  = scoped.filter((m) =>  punchStates.get(m.id)?.punchedIn && !punchStates.get(m.id)?.anyPunchOut);
    const leftList = scoped.filter((m) =>  punchStates.get(m.id)?.punchedOut); // genuinely left

    const absentLabel = !sessionOpen
      ? `Unmarked (${absent.length})`
      : sessionEnded
        ? `Absent (${absent.length})`
        : `Unchecked / Absent (${absent.length})`;

    const out: SessionRow[] = [];
    const sticky: number[] = [];
    const pushSection = (title: string, list: MemberDto[]) => {
      if (!list.length) return;
      sticky.push(out.length);
      out.push({ kind: 'header', key: `hdr-${title}`, title });
      for (const m of list) {
        const ps   = punchStates.get(m.id);
        const checked = ps?.punchedIn ?? false;
        const left    = ps?.punchedOut ?? false;   // genuinely left (> 60s gap)
        const late    = checked && ps?.punchInTime ? lateEstimate(ps.punchInTime) : null;
        const histPct = m.attendancePercentage ?? null;
        out.push({
          kind: 'member',
          key: m.id,
          member: m,
          checked,
          left,
          lateMin: late?.lateMin ?? null,
          latePct: late?.pct ?? null,
          histPct,
          timeLabel: (checked || left)
            ? `${checked ? `In: ${fmtTime(ps?.punchInTime ?? null)}` : ''}${checked && left ? '  ·  ' : ''}${left ? `Out: ${fmtTime(ps?.punchOutTime ?? null)}` : ''}`
            : null,
          statusBadge: m.status && m.status !== 'active' ? statusLabel(m.status) : null,
          statusBadgeColor: statusColor(m.status),
          rowDimmed: !isActive(m),
          rowDisabled: left || sessionEnded,
        });
      }
    };

    pushSection(absentLabel, absent);
    pushSection(`Present ✓ (${present.length})`, present);
    pushSection(`Left (${leftList.length})`, leftList);
    return { rows: out, stickyHeaderIndices: sticky };
  }, [members, punchStates, query, sessionOpen, sessionEnded, sessionStart]);

  const renderRow = useCallback(({ item }: { item: SessionRow }) =>
    item.kind === 'header'
      ? <HeaderRow title={item.title} />
      : <MemberRow item={item} onToggle={handleToggle} />, [handleToggle]);

  const keyExtractor = useCallback((item: SessionRow) => item.key, []);

  // ── Banner ─────────────────────────────────────────────────────────────────
  const graceDisplay = graceSecsLeft !== null
    ? `${Math.floor(graceSecsLeft / 60)}m ${graceSecsLeft % 60}s`
    : null;

  const bannerBg =
    sessionEnded ? colors.neutralSoft :
    graceOpen    ? colors.successSoft :
    sessionOpen  ? colors.dangerSoft : colors.warningSoft;

  const bannerAccent =
    sessionEnded ? colors.neutral :
    graceOpen    ? colors.success :
    sessionOpen  ? colors.danger : colors.warning;

  function bannerTitle() {
    if (sessionEnded) return 'Session ended';
    if (graceOpen)    return `Grace window — ${graceDisplay} left`;
    if (sessionOpen)  return 'Grace closed — late arrivals docked';
    return                   'Not started — tap Start Session';
  }

  function bannerSub() {
    if (sessionEnded)
      return `Started ${fmtTime(sessionStart)}  ·  Ended ${fmtTime(sessionEnd)}`;
    if (graceOpen)
      return `Started ${fmtTime(sessionStart)}  ·  Arrivals within grace → full attendance`;
    if (sessionOpen)
      return `Started ${fmtTime(sessionStart)}  ·  Check a student to record late arrival`;
    return 'All enrolled students will be checked present automatically';
  }

  const toastType = notice?.type === 'ok' ? 'ok' : notice?.type === 'warn' ? 'warn' : 'info';

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>

      {/* Top bar */}
      <View style={styles.topBar}>
        <AnimatedPressable
          onPress={() => router.back()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          scaleTo={0.94}
        >
          <Text style={styles.backTxt}>← Back</Text>
        </AnimatedPressable>
        <View style={{ flex: 1, marginHorizontal: 8 }}>
          <Text style={styles.heading} numberOfLines={1}>{batch?.name ?? 'Loading…'}</Text>
          <Text style={styles.subheading}>{batch?.code ?? ''}</Text>
        </View>
        <AnimatedPressable
          onPress={() => void syncNow()}
          disabled={syncing}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          scaleTo={0.94}
        >
          {syncing
            ? <ActivityIndicator size="small" color={colors.primary} />
            : <View style={[styles.syncPill, pending > 0 && styles.syncPillWarn]}>
                <Text style={[styles.syncTxt, pending > 0 && styles.syncTxtWarn]}>
                  {pending > 0 ? `↑ ${pending}` : '✓ Synced'}
                </Text>
              </View>
          }
        </AnimatedPressable>
      </View>

      {/* Offline strip */}
      {!online && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineTxt}>Offline — punches saved locally, will sync when connected</Text>
        </View>
      )}

      {/* Session banner */}
      <Animated.View
        entering={FadeIn.duration(180)}
        style={[styles.banner, { backgroundColor: bannerBg }]}
      >
        <View style={[styles.bannerAccentBar, { backgroundColor: bannerAccent }]}>
          {graceOpen && <PulseDot color={colors.success} />}
        </View>
        <View style={[styles.bannerTextWrap, { flex: 1 }]}>
          <Text style={[styles.bannerTitle, { color: bannerAccent }]}>{bannerTitle()}</Text>
          <Text style={styles.bannerSub}>{bannerSub()}</Text>
        </View>
      </Animated.View>

      {/* Search / filter */}
      <View style={styles.searchWrap}>
        <SearchBar value={query} onChange={setQuery} placeholder={`Search ${members.length} students…`} />
      </View>

      {/* Stats bar */}
      <View style={styles.statsBar}>
        {[
          { label: 'Enrolled', value: members.length,  color: colors.text    },
          { label: 'Present',  value: presentTotal,    color: colors.success },
          { label: 'Absent',   value: absentCount,     color: colors.danger  },
          { label: 'Left',     value: leftCount,       color: colors.neutral },
        ].map(({ label, value, color }, i, arr) => (
          <View key={label} style={[styles.statCell, i < arr.length - 1 && styles.statCellBorder]}>
            <Text style={[styles.statNum, { color }]}>{value}</Text>
            <Text style={styles.statLbl}>{label}</Text>
          </View>
        ))}
      </View>

      {/* Action buttons */}
      <View style={styles.actionRow}>
        {!sessionEnded ? (
          <AnimatedPressable
            style={[
              styles.primaryBtn,
              presentTotal === members.length && members.length > 0 && styles.primaryBtnDone,
            ]}
            onPress={() => void startSession()}
            disabled={busy}
            scaleTo={0.97}
          >
            <Text style={styles.primaryBtnTxt}>
              {!sessionOpen
                ? '▶  Start Session  (checks all)'
                : presentTotal === activeMembers.length && activeMembers.length > 0
                  ? '✓  All Present'
                  : `Check ${absentCount} Remaining`}
            </Text>
          </AnimatedPressable>
        ) : (
          <AnimatedPressable
            style={[styles.primaryBtn, { backgroundColor: colors.neutral }]}
            onPress={() => void startSession()}
            disabled={busy}
            scaleTo={0.97}
          >
            <Text style={styles.primaryBtnTxt}>↺  Re-open Session</Text>
          </AnimatedPressable>
        )}

        <AnimatedPressable
          style={[
            styles.endBtn,
            (sessionEnded || (!sessionOpen && presentTotal === 0)) && styles.endBtnOff,
          ]}
          onPress={() => void endSession()}
          disabled={sessionEnded || (!sessionOpen && presentTotal === 0)}
          scaleTo={0.97}
        >
          <Text style={[styles.endBtnTxt, sessionEnded && { color: colors.neutral }]}>
            {sessionEnded ? '■  Ended' : '■  End Session'}
          </Text>
        </AnimatedPressable>
      </View>

      {/* Student list */}
      <FlashList
        data={rows}
        renderItem={renderRow}
        keyExtractor={keyExtractor}
        estimatedItemSize={72}
        stickyHeaderIndices={stickyHeaderIndices}
        ListEmptyComponent={
          busy
            ? <SkeletonLoader rows={7} />
            : <Text style={styles.empty}>{query ? `No students match “${query}”.` : 'No students in this batch.'}</Text>
        }
        refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} tintColor={colors.primary} />}
        contentContainerStyle={{ paddingBottom: 24 }}
      />

      {/* Toast */}
      <Toast message={notice?.text ?? null} type={toastType} />
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.card },

  topBar: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing.h - 4, paddingTop: spacing.v, paddingBottom: 10,
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  backTxt:    { color: colors.primary, fontWeight: weight.heading, fontSize: 15 },
  heading:    { fontWeight: weight.heading, fontSize: 15, color: colors.text },
  subheading: { fontSize: 11, color: colors.textMuted, marginTop: 1 },

  syncPill:    { borderWidth: 1.5, borderColor: colors.success, borderRadius: radius.pill, paddingHorizontal: 10, paddingVertical: 4 },
  syncPillWarn:{ borderColor: colors.warning, backgroundColor: colors.warningSoft },
  syncTxt:     { color: colors.success, fontWeight: weight.heading, fontSize: 12 },
  syncTxtWarn: { color: '#b45309' },

  offlineBanner: { backgroundColor: '#1f2937', padding: 7 },
  offlineTxt:    { color: '#ffffff', fontSize: 12, textAlign: 'center' },

  banner:           { flexDirection: 'row', alignItems: 'stretch', borderRadius: radius.card, marginHorizontal: spacing.h, marginTop: spacing.v, overflow: 'hidden', ...shadow.pill },
  bannerAccentBar:  { width: 5, alignItems: 'center', justifyContent: 'center' },
  bannerTitle:      { fontWeight: weight.heading, fontSize: 13 },
  bannerSub:        { fontSize: 12, color: colors.textSoft, marginTop: 3 },
  bannerTextWrap:   { paddingHorizontal: spacing.v, paddingVertical: spacing.v - 2, flex: 1 },
  pulseDot:         { width: 8, height: 8, borderRadius: 4 },

  searchWrap: { paddingHorizontal: spacing.h, paddingVertical: spacing.v - 2 },

  statsBar:       { flexDirection: 'row', backgroundColor: colors.bg, borderBottomWidth: 1, borderBottomColor: colors.border, paddingVertical: 10 },
  statCell:       { flex: 1, alignItems: 'center' },
  statCellBorder: { borderRightWidth: 1, borderRightColor: colors.border },
  statNum:        { fontSize: 20, fontWeight: weight.number },
  statLbl:        { fontSize: 11, color: colors.textMuted, marginTop: 1, fontWeight: weight.label },

  actionRow: { flexDirection: 'row', gap: 8, paddingHorizontal: spacing.h, paddingVertical: 10 },
  primaryBtn:     { flex: 2, backgroundColor: colors.primary, borderRadius: radius.button, paddingVertical: 13, alignItems: 'center' },
  primaryBtnDone: { backgroundColor: colors.success },
  primaryBtnTxt:  { color: '#ffffff', fontWeight: weight.heading, fontSize: 14 },
  endBtn:         { flex: 1, borderWidth: 2, borderColor: colors.danger, borderRadius: radius.button, paddingVertical: 13, alignItems: 'center' },
  endBtnOff:      { borderColor: '#d1d5db', opacity: 0.45 },
  endBtnTxt:      { color: colors.danger, fontWeight: weight.heading, fontSize: 14 },

  sectionHeader: { backgroundColor: colors.bg, paddingHorizontal: spacing.h, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border },
  sectionTitle:  { fontSize: 12, fontWeight: weight.heading, color: colors.textSoft },

  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: spacing.v, paddingHorizontal: spacing.h,
    borderBottomWidth: 1, borderBottomColor: colors.bg, gap: 10,
    backgroundColor: colors.card,
  },
  rowInactive: { opacity: 0.55 },

  nameRow:  { flexDirection: 'row', alignItems: 'center', gap: 5, flexWrap: 'wrap' },
  name:     { fontWeight: weight.heading, fontSize: 14, color: colors.text },
  nameDropout: { color: colors.danger },
  nameLeft: { color: colors.neutral },
  metaRow:  { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 },
  code:     { color: colors.textMuted, fontSize: 12 },
  histPct:  { fontSize: 12, fontWeight: weight.heading },
  timeNote: { color: colors.textFaint, fontSize: 11, marginTop: 3 },
  doneHint: { fontSize: 11, color: colors.textFaint, marginLeft: 4 },

  badge:     { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  badgeTxt:  { color: '#ffffff', fontSize: 10, fontWeight: weight.heading },
  lateBadge: { backgroundColor: colors.warningSoft, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  lateTxt:   { color: '#b45309', fontSize: 10, fontWeight: weight.heading },
  leftBadge: { backgroundColor: colors.neutralSoft, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  leftTxt:   { color: colors.neutral, fontSize: 10, fontWeight: weight.label },

  empty:    { color: colors.textFaint, textAlign: 'center', marginTop: 32, fontSize: 14, paddingHorizontal: spacing.h },
});
