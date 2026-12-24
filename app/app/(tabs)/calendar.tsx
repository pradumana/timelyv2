/**
 * Calendar / History screen
 *
 * Two tabs:
 *   TODAY  — built entirely from the local SQLite outbox. Works offline,
 *             reflects every mark made this session instantly. Shows each
 *             student's status, check-in time, check-out time, late badge.
 *   HISTORY — 30-day attendance from the server. Falls back to a friendly
 *             message when offline.
 *
 * Data sources:
 *   • Today: todayPunchStates() + loadCached() — zero network calls.
 *   • History: GET /v1/attendance/days — requires auth + connectivity.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, FlatList, RefreshControl,
  ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useSession } from '../../src/auth/useSession';
import { loadCached } from '../../src/sync/reference';
import { todayPunchStates } from '../../src/db/outbox';
import { loadDays } from '../../src/features/attendance/punch';
import type { MemberDto, DayRow, MemberStatus } from '../../src/api/types';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';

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
    case 'dropout':     return '#dc2626';
    case 'transferred': return '#d97706';
    case 'completed':   return '#059669';
    default:            return '#6b7280';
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

type Tab = 'today' | 'history';

// ─── Today row ────────────────────────────────────────────────────────────────
interface TodayRow {
  member: MemberDto;
  status: 'present' | 'left' | 'absent';
  punchInTime: string | null;
  punchOutTime: string | null;
  lateMin: number | null;
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function CalendarScreen() {
  const { state } = useSession();
  const [tab, setTab] = useState<Tab>('today');

  // ── Today state ─────────────────────────────────────────────────────────────
  const [todayRows,    setTodayRows]    = useState<TodayRow[]>([]);
  const [todayBatch,   setTodayBatch]   = useState<string>('');
  const [sessionStart, setSessionStart] = useState<string | null>(null);
  const [todayBusy,    setTodayBusy]    = useState(false);

  // ── History state ────────────────────────────────────────────────────────────
  const [histRows,  setHistRows]  = useState<DayRow[]>([]);
  const [memberMap, setMemberMap] = useState<Record<string, MemberDto>>({});
  const [histBusy,  setHistBusy]  = useState(false);
  const [histError, setHistError] = useState<string | null>(null);

  // ── Load today from outbox ────────────────────────────────────────────────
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

      // Sort: present first, then left, then absent
      rows.sort((a, b) => {
        const order = { present: 0, left: 1, absent: 2 };
        return order[a.status] - order[b.status];
      });

      setTodayRows(rows);
    } finally {
      setTodayBusy(false);
    }
  }, [state.user]);

  // ── Load history from server ──────────────────────────────────────────────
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

  // ── Today summary counts ──────────────────────────────────────────────────
  const { presentN, leftN, absentN } = useMemo(() => ({
    presentN: todayRows.filter((r) => r.status === 'present').length,
    leftN:    todayRows.filter((r) => r.status === 'left').length,
    absentN:  todayRows.filter((r) => r.status === 'absent').length,
  }), [todayRows]);

  // ── Render today row ──────────────────────────────────────────────────────
  function renderTodayRow({ item: r }: { item: TodayRow }) {
    const statusColor =
      r.status === 'present' ? '#059669' :
      r.status === 'left'    ? '#6b7280' : '#dc2626';

    const statusLabel =
      r.status === 'present' ? 'Present' :
      r.status === 'left'    ? 'Left'    : 'Absent';

    const msLabel = memberStatusLabel(r.member.status);

    return (
      <View style={styles.todayRow}>
        {/* Status dot */}
        <View style={[styles.dot, { backgroundColor: statusColor }]} />

        {/* Info */}
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text style={styles.memberName}>
              {r.member.firstName} {r.member.lastName ?? ''}
            </Text>
            {msLabel && (
              <View style={[styles.miniTag, { backgroundColor: memberStatusColor(r.member.status) }]}>
                <Text style={styles.miniTagTxt}>{msLabel}</Text>
              </View>
            )}
            {r.lateMin !== null && (
              <View style={styles.lateTag}>
                <Text style={styles.lateTxt}>{r.lateMin}m late</Text>
              </View>
            )}
          </View>
          <Text style={styles.memberCode}>{r.member.code}</Text>
          {(r.punchInTime || r.punchOutTime) && (
            <Text style={styles.times}>
              {r.punchInTime  ? `In ${fmtTime(r.punchInTime)}` : ''}
              {r.punchInTime && r.punchOutTime ? '  ·  ' : ''}
              {r.punchOutTime ? `Out ${fmtTime(r.punchOutTime)}` : ''}
            </Text>
          )}
        </View>

        {/* Status chip */}
        <View style={[styles.statusChip, { backgroundColor: statusColor + '18' }]}>
          <Text style={[styles.statusChipTxt, { color: statusColor }]}>{statusLabel}</Text>
        </View>
      </View>
    );
  }

  // ── Render history row ────────────────────────────────────────────────────
  function renderHistRow({ item: r }: { item: DayRow }) {
    const member = memberMap[r.memberId];
    const msLabel = memberStatusLabel(r.memberStatus ?? member?.status);
    const attColor =
      r.attendanceStatus === 'present'   ? '#059669' :
      r.attendanceStatus === 'partial'   ? '#d97706' :
      r.attendanceStatus === 'corrected' ? '#7c3aed' : '#dc2626';

    return (
      <View style={styles.histRow}>
        <Text style={styles.histDay}>
          {new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: '2-digit', month: 'short', weekday: 'short' })
            .format(new Date(`${r.day}T00:00:00Z`))}
        </Text>
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text style={styles.memberName} numberOfLines={1}>
              {member ? `${member.firstName} ${member.lastName ?? ''}`.trim() : r.memberId.slice(0, 8)}
            </Text>
            {msLabel && (
              <View style={[styles.miniTag, { backgroundColor: memberStatusColor(r.memberStatus ?? member?.status) }]}>
                <Text style={styles.miniTagTxt}>{msLabel}</Text>
              </View>
            )}
          </View>
          <Text style={styles.times}>
            {formatIst(r.firstIn ?? null)} → {formatIst(r.lastOut ?? null)}
          </Text>
        </View>
        <View style={[styles.statusChip, { backgroundColor: attColor + '18' }]}>
          <Text style={[styles.statusChipTxt, { color: attColor, textTransform: 'capitalize' }]}>
            {r.attendanceStatus}
          </Text>
        </View>
      </View>
    );
  }

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>

      {/* Tab bar */}
      <View style={styles.tabBar}>
        {(['today', 'history'] as Tab[]).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tab, tab === t && styles.tabActive]}
            onPress={() => setTab(t)}
          >
            <Text style={[styles.tabTxt, tab === t && styles.tabTxtActive]}>
              {t === 'today' ? "Today's Session" : '30-Day History'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* ── TODAY tab ── */}
      {tab === 'today' && (
        <>
          {/* Batch + session info */}
          <View style={styles.sessionBar}>
            <View style={{ flex: 1 }}>
              <Text style={styles.sessionBatch}>{todayBatch || 'No batch'}</Text>
              <Text style={styles.sessionTime}>
                {sessionStart
                  ? `Session started ${fmtTime(sessionStart)}`
                  : 'Session not started today'}
              </Text>
            </View>
            <TouchableOpacity onPress={() => void loadToday()} style={styles.refreshBtn}>
              <Text style={styles.refreshTxt}>↻</Text>
            </TouchableOpacity>
          </View>

          {/* Summary pills */}
          {todayRows.length > 0 && (
            <View style={styles.summaryRow}>
              {[
                { label: 'Present', count: presentN, color: '#059669' },
                { label: 'Left',    count: leftN,    color: '#6b7280' },
                { label: 'Absent',  count: absentN,  color: '#dc2626' },
              ].map(({ label, count, color }) => (
                <View key={label} style={[styles.summaryPill, { borderColor: color }]}>
                  <Text style={[styles.summaryNum, { color }]}>{count}</Text>
                  <Text style={styles.summaryLbl}>{label}</Text>
                </View>
              ))}
            </View>
          )}

          {todayBusy
            ? <ActivityIndicator style={{ marginTop: 32 }} />
            : todayRows.length === 0
              ? <Text style={styles.empty}>No attendance marked today yet.</Text>
              : (
                <FlatList
                  data={todayRows}
                  keyExtractor={(r) => r.member.id}
                  renderItem={renderTodayRow}
                  refreshControl={<RefreshControl refreshing={todayBusy} onRefresh={loadToday} />}
                  initialNumToRender={30}
                  maxToRenderPerBatch={30}
                  removeClippedSubviews
                  contentContainerStyle={{ paddingBottom: 24 }}
                />
              )
          }
        </>
      )}

      {/* ── HISTORY tab ── */}
      {tab === 'history' && (
        <>
          {histBusy && histRows.length === 0
            ? <ActivityIndicator style={{ marginTop: 32 }} />
            : histError
              ? (
                <View style={styles.errorBox}>
                  <Text style={styles.errorTxt}>{histError}</Text>
                  <TouchableOpacity onPress={() => void loadHistory()} style={styles.retryBtn}>
                    <Text style={styles.retryTxt}>Retry</Text>
                  </TouchableOpacity>
                </View>
              )
              : histRows.length === 0
                ? <Text style={styles.empty}>No history yet — attendance syncs here after session.</Text>
                : (
                  <FlatList
                    data={histRows}
                    keyExtractor={(r) => `${r.memberId}-${r.day}`}
                    renderItem={renderHistRow}
                    refreshControl={<RefreshControl refreshing={histBusy} onRefresh={loadHistory} />}
                    initialNumToRender={30}
                    maxToRenderPerBatch={30}
                    removeClippedSubviews
                    contentContainerStyle={{ paddingBottom: 24 }}
                  />
                )
          }
        </>
      )}
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f8fafc' },

  tabBar:       { flexDirection: 'row', backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#e5e7eb' },
  tab:          { flex: 1, paddingVertical: 12, alignItems: 'center' },
  tabActive:    { borderBottomWidth: 2, borderBottomColor: '#2563eb' },
  tabTxt:       { fontSize: 13, fontWeight: '600', color: '#6b7280' },
  tabTxtActive: { color: '#2563eb' },

  sessionBar:  { flexDirection: 'row', alignItems: 'center', backgroundColor: '#fff', paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#e5e7eb' },
  sessionBatch:{ fontWeight: '700', fontSize: 14, color: '#111' },
  sessionTime: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  refreshBtn:  { padding: 8 },
  refreshTxt:  { fontSize: 20, color: '#2563eb' },

  summaryRow:  { flexDirection: 'row', gap: 10, paddingHorizontal: 14, paddingVertical: 10, backgroundColor: '#fff', borderBottomWidth: 1, borderBottomColor: '#e5e7eb' },
  summaryPill: { flex: 1, alignItems: 'center', borderWidth: 1.5, borderRadius: 10, paddingVertical: 8 },
  summaryNum:  { fontSize: 22, fontWeight: '800' },
  summaryLbl:  { fontSize: 11, color: '#6b7280', marginTop: 1 },

  todayRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#fff', paddingHorizontal: 14, paddingVertical: 12,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  dot: { width: 10, height: 10, borderRadius: 5, flexShrink: 0 },

  histRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    backgroundColor: '#fff', paddingHorizontal: 14, paddingVertical: 11,
    borderBottomWidth: 1, borderBottomColor: '#f1f5f9',
  },
  histDay: { width: 72, fontSize: 11, color: '#6b7280', lineHeight: 16 },

  nameRow:    { flexDirection: 'row', alignItems: 'center', gap: 5, flexWrap: 'wrap' },
  memberName: { fontWeight: '600', fontSize: 13, color: '#111' },
  memberCode: { fontSize: 11, color: '#9ca3af', marginTop: 1 },
  times:      { fontSize: 11, color: '#9ca3af', marginTop: 2 },

  miniTag:    { borderRadius: 3, paddingHorizontal: 5, paddingVertical: 1 },
  miniTagTxt: { color: '#fff', fontSize: 9, fontWeight: '700' },
  lateTag:    { backgroundColor: '#fef3c7', borderRadius: 3, paddingHorizontal: 5, paddingVertical: 1 },
  lateTxt:    { color: '#b45309', fontSize: 9, fontWeight: '700' },

  statusChip:    { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  statusChipTxt: { fontSize: 11, fontWeight: '700' },

  errorBox:  { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  errorTxt:  { color: '#6b7280', textAlign: 'center', fontSize: 14, marginBottom: 16 },
  retryBtn:  { backgroundColor: '#2563eb', borderRadius: 10, paddingHorizontal: 24, paddingVertical: 10 },
  retryTxt:  { color: '#fff', fontWeight: '700' },
  empty:     { color: '#9ca3af', textAlign: 'center', marginTop: 48, fontSize: 14, paddingHorizontal: 24 },
});
