/**
 * Session screen — attendance marking for one batch.
 *
 * Attendance rules:
 *   • Trainer taps "Start Session & Mark All Present" (or individual In).
 *     → Session start time is recorded once per day (idempotent).
 *   • Within 15-min grace window:
 *     → Any student marked In gets reason = 'on_time', full attendance.
 *   • After grace closes:
 *     → Late arrivals get reason = 'late_Xmin' (X = minutes past grace end).
 *     → Their attendance % is docked proportionally on the server side.
 *   • "Mark All Left" closes the session for all currently-present students.
 *
 * Edge cases handled:
 *   • Student marked In before session start (trainer taps individual first):
 *     reason = 'early' — server treats as on_time.
 *   • Double-tap guard on every button (inFlightPunches ref + disabled state).
 *   • Bulk ops guarded by bulkBusy ref to block concurrent taps.
 *   • Dropout students shown dimmed, punch buttons hidden.
 *   • Transferred / completed shown with status badge, still punchable.
 *   • Offline: punches queue in SQLite outbox; "Sync now" drains manually.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, RefreshControl, SectionList,
  StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import type { BatchDto, MemberDto } from '../../src/api/types';
import {
  captureBulkPunchIn, captureBulkPunchOut, capturePunch, GRACE_MINUTES,
} from '../../src/features/attendance/punch';
import { loadCached, refreshReference } from '../../src/sync/reference';
import {
  pendingCount, todayPunchStates, getSessionStart,
  type MemberPunchState,
} from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';

function isActive(m: MemberDto) {
  return !m.status || m.status === 'active';
}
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
    case 'dropout':     return '#dc2626';
    case 'transferred': return '#d97706';
    case 'completed':   return '#059669';
    default:            return '#6b7280';
  }
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function SessionScreen() {
  const { batchId } = useLocalSearchParams<{ batchId: string }>();
  const router = useRouter();

  const [batch, setBatch] = useState<BatchDto | null>(null);
  const [members, setMembers] = useState<MemberDto[]>([]);
  const [punchStates, setPunchStates] = useState<Map<string, MemberPunchState>>(new Map());
  const [sessionStart, setSessionStart] = useState<string | null>(null);
  const [graceSecsLeft, setGraceSecsLeft] = useState<number | null>(null);
  const [pending, setPending] = useState(0);
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState<{ text: string; type: 'info' | 'warn' | 'ok' } | null>(null);

  const bulkBusy = useRef(false);
  const inFlightPunches = useRef<Set<string>>(new Set());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Network ────────────────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) => {
      setOnline(s.isConnected === true && s.isInternetReachable !== false);
    });
    return unsub;
  }, []);

  // ── Toast ──────────────────────────────────────────────────────────────────
  function flash(text: string, type: 'info' | 'warn' | 'ok' = 'info') {
    setNotice({ text, type });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  // ── Punch-state refresh ────────────────────────────────────────────────────
  const refreshPunchStates = useCallback(async (mems: MemberDto[]) => {
    if (!batchId) return;
    const today = istDayKey(utcNowIso());
    const ids = mems.filter((m) => m.batchId === batchId).map((m) => m.id);
    if (ids.length === 0) { setPunchStates(new Map()); setSessionStart(null); return; }
    const [states, start] = await Promise.all([
      todayPunchStates(ids, today),
      getSessionStart(batchId, today),
    ]);
    setPunchStates(states);
    setSessionStart(start);
  }, [batchId]);

  // ── Load data ──────────────────────────────────────────────────────────────
  const reload = useCallback(async () => {
    if (!batchId) return;
    setBusy(true);
    try {
      const cached = await loadCached();
      const b = cached.batches.find((x) => x.id === batchId) ?? null;
      setBatch(b);
      setMembers(cached.members.filter((m) => m.batchId === batchId));
      await refreshPunchStates(cached.members);
      setPending(await pendingCount());
      try {
        await refreshReference(batchId);
        const fresh = await loadCached();
        const fb = fresh.batches.find((x) => x.id === batchId) ?? null;
        setBatch(fb);
        setMembers(fresh.members.filter((m) => m.batchId === batchId));
        await refreshPunchStates(fresh.members);
      } catch {
        flash('Showing cached data — could not reach server.', 'warn');
      }
    } finally {
      setBusy(false);
    }
  }, [batchId, refreshPunchStates]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Grace countdown ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!sessionStart) { setGraceSecsLeft(null); return; }
    function tick() {
      const elapsed = Date.now() - new Date(sessionStart!).getTime();
      const left = GRACE_MINUTES * 60_000 - elapsed;
      setGraceSecsLeft(left > 0 ? Math.ceil(left / 1_000) : null);
    }
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [sessionStart]);

  // ── Derived ────────────────────────────────────────────────────────────────
  const { activeMembers, inactiveMembers } = useMemo(() => {
    const active   = members.filter(isActive);
    const inactive = members.filter((m) => !isActive(m));
    return { activeMembers: active, inactiveMembers: inactive };
  }, [members]);

  const { inCount, outCount } = useMemo(() => {
    let inC = 0, outC = 0;
    for (const m of activeMembers) {
      const s = punchStates.get(m.id);
      if (s?.punchedIn)  inC++;
      if (s?.punchedOut) outC++;
    }
    return { inCount: inC, outCount: outC };
  }, [activeMembers, punchStates]);

  const sessionOpen   = sessionStart !== null;
  const graceOpen     = graceSecsLeft !== null;
  const graceClosed   = sessionOpen && !graceOpen;

  // ── Actions ────────────────────────────────────────────────────────────────

  /** First tap of the day: start session and mark everyone present in one go. */
  async function startSessionAndMarkAll() {
    if (bulkBusy.current || !batch) return;
    // If session already started, confirm before re-marking
    if (sessionOpen) {
      const unmarkedCount = activeMembers.filter((m) => !punchStates.get(m.id)?.punchedIn).length;
      if (unmarkedCount === 0) { flash('All students already marked present.', 'ok'); return; }
    }
    const freshCache = await loadCached();
    const freshActive = freshCache.members.filter(
      (m) => m.batchId === batch.id && isActive(m),
    );
    const today = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const unmarked = freshActive.filter((m) => !freshStates.get(m.id)?.punchedIn);
    if (unmarked.length === 0) { flash('All students already marked present.', 'ok'); return; }

    bulkBusy.current = true;
    try {
      await captureBulkPunchIn(unmarked, batch);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);
      setPending(await pendingCount());
      await refreshPunchStates(freshCache.members);
      flash(`${unmarked.length} students marked present. Session started.`, 'ok');
    } finally {
      bulkBusy.current = false;
    }
  }

  async function markAllLeft() {
    if (bulkBusy.current || !batch) return;
    const freshCache = await loadCached();
    const freshActive = freshCache.members.filter(
      (m) => m.batchId === batch.id && isActive(m),
    );
    const today = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const present = freshActive.filter(
      (m) => freshStates.get(m.id)?.punchedIn && !freshStates.get(m.id)?.punchedOut,
    );
    if (present.length === 0) { flash('No students currently present.', 'warn'); return; }

    Alert.alert(
      'Mark All Left',
      `Mark ${present.length} present student${present.length !== 1 ? 's' : ''} as left?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Mark Left', style: 'destructive',
          onPress: async () => {
            bulkBusy.current = true;
            try {
              await captureBulkPunchOut(present, batch);
              setPending(await pendingCount());
              await refreshPunchStates(freshCache.members);
              flash(`${present.length} students marked left.`, 'ok');
            } finally {
              bulkBusy.current = false;
            }
          },
        },
      ],
    );
  }

  async function punchMember(member: MemberDto, kind: 'punch_in' | 'punch_out') {
    const key = `${member.id}:${kind}`;
    if (inFlightPunches.current.has(key) || !batch) return;
    inFlightPunches.current.add(key);
    try {
      const outcome = await capturePunch({ kind, member, batch });
      setPending(outcome.pendingAfter);
      const freshCache = await loadCached();
      await refreshPunchStates(freshCache.members);

      // After an individual late punch-in, show how late
      if (kind === 'punch_in' && graceClosed && sessionStart) {
        const diffMin = (Date.now() - new Date(sessionStart).getTime()) / 60_000;
        const lateMin = Math.round(diffMin - GRACE_MINUTES);
        flash(`${member.firstName} marked in — ${lateMin}m late`, 'warn');
      }
    } finally {
      inFlightPunches.current.delete(key);
    }
  }

  // ── Late arrival percentage calculation ───────────────────────────────────
  /**
   * Server will dock attendance proportionally based on how late the student arrived.
   * We show an estimate in the UI: (session duration - late minutes) / session duration.
   * Session duration assumed 7h (420 min) for Anudip batches.
   * This is informational only — server is authoritative.
   */
  const SESSION_DURATION_MIN = 420;
  function lateAttendancePct(punchInIso: string): number {
    if (!sessionStart) return 100;
    const diffMin = (new Date(punchInIso).getTime() - new Date(sessionStart).getTime()) / 60_000;
    const lateMin = Math.max(0, diffMin - GRACE_MINUTES);
    const pct = ((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100;
    return Math.max(0, Math.round(pct));
  }

  // ── Member row ─────────────────────────────────────────────────────────────
  function punchRow(item: MemberDto) {
    const active    = isActive(item);
    const isDropout = item.status === 'dropout';
    const ps        = punchStates.get(item.id);
    const punchedIn  = ps?.punchedIn  ?? false;
    const punchedOut = ps?.punchedOut ?? false;

    // Compute late info
    let lateMin: number | null = null;
    let attPct: number | null = null;
    if (punchedIn && sessionStart && ps?.punchInTime) {
      const diff = (new Date(ps.punchInTime).getTime() - new Date(sessionStart).getTime()) / 60_000;
      if (diff > GRACE_MINUTES) {
        lateMin    = Math.round(diff - GRACE_MINUTES);
        attPct     = lateAttendancePct(ps.punchInTime);
      }
    }

    // Historical attendance % colour
    const histPct   = item.attendancePercentage ?? null;
    const histColor = histPct == null ? '#9ca3af'
      : histPct >= 75 ? '#059669'
      : histPct >= 50 ? '#d97706'
      : '#dc2626';

    return (
      <View style={[styles.row, !active && styles.rowInactive]}>
        {/* Left: student info */}
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text style={[styles.name, isDropout && styles.nameDropout]}>
              {item.firstName} {item.lastName ?? ''}
            </Text>
            {isDropout && (
              <View style={[styles.badge, { backgroundColor: '#dc2626' }]}>
                <Text style={styles.badgeText}>Dropout</Text>
              </View>
            )}
            {!isDropout && item.status && item.status !== 'active' && (
              <View style={[styles.badge, { backgroundColor: statusColor(item.status) }]}>
                <Text style={styles.badgeText}>{statusLabel(item.status)}</Text>
              </View>
            )}
            {lateMin !== null && (
              <View style={styles.lateBadge}>
                <Text style={styles.lateBadgeText}>
                  {lateMin}m late {attPct !== null ? `· ~${attPct}%` : ''}
                </Text>
              </View>
            )}
          </View>

          <View style={styles.metaRow}>
            <Text style={styles.code}>{item.code}</Text>
            {histPct !== null && (
              <Text style={[styles.pct, { color: histColor }]}>{histPct.toFixed(0)}% hist.</Text>
            )}
          </View>

          {(punchedIn || punchedOut) && (
            <Text style={styles.timeNote}>
              {punchedIn  ? `In ${formatIst(ps?.punchInTime)}`   : ''}
              {punchedIn && punchedOut ? '  ·  ' : ''}
              {punchedOut ? `Out ${formatIst(ps?.punchOutTime)}` : ''}
            </Text>
          )}
        </View>

        {/* Right: punch buttons */}
        {!isDropout ? (
          <View style={styles.btnGroup}>
            <TouchableOpacity
              style={[styles.btn, punchedIn && styles.btnDone]}
              onPress={() => void punchMember(item, 'punch_in')}
              disabled={punchedIn}
            >
              <Text style={[styles.btnTxt, punchedIn && styles.btnTxtDone]}>
                {punchedIn ? '✓ In' : 'In'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.btn,
                (!punchedIn || punchedOut) && styles.btnOff,
                punchedOut && styles.btnDone,
              ]}
              onPress={() => void punchMember(item, 'punch_out')}
              disabled={!punchedIn || punchedOut}
            >
              <Text style={[
                styles.btnTxt,
                (!punchedIn || punchedOut) && styles.btnTxtOff,
                punchedOut && styles.btnTxtDone,
              ]}>
                {punchedOut ? '✓ Out' : 'Out'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <Text style={[styles.inactiveNote, { color: '#dc2626' }]}>Dropout</Text>
        )}
      </View>
    );
  }

  // ── Sections ───────────────────────────────────────────────────────────────
  const sections = useMemo(() => {
    // Within active members: sort punched-out last, then not-yet-in, then in
    const punchedOut  = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedOut);
    const punchedIn   = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedIn && !punchStates.get(m.id)?.punchedOut);
    const notPunched  = activeMembers.filter((m) => !punchStates.get(m.id)?.punchedIn);

    const s: { title: string; data: MemberDto[] }[] = [];
    if (notPunched.length)   s.push({ title: `Not yet marked (${notPunched.length})`,  data: notPunched });
    if (punchedIn.length)    s.push({ title: `Present (${punchedIn.length})`,           data: punchedIn });
    if (punchedOut.length)   s.push({ title: `Left (${punchedOut.length})`,             data: punchedOut });
    if (inactiveMembers.length) s.push({ title: `Inactive (${inactiveMembers.length})`, data: inactiveMembers });
    return s;
  }, [activeMembers, inactiveMembers, punchStates]);

  // ── Grace display ──────────────────────────────────────────────────────────
  const graceDisplay = graceSecsLeft !== null
    ? `${Math.floor(graceSecsLeft / 60)}m ${graceSecsLeft % 60}s left`
    : null;

  const toastBg = notice?.type === 'ok'   ? '#059669'
                : notice?.type === 'warn' ? '#b45309'
                : '#1f2937';

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>
      {/* Back header */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn}>
          <Text style={styles.backTxt}>← Back</Text>
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={styles.heading} numberOfLines={1}>
            {batch?.name ?? 'Loading…'}
          </Text>
          <Text style={styles.subheading}>{batch?.code ?? ''}</Text>
        </View>
        <TouchableOpacity onPress={() =>
          void drainOutbox().then((r) =>
            flash(`Uploaded ${r.uploaded}${r.failed > 0 ? `, ${r.failed} failed` : ''}`, 'ok')
          )
        }>
          <Text style={[styles.syncBtn, pending > 0 && styles.syncBtnPending]}>
            {pending > 0 ? `${pending} ↑` : '✓'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Grace / status banner */}
      {sessionOpen && (
        <View style={[styles.graceBanner, graceClosed && styles.graceBannerClosed]}>
          {graceDisplay
            ? <>
                <Text style={styles.graceBannerTitle}>🟢 Grace window open</Text>
                <Text style={styles.graceBannerSub}>
                  Students arriving within {graceDisplay} get full attendance
                </Text>
              </>
            : <>
                <Text style={styles.graceBannerTitle}>🔴 Grace window closed</Text>
                <Text style={styles.graceBannerSub}>
                  Latecomers will have attendance docked by minutes late
                </Text>
              </>
          }
        </View>
      )}

      {!sessionOpen && (
        <View style={styles.notStartedBanner}>
          <Text style={styles.notStartedText}>
            Session not started. Tap "Start Session" to open the grace window.
          </Text>
        </View>
      )}

      {/* Stats bar */}
      <View style={styles.statsBar}>
        <View style={styles.statItem}>
          <Text style={styles.statNum}>{activeMembers.length}</Text>
          <Text style={styles.statLbl}>Enrolled</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={[styles.statNum, { color: '#2563eb' }]}>{inCount}</Text>
          <Text style={styles.statLbl}>Present</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={[styles.statNum, { color: '#dc2626' }]}>
            {activeMembers.length - inCount}
          </Text>
          <Text style={styles.statLbl}>Absent</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={[styles.statNum, { color: '#6b7280' }]}>{outCount}</Text>
          <Text style={styles.statLbl}>Left</Text>
        </View>
      </View>

      {/* Action buttons */}
      <View style={styles.actionRow}>
        <TouchableOpacity
          style={[
            styles.primaryBtn,
            inCount === activeMembers.length && activeMembers.length > 0 && styles.primaryBtnDone,
          ]}
          onPress={() => void startSessionAndMarkAll()}
          disabled={busy}
        >
          <Text style={styles.primaryBtnTxt}>
            {!sessionOpen
              ? '▶ Start Session & Mark All Present'
              : inCount === activeMembers.length && activeMembers.length > 0
                ? '✓ All Present'
                : `Mark Remaining ${activeMembers.length - inCount} Present`}
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[
            styles.secondaryBtn,
            (inCount === 0 || outCount === inCount) && styles.secondaryBtnOff,
          ]}
          onPress={() => void markAllLeft()}
          disabled={inCount === 0 || outCount === inCount}
        >
          <Text style={styles.secondaryBtnTxt}>
            {outCount > 0 && outCount === inCount ? '✓ All Left' : 'Mark All Left'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Student list */}
      <SectionList
        sections={sections}
        keyExtractor={(m) => m.id}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} />}
        renderSectionHeader={({ section: { title } }) => (
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{title}</Text>
          </View>
        )}
        renderItem={({ item }) => punchRow(item)}
        ListEmptyComponent={
          busy
            ? <ActivityIndicator style={{ marginTop: 32 }} />
            : <Text style={styles.empty}>No students in this batch.</Text>
        }
        initialNumToRender={30}
        maxToRenderPerBatch={30}
        windowSize={10}
        removeClippedSubviews
        stickySectionHeadersEnabled
      />

      {notice && (
        <View style={[styles.toast, { backgroundColor: toastBg }]}>
          <Text style={styles.toastTxt}>{notice.text}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },

  topBar: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 12, paddingTop: 12, paddingBottom: 8,
    borderBottomWidth: 1, borderBottomColor: '#e5e7eb',
  },
  backBtn: { paddingRight: 4 },
  backTxt: { color: '#2563eb', fontWeight: '600', fontSize: 15 },
  heading: { fontWeight: '700', fontSize: 15, color: '#111' },
  subheading: { fontSize: 11, color: '#6b7280' },
  syncBtn: { color: '#059669', fontWeight: '700', fontSize: 15, paddingLeft: 4 },
  syncBtnPending: { color: '#b45309' },

  graceBanner: {
    backgroundColor: '#dcfce7', paddingHorizontal: 14, paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: '#bbf7d0',
  },
  graceBannerClosed: { backgroundColor: '#f3f4f6', borderBottomColor: '#e5e7eb' },
  graceBannerTitle: { fontWeight: '700', fontSize: 13, color: '#111' },
  graceBannerSub:   { fontSize: 12, color: '#374151', marginTop: 1 },

  notStartedBanner: {
    backgroundColor: '#fef9c3', paddingHorizontal: 14, paddingVertical: 8,
    borderBottomWidth: 1, borderBottomColor: '#fde68a',
  },
  notStartedText: { fontSize: 12, color: '#78350f' },

  statsBar: {
    flexDirection: 'row', backgroundColor: '#f8fafc',
    borderBottomWidth: 1, borderBottomColor: '#e5e7eb',
    paddingVertical: 10,
  },
  statItem:    { flex: 1, alignItems: 'center' },
  statNum:     { fontSize: 20, fontWeight: '800', color: '#111' },
  statLbl:     { fontSize: 11, color: '#6b7280', marginTop: 1 },
  statDivider: { width: 1, backgroundColor: '#e5e7eb', marginVertical: 4 },

  actionRow: { flexDirection: 'row', gap: 8, padding: 10 },
  primaryBtn: {
    flex: 2, backgroundColor: '#2563eb', borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  primaryBtnDone: { backgroundColor: '#059669' },
  primaryBtnTxt:  { color: '#fff', fontWeight: '700', fontSize: 14 },
  secondaryBtn: {
    flex: 1, borderWidth: 2, borderColor: '#2563eb', borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  secondaryBtnOff: { borderColor: '#d1d5db', opacity: 0.5 },
  secondaryBtnTxt: { color: '#2563eb', fontWeight: '700', fontSize: 14 },

  sectionHeader: {
    backgroundColor: '#f3f4f6', paddingHorizontal: 12, paddingVertical: 5,
    borderBottomWidth: 1, borderBottomColor: '#e5e7eb',
  },
  sectionTitle: { fontSize: 12, fontWeight: '700', color: '#374151' },

  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 11, paddingHorizontal: 12,
    borderBottomWidth: 1, borderBottomColor: '#f3f4f6', gap: 8,
  },
  rowInactive: { opacity: 0.55 },
  nameRow:     { flexDirection: 'row', alignItems: 'center', gap: 5, flexWrap: 'wrap' },
  name:        { fontWeight: '600', fontSize: 14, color: '#111' },
  nameDropout: { color: '#dc2626' },
  metaRow:     { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 },
  code:        { color: '#6b7280', fontSize: 12 },
  pct:         { fontSize: 12, fontWeight: '700' },
  timeNote:    { color: '#9ca3af', fontSize: 11, marginTop: 2 },

  badge:         { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  badgeText:     { color: '#fff', fontSize: 10, fontWeight: '700' },
  lateBadge:     { backgroundColor: '#fef3c7', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  lateBadgeText: { color: '#b45309', fontSize: 10, fontWeight: '700' },
  inactiveNote:  { fontSize: 12, fontWeight: '600' },

  btnGroup: { flexDirection: 'row', gap: 6 },
  btn: {
    borderWidth: 1.5, borderColor: '#2563eb', borderRadius: 8,
    paddingHorizontal: 12, paddingVertical: 6, minWidth: 48, alignItems: 'center',
  },
  btnTxt:     { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  btnDone:    { backgroundColor: '#059669', borderColor: '#059669' },
  btnTxtDone: { color: '#fff' },
  btnOff:     { borderColor: '#d1d5db' },
  btnTxtOff:  { color: '#d1d5db' },

  empty: { color: '#9ca3af', textAlign: 'center', marginTop: 32, fontSize: 14 },

  toast: {
    position: 'absolute', bottom: 16, left: 16, right: 16,
    borderRadius: 10, padding: 12,
  },
  toastTxt: { color: '#fff', textAlign: 'center', fontSize: 13, fontWeight: '500' },
});
