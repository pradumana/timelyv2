/**
 * Calendar / History screen
 *
 * Bug fixes applied:
 *  1. useFocusEffect + syncEpoch subscription so Today's Session stays in sync
 *     with the Home tab and the session screen (marks, start, end).
 *  2. Unmarked label used during a live session; "Absent" only after End Session.
 *  3. History: "In progress" instead of "Partial"; absent students shown after
 *     end; "In 11:56 am" only (no trailing "– —" when no exit time yet).
 *  4. Dropouts excluded from Enrolled/Absent; Present shows "+N dropout" note.
 *  6. "Left" pill removed from summary bar.
 *  7. Cached data shown instantly; network refresh happens behind the scenes.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useFocusEffect } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSession } from '../../src/auth/useSession';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { loadCached } from '../../src/sync/reference';
import {
  todayPunchStates, getSessionStart, getSessionEnd, computeAttendanceCounts,
} from '../../src/db/outbox';
import { loadDays } from '../../src/features/attendance/punch';
import type { MemberDto, DayRow, MemberStatus } from '../../src/api/types';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../../src/components/theme';
import SkeletonLoader from '../../src/components/SkeletonLoader';

// ─── helpers ──────────────────────────────────────────────────────────────────
function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '';   // empty — callers decide whether to show a separator
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

/** Bug 3c: "In 11:56 am" only; show "– Out 12:30 pm" only when exit exists. */
function timeLabel(firstIn: string | null | undefined, lastOut: string | null | undefined): string {
  const inStr  = fmtTime(firstIn);
  const outStr = fmtTime(lastOut);
  if (!inStr && !outStr) return '—';
  if (inStr && outStr)   return `In ${inStr}  ·  Out ${outStr}`;
  if (inStr)             return `In ${inStr}`;
  return `Out ${outStr}`;
}

function istDaysAgo(n: number): string {
  return istDayKey(new Date(Date.now() - n * 86_400_000).toISOString());
}

function memberStatusColor(s: MemberStatus | null | undefined): string {
  switch (s) {
    case 'dropout':     return colors.danger;
    case 'transferred': return colors.warning;
    case 'completed':   return colors.success;
    default:            return colors.neutral;
  }
}
function memberStatusLabel(s: MemberStatus | null | undefined): string | null {
  switch (s) {
    case 'dropout':     return 'Dropout';
    case 'transferred': return 'Transferred';
    case 'completed':   return 'Completed';
    default:            return null;
  }
}

function dayHeaderLabel(day: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'UTC', weekday: 'long', day: '2-digit', month: 'long',
  }).format(new Date(`${day}T00:00:00Z`));
}

/** Partial = missing Out after session ended = genuinely partial.
 *  During a live session, partial means the session is still running — show "In progress".
 *  On past days, partial means the Out mark was never recorded — keep "Partial". */
function attendanceStatusLabel(s: string, sessionLive: boolean): string {
  if (s === 'partial' && sessionLive) return 'In progress';
  switch (s) {
    case 'present':   return 'Present';
    case 'partial':   return 'Partial';
    case 'absent':    return 'Absent';
    case 'corrected': return 'Corrected';
    default:          return s;
  }
}

type Tab = 'today' | 'history';

// ─── Today row ────────────────────────────────────────────────────────────────
/** Bug 2: 'unmarked' state used during a live session. */
interface TodayRow {
  member: MemberDto;
  status: 'present' | 'absent' | 'unmarked';
  punchInTime: string | null;
  punchOutTime: string | null;
  lateMin: number | null;
}

