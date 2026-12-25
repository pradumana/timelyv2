/**
 * Calendar / History screen
 *
 * Responsive: all fixed px values replaced with fs()/ms().
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, FlatList, RefreshControl, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSession } from '../../src/auth/useSession';
import { loadCached } from '../../src/sync/reference';
import { todayPunchStates } from '../../src/db/outbox';
import { loadDays } from '../../src/features/attendance/punch';
import type { MemberDto, DayRow, MemberStatus } from '../../src/api/types';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../../src/components/theme';
import SkeletonLoader from '../../src/components/SkeletonLoader';

// ─── helpers ──────────────────────────────────────────────────────────────────
function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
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

type Tab = 'today' | 'history';

// ─── Today row ────────────────────────────────────────────────────────────────
interface TodayRow {
  member: MemberDto;
  status: 'present' | 'left' | 'absent';
  punchInTime: string | null;
  punchOutTime: string | null;
  lateMin: number | null;
}

const TodayRowItem = memo(function TodayRowItem({ row }: { row: TodayRow }) {
  const statusColor =
    row.status === 'present' ? colors.success :
    row.status === 'left'    ? colors.neutral : colors.danger;

  const statusLabel =
    row.status === 'present' ? 'Present' :
    row.status === 'left'    ? 'Left'    : 'Absent';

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
        {(row.punchInTime || row.punchOutTime) && (
          <Text style={styles.times}>
            {row.punchInTime  ? `In ${fmtTime(row.punchInTime)}` : ''}
            {row.punchInTime && row.punchOutTime ? '  ·  ' : ''}
            {row.punchOutTime ? `Out ${fmtTime(row.punchOutTime)}` : ''}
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
  const { state } = useSession();
  const [tab, setTab] = useState<Tab>('today');

  const [todayRows,    setTodayRows]    = useState<TodayRow[]>([]);
  const [todayBatch,   setTodayBatch]   = useState<string>('');
  const [sessionStart, setSessionStart] = useState<string | null>(null);
  const [todayBusy,    setTodayBusy]    = useState(false);

  const [histRows,  setHistRows]  = useState<DayRow[]>([]);
  const [memberMap, setMemberMap] = useState<Record<string, MemberDto>>({});
  const [histBusy,  setHistBusy]  = useState(false);
  const [histError, setHistError] = useState<string | null>(null);

  const loadToday = useCallback(async () => {
    setTodayBusy(true);
    try {
      const cached = await loadCached();
      const assignedIds = state.user?.assignedBatchIds;
      const batch = assignedIds == null
        ? cached.batches[0]
        : cached.batches.find((b) => assignedIds.includes(b.id));

      if (!batch) { setTodayRows([]); setTodayBatch(''); return; }
      setTodayBatch(batch.name);

      const today   = istDayKey(utcNowIso());
      const members = cached.members.filter((m) => m.batchId === batch.id);
      const ids     = members.map((m) => m.id);

      const [states, { getSessionStart }] = await Promise.all([
        todayPunchStates(ids, today),
        import('../../src/db/outbox'),
      ]);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);

      const rows: TodayRow[] = members.map((m) => {
        const ps     = states.get(m.id);
        const inTime = ps?.punchInTime ?? null;
        let lateMin: number | null = null;
        if (inTime && start) {
          const diff = (new Date(inTime).getTime() - new Date(start).getTime()) / 60_000;
          if (diff > 15) lateMin = Math.round(diff - 15);
        }
        const status: TodayRow['status'] =
          ps?.punchedOut ? 'left' :
          ps?.punchedIn  ? 'present' : 'absent';
        return { member: m, status, punchInTime: inTime, punchOutTime: ps?.punchOutTime ?? null, lateMin };
      });

      rows.sort((a, b) => {
        const order = { present: 0, left: 1, absent: 2 };
        return order[a.status] - order[b.status];
      });
      setTodayRows(rows);
    } finally {
      setTodayBusy(false);
    }
  }, [state.user]);

  const loadHistory = useCallback(async () => {
    setHistBusy(true);
    setHistError(null);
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

      const rows = await loadDays(bid, istDaysAgo(29), istDaysAgo(0));
      setHistRows(rows);
    } catch {
      setHistError('Could not load history — check connection and try again.');
    } finally {
      setHistBusy(false);
    }
  }, [state.user]);

  useEffect(() => { void loadToday(); }, [loadToday]);
  useEffect(() => { if (tab === 'history') void loadHistory(); }, [tab, loadHistory]);

  const { presentN, leftN, absentN } = useMemo(() => ({
    presentN: todayRows.filter((r) => r.status === 'present').length,
    leftN:    todayRows.filter((r) => r.status === 'left').length,
    absentN:  todayRows.filter((r) => r.status === 'absent').length,
  }), [todayRows]);

  const histItems = useMemo(() => {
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
      items.push({ kind: 'header', key: `h-${day}`, label: dayHeaderLabel(day), count: dayRows.length });
      for (const r of dayRows) {
        const member = memberMap[r.memberId];
        items.push({
          kind: 'row',
          key: `${r.memberId}-${r.day}`,
          memberId: r.memberId,
          name: member ? `${member.firstName} ${member.lastName ?? ''}`.trim() : r.memberId.slice(0, 8),
          timeLabel: `${fmtTime(r.firstIn ?? null)} – ${fmtTime(r.lastOut ?? null)}`,
          statusLabel: r.attendanceStatus,
          statusColor:
            r.attendanceStatus === 'present'   ? colors.success :
            r.attendanceStatus === 'partial'   ? colors.warning :
            r.attendanceStatus === 'corrected' ? '#7c3aed' : colors.danger,
          msLabel: memberStatusLabel(r.memberStatus ?? member?.status),
          msColor: memberStatusColor(r.memberStatus ?? member?.status),
        });
      }
    }
    return items;
  }, [histRows, memberMap]);

  const renderHistItem = useCallback(({ item }: { item: HistItem }) =>
    item.kind === 'header'
      ? <HistHeaderItem item={item} />
      : <HistRowItem item={item} />, []);

  const renderTodayItem = useCallback(
    ({ item }: { item: TodayRow }) => <TodayRowItem row={item} />, []);

  const todayKeyExtractor = useCallback((r: TodayRow) => r.member.id, []);
  const histKeyExtractor   = useCallback((i: HistItem) => i.key, []);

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
                  ? `Session started ${fmtTime(sessionStart)}`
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

          {todayRows.length > 0 && (
            <View style={styles.summaryRow}>
              {[
                { label: 'Present', count: presentN, color: colors.success },
                { label: 'Left',    count: leftN,    color: colors.neutral },
                { label: 'Absent',  count: absentN,  color: colors.danger },
              ].map(({ label, count, color }) => (
                <View key={label} style={[styles.summaryPill, { borderColor: color }]}>
                  <Text style={[styles.summaryNum, { color }]}>{count}</Text>
                  <Text style={styles.summaryLbl}>{label}</Text>
                </View>
              ))}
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
                    <RefreshControl refreshing={todayBusy} onRefresh={loadToday} tintColor={colors.primary} />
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
                      <RefreshControl refreshing={histBusy} onRefresh={loadHistory} tintColor={colors.primary} />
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

  tabBar:       {
    flexDirection: 'row',
    backgroundColor: colors.card,
    borderBottomWidth: 1, borderBottomColor: colors.border,
    paddingHorizontal: spacing.h,
    paddingVertical: ms(8),
    gap: ms(8),
  },
  tab:          {
    flex: 1,
    paddingVertical: ms(10),
    alignItems: 'center',
    borderRadius: radius.button,
    backgroundColor: colors.bg,
    // Minimum touch target
    minHeight: ms(40),
    justifyContent: 'center',
  },
  tabActive:    { backgroundColor: colors.primary },
  tabTxt:       { fontSize: fs(13), fontWeight: weight.label, color: colors.textMuted },
  tabTxtActive: { color: '#ffffff', fontWeight: weight.heading },

  sessionBar:   {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: colors.card,
    paddingHorizontal: spacing.h, paddingVertical: ms(10),
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  sessionBatch: { fontWeight: weight.heading, fontSize: fs(14), color: colors.text },
  sessionTime:  { fontSize: fs(12), color: colors.textMuted, marginTop: ms(2) },
  refreshBtn:   { padding: ms(8), alignItems: 'center', justifyContent: 'center', flexShrink: 0 },

  summaryRow:   {
    flexDirection: 'row', gap: ms(10),
    paddingHorizontal: spacing.h, paddingVertical: ms(10),
    backgroundColor: colors.card,
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  summaryPill:  {
    flex: 1,
    alignItems: 'center',
    borderWidth: 1.5,
    borderRadius: radius.button + 2,
    paddingVertical: ms(8),
    backgroundColor: colors.card,
    minWidth: 0,
  },
  summaryNum:   { fontSize: fs(20), fontWeight: weight.number },
  summaryLbl:   { fontSize: fs(11), color: colors.textMuted, marginTop: ms(1), fontWeight: weight.label },

  listRow:      {
    flexDirection: 'row', alignItems: 'center', gap: ms(10),
    backgroundColor: colors.card,
    paddingHorizontal: spacing.h, paddingVertical: spacing.v,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  dot:          { width: ms(10), height: ms(10), borderRadius: ms(5), flexShrink: 0 },

  histHeader:        {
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