const TodayRowItem = memo(function TodayRowItem({
  row, sessionLive,
}: { row: TodayRow; sessionLive: boolean }) {
  const statusColor =
    row.status === 'present'  ? colors.success :
    row.status === 'absent'   ? colors.danger   : colors.textMuted;

  const statusLabel =
    row.status === 'present'  ? 'Present' :
    row.status === 'absent'   ? 'Absent'  :
    sessionLive               ? 'Unmarked': 'Absent';

  const msLabel = memberStatusLabel(row.member.status);

  return (
    <View style={styles.listRow}>
      <View style={[styles.dot, { backgroundColor: statusColor }]} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.nameRow}>
          <Text style={styles.memberName} numberOfLines={1} ellipsizeMode="tail">
            {row.member.firstName} {row.member.lastName ?? ''}
          </Text>
          {msLabel && (
            <View style={[styles.miniTag, { backgroundColor: memberStatusColor(row.member.status) }]}>
              <Text style={styles.miniTagTxt}>{msLabel}</Text>
            </View>
          )}
          {row.lateMin !== null && (
            <View style={styles.lateTag}>
              <Text style={styles.lateTxt}>{row.lateMin}m late</Text>
            </View>
          )}
        </View>
        <Text style={styles.memberCode}>{row.member.code}</Text>
        {/* Bug 3c: show time line only when at least one time exists */}
        {(row.punchInTime || row.punchOutTime) && (
          <Text style={styles.times}>
            {timeLabel(row.punchInTime, row.punchOutTime)}
          </Text>
        )}
      </View>
      <View style={[styles.statusChip, { backgroundColor: statusColor + '1a' }]}>
        <Text style={[styles.statusChipTxt, { color: statusColor }]}>{statusLabel}</Text>
      </View>
    </View>
  );
});

// ─── History items (grouped by date) ──────────────────────────────────────────
type HistItem =
  | { kind: 'header'; key: string; label: string; count: number }
  | {
      kind: 'row'; key: string; name: string; memberId: string;
      timeLabel: string; statusLabel: string; statusColor: string;
      msLabel: string | null; msColor: string;
      pct: number | null; missingCheckout: boolean;
    };

const HistHeaderItem = memo(function HistHeaderItem({
  item,
}: { item: Extract<HistItem, { kind: 'header' }> }) {
  return (
    <View style={styles.histHeader}>
      <Text style={styles.histHeaderText} numberOfLines={1}>{item.label}</Text>
      <View style={styles.histHeaderPill}>
        <Text style={styles.histHeaderPillTxt}>{item.count}</Text>
      </View>
    </View>
  );
});

const HistRowItem = memo(function HistRowItem({
  item,
}: { item: Extract<HistItem, { kind: 'row' }> }) {
  return (
    <View style={styles.listRow}>
      <View style={[styles.dot, { backgroundColor: item.statusColor }]} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.nameRow}>
          <Text style={styles.memberName} numberOfLines={1}>{item.name}</Text>
          {item.msLabel && (
            <View style={[styles.miniTag, { backgroundColor: item.msColor }]}>
              <Text style={styles.miniTagTxt}>{item.msLabel}</Text>
            </View>
          )}
          {item.pct !== null && (
            <View style={styles.lateTag}>
              <Text style={styles.lateTxt}>{item.pct}%</Text>
            </View>
          )}
          {item.missingCheckout && (
            <View style={[styles.lateTag, { backgroundColor: '#ede9fe' }]}>
              <Text style={[styles.lateTxt, { color: '#6d28d9' }]}>No check-out</Text>
            </View>
          )}
        </View>
        <Text style={styles.times}>{item.timeLabel}</Text>
      </View>
      <View style={[styles.statusChip, { backgroundColor: item.statusColor + '1a' }]}>
        <Text style={[styles.statusChipTxt, { color: item.statusColor, textTransform: 'capitalize' }]}>
          {item.statusLabel}
        </Text>
      </View>
    </View>
  );
});

// ─── Fade-in wrapper ──────────────────────────────────────────────────────────
function FadeInView({ children, tabKey }: { children: React.ReactNode; tabKey: string }) {
  const opacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    opacity.setValue(0);
    Animated.timing(opacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [tabKey, opacity]);
  return <Animated.View style={[{ flex: 1 }, { opacity }]}>{children}</Animated.View>;
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function CalendarScreen() {
  const { state }    = useSession();
  const { syncEpoch } = useSyncStatus(); // Bug 1: subscribe to sync changes
  const [tab, setTab] = useState<Tab>('today');

  const [todayRows,     setTodayRows]     = useState<TodayRow[]>([]);
  const [todayBatch,    setTodayBatch]    = useState<string>('');
  const [sessionStart,  setSessionStart]  = useState<string | null>(null);
  const [sessionEnded,  setSessionEnded]  = useState(false);
  const [todayBusy,     setTodayBusy]     = useState(false);

  const [histRows,     setHistRows]     = useState<DayRow[]>([]);
  const [memberMap,    setMemberMap]    = useState<Record<string, MemberDto>>({});
  const [histBusy,     setHistBusy]     = useState(false);
  const [histError,    setHistError]    = useState<string | null>(null);
  // Track which batch we last loaded history for — to know if session is live
  const [histBatchId,  setHistBatchId]  = useState<string | null>(null);

  // Bug 7: show cached data instantly, then refresh behind the scenes
  const loadToday = useCallback(async (silent = false) => {
    if (!silent) setTodayBusy(true);
    const t0 = Date.now();
    try {
      const cached = await loadCached();
      const assignedIds = state.user?.assignedBatchIds;
      const batch = assignedIds == null
        ? cached.batches[0]
        : cached.batches.find((b) => assignedIds.includes(b.id));

      if (!batch) { setTodayRows([]); setTodayBatch(''); return; }
      setTodayBatch(batch.name);

      const today   = istDayKey(utcNowIso());
      // Server rule: late is measured from the SCHEDULED class start when the
      // batch has a timetable; the session start is only the fallback.
      const schedStartIso = batch.scheduledStartTime
        ? `${today}T${batch.scheduledStartTime}:00+05:30`
        : null;
      // Bug 4: include all members but filter dropouts from counts
      const members = cached.members.filter((m) => m.batchId === batch.id);
      const ids     = members.map((m) => m.id);

      // Bug 1: read session end so we can distinguish Unmarked vs Absent
      const [states, start, end] = await Promise.all([
        todayPunchStates(ids, today),
        getSessionStart(batch.id, today),
        getSessionEnd(batch.id, today),
      ]);
      setSessionStart(start);
      setSessionEnded(end !== null);

      const rows: TodayRow[] = members.map((m) => {
        const ps     = states.get(m.id);
        const inTime = ps?.punchInTime ?? null;
        let lateMin: number | null = null;
        const lateFromIso = schedStartIso ?? start;
        if (inTime && lateFromIso) {
          const diff = (new Date(inTime).getTime() - new Date(lateFromIso).getTime()) / 60_000;
          if (diff > 15) lateMin = Math.floor(diff);
        }
        // present = has a punch_in (with or without punch_out)
        // unmarked during live session, absent after end
        const status: TodayRow['status'] =
          ps?.punchedIn  ? 'present'  :
          end !== null   ? 'absent'   : 'unmarked';

        return { member: m, status, punchInTime: inTime, punchOutTime: ps?.punchOutTime ?? null, lateMin };
      });

      rows.sort((a, b) => {
        const order = { present: 0, absent: 1, unmarked: 2 };
        return order[a.status] - order[b.status];
      });
      setTodayRows(rows);
      console.log(`[Perf] loadToday: ${Date.now() - t0}ms`);
    } finally {
      if (!silent) setTodayBusy(false);
    }
  }, [state.user]);

  const loadHistory = useCallback(async (silent = false) => {
    if (!silent) setHistBusy(true);
    setHistError(null);
    const t0 = Date.now();
    try {
      const cached = await loadCached();
      const map: Record<string, MemberDto> = {};
      for (const m of cached.members) map[m.id] = m;
      setMemberMap(map);

      const assignedIds = state.user?.assignedBatchIds;
      const bid = assignedIds == null
        ? (cached.batches[0]?.id ?? null)
        : (cached.batches.find((b) => assignedIds.includes(b.id))?.id ?? null);
      if (!bid) { setHistRows([]); return; }
      setHistBatchId(bid);

      const rows = await loadDays(bid, istDaysAgo(29), istDaysAgo(0));
      setHistRows(rows);
      console.log(`[Perf] loadHistory: ${Date.now() - t0}ms (${rows.length} rows)`);
    } catch {
      setHistError('Could not load history — check connection and try again.');
    } finally {
      if (!silent) setHistBusy(false);
    }
  }, [state.user]);

  // Bug 1: reload Today on mount and whenever a sync completes
  useEffect(() => { void loadToday(); }, [loadToday]);
  useEffect(() => { void loadToday(true); }, [syncEpoch]); // eslint-disable-line react-hooks/exhaustive-deps

  // Bug 1: reload when screen gains focus (returning from session screen)
  useFocusEffect(useCallback(() => {
    void loadToday(true);
    if (tab === 'history') void loadHistory(true);
  }, [loadToday, loadHistory, tab]));

  useEffect(() => { if (tab === 'history') void loadHistory(); }, [tab, loadHistory]);

  const { presentN, dropoutPresentN, absentN, unmarkedN, activeTotal } = useMemo(() => {
    const allMembers = todayRows.map((r) => ({ id: r.member.id, status: r.member.status }));
    const stateMap = new Map(todayRows.map((r) => [r.member.id, { punchedIn: r.status === 'present' }]));
    const { present, dropoutPresent, absent } = computeAttendanceCounts(allMembers, stateMap as never);
    const activeCount = todayRows.filter((r) => r.member.status !== 'dropout').length;
    const unmarked = todayRows.filter((r) => r.status === 'unmarked' && r.member.status !== 'dropout').length;
    return { presentN: present, dropoutPresentN: dropoutPresent, absentN: absent, unmarkedN: unmarked, activeTotal: activeCount };
  }, [todayRows]);

  // Bug 1: is the session live right now?
  const sessionLive = sessionStart !== null && !sessionEnded;

  // Bug 3b: for history, we need to know the current IST day's session state
  // so we can label 'partial' rows as "In progress"
  const histItems = useMemo(() => {
    const today = istDayKey(utcNowIso());

    const rowsByDay = new Map<string, DayRow[]>();
    for (const r of histRows) {
      const list = rowsByDay.get(r.day) ?? [];
      list.push(r);
      rowsByDay.set(r.day, list);
    }
    const days = [...rowsByDay.keys()].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const items: HistItem[] = [];
    for (const day of days) {
      const dayRows = rowsByDay.get(day) ?? [];
      // Bug 3a: a 'partial' row today means session is still live
      const isDayLive = day === today && sessionLive;
      items.push({ kind: 'header', key: `h-${day}`, label: dayHeaderLabel(day), count: dayRows.length });
      for (const r of dayRows) {
        const member = memberMap[r.memberId];
        const sLabel = attendanceStatusLabel(r.attendanceStatus, isDayLive);
        const sColor =
          r.attendanceStatus === 'present'                     ? colors.success :
          r.attendanceStatus === 'partial' && isDayLive        ? colors.primary  :
          r.attendanceStatus === 'partial'                     ? colors.warning :
          r.attendanceStatus === 'corrected'                   ? '#7c3aed'      :
          r.attendanceStatus === 'absent'                      ? colors.danger  : colors.textMuted;

        items.push({
          kind: 'row',
          key: `${r.memberId}-${r.day}`,
          memberId: r.memberId,
          name: member ? `${member.firstName} ${member.lastName ?? ''}`.trim() : r.memberId.slice(0, 8),
          // Bug 3c: clean time label — no trailing "– —"
          timeLabel: timeLabel(r.firstIn, r.lastOut),
          statusLabel: sLabel,
          statusColor: sColor,
          msLabel: memberStatusLabel(r.memberStatus ?? member?.status),
          msColor: memberStatusColor(r.memberStatus ?? member?.status),
          // Server-computed rule values — same numbers the admin report shows.
          pct: r.attendanceStatus === 'absent' ? 0 : (r.percentage ?? null),
          missingCheckout: r.missingCheckout ?? false,
        });
      }
    }
    return items;
  }, [histRows, memberMap, sessionLive]);

  const renderHistItem = useCallback(({ item }: { item: HistItem }) =>
    item.kind === 'header'
      ? <HistHeaderItem item={item} />
      : <HistRowItem item={item} />, []);

  const renderTodayItem = useCallback(
    ({ item }: { item: TodayRow }) =>
      <TodayRowItem row={item} sessionLive={sessionLive} />,
    [sessionLive]);

  const todayKeyExtractor = useCallback((r: TodayRow) => r.member.id, []);
  const histKeyExtractor   = useCallback((i: HistItem) => i.key, []);

  // Bug 4: summary shows active-only Enrolled/Absent, with dropout note
  // Bug 6: "Left" pill removed
  const summaryStats = useMemo(() => {
    const enrolled = activeTotal;
    const present  = presentN;
    const absentOrUnmarked = sessionLive ? unmarkedN : absentN;
    const absentLabel      = sessionLive ? 'Unmarked' : 'Absent';
    return { enrolled, present, absentOrUnmarked, absentLabel };
  }, [activeTotal, presentN, absentN, unmarkedN, sessionLive]);

  return (
    <View style={styles.root}>

      {/* Tab bar */}
      <View style={styles.tabBar}>
        {(['today', 'history'] as Tab[]).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tab, tab === t && styles.tabActive]}
            onPress={() => setTab(t)}
            activeOpacity={0.8}
          >
            <Text style={[styles.tabTxt, tab === t && styles.tabTxtActive]} numberOfLines={1}>
              {t === 'today' ? "Today's Session" : '30-Day History'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* ── TODAY tab ── */}
      {tab === 'today' && (
        <FadeInView tabKey="today">
          <View style={styles.sessionBar}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={styles.sessionBatch} numberOfLines={1}>{todayBatch || 'No batch'}</Text>
              <Text style={styles.sessionTime} numberOfLines={1}>
                {sessionStart
                  ? sessionEnded
                    ? `Session ended  ·  Started ${fmtTime(sessionStart)}`
                    : `Live  ·  Started ${fmtTime(sessionStart)}`
                  : 'Session not started today'}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => void loadToday()}
              style={styles.refreshBtn}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            >
              <Ionicons name="refresh" size={ms(20)} color={colors.primary} />
            </TouchableOpacity>
          </View>

          {/* Bug 4+6: Enrolled / Present (+N dropout) / Absent|Unmarked — no Left */}
          {todayRows.length > 0 && (
            <View style={styles.summaryRow}>
              <View style={[styles.summaryPill, { borderColor: colors.text }]}>
                <Text style={[styles.summaryNum, { color: colors.text }]}>{summaryStats.enrolled}</Text>
                <Text style={styles.summaryLbl}>Enrolled</Text>
              </View>

              <View style={[styles.summaryPill, { borderColor: colors.success }]}>
                <Text style={[styles.summaryNum, { color: colors.success }]}>{summaryStats.present}</Text>
                {dropoutPresentN > 0 && (
                  <Text style={styles.summaryDropout}>+{dropoutPresentN} dropout</Text>
                )}
                <Text style={styles.summaryLbl}>Present</Text>
              </View>

              <View style={[styles.summaryPill, { borderColor: sessionLive ? colors.textMuted : colors.danger }]}>
                <Text style={[styles.summaryNum, { color: sessionLive ? colors.textMuted : colors.danger }]}>
                  {summaryStats.absentOrUnmarked}
                </Text>
                <Text style={styles.summaryLbl}>{summaryStats.absentLabel}</Text>
              </View>
            </View>
          )}

          {todayBusy && todayRows.length === 0
            ? <SkeletonLoader rows={6} />
            : todayRows.length === 0
              ? <Text style={styles.empty}>No attendance marked today yet.</Text>
              : (
                <FlatList
                  data={todayRows}
                  renderItem={renderTodayItem}
                  keyExtractor={todayKeyExtractor}
                  refreshControl={
                    <RefreshControl refreshing={todayBusy} onRefresh={() => void loadToday()} tintColor={colors.primary} />
                  }
                  contentContainerStyle={{ paddingBottom: ms(24) }}
                />
              )
          }
        </FadeInView>
      )}

      {/* ── HISTORY tab ── */}
      {tab === 'history' && (
        <FadeInView tabKey="history">
          {histBusy && histItems.length === 0
            ? <SkeletonLoader rows={6} />
            : histError
              ? (
                <View style={styles.errorBox}>
                  <Text style={styles.errorTxt}>{histError}</Text>
                  <TouchableOpacity onPress={() => void loadHistory()} style={styles.retryBtn}>
                    <Text style={styles.retryTxt}>Retry</Text>
                  </TouchableOpacity>
                </View>
              )
              : histItems.length === 0
                ? <Text style={styles.empty}>No history yet — attendance syncs here after session.</Text>
                : (
                  <FlatList
                    data={histItems}
                    renderItem={renderHistItem}
                    keyExtractor={histKeyExtractor}
                    refreshControl={
                      <RefreshControl refreshing={histBusy} onRefresh={() => void loadHistory()} tintColor={colors.primary} />
                    }
                    contentContainerStyle={{ paddingBottom: ms(24) }}
                  />
                )
          }
        </FadeInView>
      )}
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.bg },

  tabBar: {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderBottomWidth: 1, borderBottomColor: colors.border,
    paddingHorizontal: spacing.h,
    paddingVertical: ms(8),
    gap: ms(8),
  },
  tab: {
    flex: 1, paddingVertical: ms(10), alignItems: 'center',
    borderRadius: radius.button, backgroundColor: colors.bg,
    minHeight: ms(40), justifyContent: 'center',
  },
  tabActive:    { backgroundColor: colors.primary },
  tabTxt:       { fontSize: fs(13), fontWeight: weight.label, color: colors.textMuted },
  tabTxtActive: { color: '#ffffff', fontWeight: weight.heading },

  sessionBar: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: colors.card,
    paddingHorizontal: spacing.h, paddingVertical: ms(10),
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  sessionBatch: { fontWeight: weight.heading, fontSize: fs(14), color: colors.text },
  sessionTime:  { fontSize: fs(12), color: colors.textMuted, marginTop: ms(2) },
  refreshBtn:   { padding: ms(8), alignItems: 'center', justifyContent: 'center', flexShrink: 0 },

  summaryRow: {
    flexDirection: 'row', gap: ms(10),
    paddingHorizontal: spacing.h, paddingVertical: ms(10),
    backgroundColor: colors.card,
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  summaryPill: {
    flex: 1, alignItems: 'center',
    borderWidth: 1.5, borderRadius: radius.button + 2,
    paddingVertical: ms(8), backgroundColor: colors.card,
    minWidth: 0,
  },
  summaryNum:     { fontSize: fs(20), fontWeight: weight.number },
  summaryLbl:     { fontSize: fs(11), color: colors.textMuted, marginTop: ms(1), fontWeight: weight.label },
  // Bug 4: small dropout note under Present count
  summaryDropout: { fontSize: fs(9), color: colors.textFaint, fontWeight: weight.label },

  listRow: {
    flexDirection: 'row', alignItems: 'center', gap: ms(10),
    backgroundColor: colors.card,
    paddingHorizontal: spacing.h, paddingVertical: spacing.v,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  dot: { width: ms(10), height: ms(10), borderRadius: ms(5), flexShrink: 0 },

  histHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    backgroundColor: colors.bg,
    paddingHorizontal: spacing.h, paddingVertical: ms(8),
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  histHeaderText:    { fontSize: fs(12), fontWeight: weight.heading, color: colors.textSoft, textTransform: 'uppercase', letterSpacing: 0.4, flex: 1 },
  histHeaderPill:    { borderRadius: radius.pill, backgroundColor: colors.primarySoft, paddingHorizontal: ms(10), paddingVertical: ms(2), marginLeft: ms(8) },
  histHeaderPillTxt: { fontSize: fs(11), fontWeight: weight.heading, color: colors.primary },

  nameRow:    { flexDirection: 'row', alignItems: 'center', gap: ms(5), flexWrap: 'wrap' },
  memberName: { fontWeight: weight.heading, fontSize: fs(13), color: colors.text, flexShrink: 1 },
  memberCode: { fontSize: fs(11), color: colors.textFaint, marginTop: ms(1) },
  times:      { fontSize: fs(11), color: colors.textFaint, marginTop: ms(2) },

  miniTag:    { borderRadius: ms(3), paddingHorizontal: ms(5), paddingVertical: ms(1) },
  miniTagTxt: { color: '#ffffff', fontSize: fs(9), fontWeight: weight.heading },
  lateTag:    { backgroundColor: colors.warningSoft, borderRadius: ms(3), paddingHorizontal: ms(5), paddingVertical: ms(1) },
  lateTxt:    { color: '#b45309', fontSize: fs(9), fontWeight: weight.heading },

  statusChip:    { borderRadius: radius.button - 2, paddingHorizontal: ms(8), paddingVertical: ms(3), flexShrink: 0 },
  statusChipTxt: { fontSize: fs(11), fontWeight: weight.heading },

  errorBox:  { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing.h + ms(8) },
  errorTxt:  { color: colors.textMuted, textAlign: 'center', fontSize: fs(14), marginBottom: ms(16) },
  retryBtn:  { backgroundColor: colors.primary, borderRadius: radius.button, paddingHorizontal: ms(24), paddingVertical: ms(10), ...shadow.pill },
  retryTxt:  { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(14) },
  empty:     { color: colors.textFaint, textAlign: 'center', marginTop: ms(48), fontSize: fs(14), paddingHorizontal: spacing.h },
});
