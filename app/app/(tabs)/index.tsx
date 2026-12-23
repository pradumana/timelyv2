import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, RefreshControl, SectionList,
  StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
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
import { useSession } from '../../src/auth/useSession';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';

type Cache = { batches: BatchDto[]; members: MemberDto[] };

// ─── Pure helpers (defined outside component — never recreated) ───────────────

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

export default function HomeScreen() {
  const { state } = useSession();
  const [cache, setCache] = useState<Cache>({ batches: [], members: [] });

  // Use a ref for batchId so async callbacks always read the current value
  // without being recreated every time batchId changes.
  const batchIdRef = useRef<string | null>(null);
  const [batchId, _setBatchId] = useState<string | null>(null);
  function setBatchId(id: string | null) {
    batchIdRef.current = id;
    _setBatchId(id);
  }

  const [busy, setBusy] = useState(false);
  // Prevent concurrent markAll executions (double-tap guard).
  const bulkBusy = useRef(false);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [punchStates, setPunchStates] = useState<Map<string, MemberPunchState>>(new Map());
  const [sessionStart, setSessionStart] = useState<string | null>(null);
  const [graceSecsLeft, setGraceSecsLeft] = useState<number | null>(null);

  // ── Network indicator ──────────────────────────────────────────────────────
  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) => {
      setOnline(s.isConnected === true && s.isInternetReachable !== false);
    });
    return unsub;
  }, []);

  // ── Assigned batches ───────────────────────────────────────────────────────
  const assignedBatchIds: Set<string> | null = useMemo(() => {
    const ids = state.user?.assignedBatchIds;
    return ids == null ? null : new Set(ids);
  }, [state.user]);

  const visibleBatches = useMemo(() =>
    assignedBatchIds === null
      ? cache.batches
      : cache.batches.filter((b) => assignedBatchIds.has(b.id)),
  [cache.batches, assignedBatchIds]);

  // ── Toast ──────────────────────────────────────────────────────────────────
  function flash(msg: string) {
    setNotice(msg);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  // ── Punch state refresh — always reads current batchId from ref ────────────
  const refreshPunchStates = useCallback(async (members: MemberDto[]) => {
    const bid = batchIdRef.current;
    if (!bid) return;
    const today = istDayKey(utcNowIso());
    const ids = members.filter((m) => m.batchId === bid).map((m) => m.id);
    if (ids.length === 0) {
      setPunchStates(new Map());
      setSessionStart(null);
      return;
    }
    const [states, start] = await Promise.all([
      todayPunchStates(ids, today),
      getSessionStart(bid, today),
    ]);
    setPunchStates(states);
    setSessionStart(start);
  }, []); // stable — reads batchId via ref

  // ── Main reload — cache-first, server-second ───────────────────────────────
  const reload = useCallback(async () => {
    setBusy(true);
    try {
      // 1. Show cached data instantly.
      const cached = await loadCached();
      setCache({ batches: cached.batches, members: cached.members });
      setPending(await pendingCount());

      // 2. Pick the first assigned batch if none selected yet.
      if (!batchIdRef.current) {
        const first = assignedBatchIds === null
          ? (cached.batches[0]?.id ?? null)
          : (cached.batches.find((b) => assignedBatchIds.has(b.id))?.id ?? null);
        if (first) setBatchId(first);
      }

      await refreshPunchStates(cached.members);

      // 3. Refresh from server silently.
      try {
        await refreshReference(batchIdRef.current ?? undefined);
        const fresh = await loadCached();
        setCache({ batches: fresh.batches, members: fresh.members });
        if (!batchIdRef.current) {
          const first = assignedBatchIds === null
            ? (fresh.batches[0]?.id ?? null)
            : (fresh.batches.find((b) => assignedBatchIds.has(b.id))?.id ?? null);
          if (first) setBatchId(first);
        }
        await refreshPunchStates(fresh.members);
      } catch {
        flash('Showing cached data — could not reach server.');
      }
    } finally {
      setBusy(false);
    }
  }, [assignedBatchIds, refreshPunchStates]);

  // Run once on mount only.
  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Grace countdown ticker ─────────────────────────────────────────────────
  useEffect(() => {
    if (!sessionStart) { setGraceSecsLeft(null); return; }
    const graceMs = GRACE_MINUTES * 60_000;
    function tick() {
      const elapsed = Date.now() - new Date(sessionStart!).getTime();
      const left = Math.max(0, graceMs - elapsed);
      // null when grace window has fully closed.
      setGraceSecsLeft(left > 0 ? Math.ceil(left / 1_000) : null);
    }
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [sessionStart]);

  // ── Batch selection — cache first, server second ───────────────────────────
  const selectBatch = useCallback(async (id: string) => {
    setBatchId(id);
    // Show cached list immediately — no waiting.
    const cached = await loadCached();
    setCache({ batches: cached.batches, members: cached.members });
    await refreshPunchStates(cached.members);
    // Refresh from server in background — don't await.
    void (async () => {
      try {
        await refreshReference(id);
        const fresh = await loadCached();
        setCache({ batches: fresh.batches, members: fresh.members });
        await refreshPunchStates(fresh.members);
      } catch {
        flash('Could not refresh — showing cache.');
      }
    })();
  }, [refreshPunchStates]);

  // ── Derived data ───────────────────────────────────────────────────────────
  const { activeMembers, inactiveMembers } = useMemo(() => {
    const all = cache.members.filter((m) => m.batchId === batchId);
    return {
      activeMembers:   all.filter(isActive),
      inactiveMembers: all.filter((m) => !isActive(m)),
    };
  }, [cache.members, batchId]);

  const batch = useMemo(
    () => cache.batches.find((b) => b.id === batchId) ?? null,
    [cache.batches, batchId],
  );

  const { inCount, outCount } = useMemo(() => {
    let inC = 0; let outC = 0;
    for (const m of activeMembers) {
      const s = punchStates.get(m.id);
      if (s?.punchedIn) inC++;
      if (s?.punchedOut) outC++;
    }
    return { inCount: inC, outCount: outC };
  }, [activeMembers, punchStates]);

  // ── Actions ────────────────────────────────────────────────────────────────

  async function markAllPresent() {
    // Double-tap guard: ignore if a bulk operation is already in flight.
    if (bulkBusy.current || !batch) return;
    // Re-read members fresh from cache to avoid stale closure.
    const freshCache = await loadCached();
    const freshActive = freshCache.members
      .filter((m) => m.batchId === batch.id && isActive(m));
    const today = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const unmarked = freshActive.filter((m) => !freshStates.get(m.id)?.punchedIn);
    if (unmarked.length === 0) { flash('All students already marked present.'); return; }

    bulkBusy.current = true;
    try {
      await captureBulkPunchIn(unmarked, batch);
      setPending(await pendingCount());
      await refreshPunchStates(freshCache.members);
      flash(`${unmarked.length} student${unmarked.length !== 1 ? 's' : ''} marked present.`);
    } finally {
      bulkBusy.current = false;
    }
  }

  async function markAllLeft() {
    if (bulkBusy.current || !batch) return;
    const freshCache = await loadCached();
    const freshActive = freshCache.members
      .filter((m) => m.batchId === batch.id && isActive(m));
    const today = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const present = freshActive.filter(
      (m) => freshStates.get(m.id)?.punchedIn && !freshStates.get(m.id)?.punchedOut,
    );
    if (present.length === 0) { flash('No students to mark as left.'); return; }

    bulkBusy.current = true;
    try {
      await captureBulkPunchOut(present, batch);
      setPending(await pendingCount());
      await refreshPunchStates(freshCache.members);
      flash(`${present.length} student${present.length !== 1 ? 's' : ''} marked left.`);
    } finally {
      bulkBusy.current = false;
    }
  }

  // Per-member button tap — individual in/out.
  // The button is disabled via React state, but we also guard with a local ref
  // so rapid taps before state updates can't slip through.
  const inFlightPunches = useRef<Set<string>>(new Set());

  async function punchMember(member: MemberDto, kind: 'punch_in' | 'punch_out') {
    const key = `${member.id}:${kind}`;
    if (inFlightPunches.current.has(key) || !batch) return;
    inFlightPunches.current.add(key);
    try {
      const outcome = await capturePunch({ kind, member, batch });
      setPending(outcome.pendingAfter);
      const freshCache = await loadCached();
      await refreshPunchStates(freshCache.members);
    } finally {
      inFlightPunches.current.delete(key);
    }
  }

  // ── Member row renderer ────────────────────────────────────────────────────
  // ── Member row renderer ────────────────────────────────────────────────────
  function punchRow(item: MemberDto) {
    const active = isActive(item);
    const isDropout = item.status === 'dropout';
    const ps = punchStates.get(item.id);
    const punchedIn  = ps?.punchedIn  ?? false;
    const punchedOut = ps?.punchedOut ?? false;

    // Late badge: compare punch-in time to session start.
    let lateLabel: string | null = null;
    if (punchedIn && sessionStart && ps?.punchInTime) {
      const diffMin = (new Date(ps.punchInTime).getTime() - new Date(sessionStart).getTime()) / 60_000;
      if (diffMin > GRACE_MINUTES) {
        lateLabel = `${Math.round(diffMin - GRACE_MINUTES)}m late`;
      }
    }

    // Attendance % colour: green ≥75, amber 50–74, red <50.
    const pct = item.attendancePercentage ?? null;
    const pctColor = pct == null ? '#9ca3af'
      : pct >= 75 ? '#059669'
      : pct >= 50 ? '#d97706'
      : '#dc2626';

    return (
      <View style={[styles.row, !active && styles.rowInactive]}>
        {/* Left: student details */}
        <View style={{ flex: 1 }}>
          {/* Row 1: name + status badges + late badge */}
          <View style={styles.nameRow}>
            <Text style={[styles.name, isDropout && styles.nameDropout]}>
              {item.firstName} {item.lastName ?? ''}
            </Text>
            {isDropout && (
              <View style={styles.dropoutBadge}>
                <Text style={styles.dropoutBadgeText}>Dropout</Text>
              </View>
            )}
            {!isDropout && item.status && item.status !== 'active' && (
              <View style={[styles.statusBadge, { backgroundColor: statusColor(item.status) }]}>
                <Text style={styles.statusBadgeText}>{statusLabel(item.status)}</Text>
              </View>
            )}
            {lateLabel !== null && (
              <View style={styles.lateBadge}>
                <Text style={styles.lateBadgeText}>{lateLabel}</Text>
              </View>
            )}
          </View>

          {/* Row 2: AFID · attendance % */}
          <View style={styles.metaRow}>
            <Text style={styles.afid}>AFID: {item.code}</Text>
            {pct !== null && (
              <Text style={[styles.pct, { color: pctColor }]}>{pct.toFixed(0)}% att.</Text>
            )}
          </View>

          {/* Row 3: punch times */}
          {(punchedIn || punchedOut) && (
            <Text style={styles.timeNote}>
              {punchedIn  ? `In ${formatIst(ps?.punchInTime)}`   : ''}
              {punchedIn && punchedOut ? '  ·  ' : ''}
              {punchedOut ? `Out ${formatIst(ps?.punchOutTime)}` : ''}
            </Text>
          )}
        </View>

        {/* Right: punch buttons (active students only) */}
        {active ? (
          <View style={styles.btnGroup}>
            <TouchableOpacity
              style={[styles.smallBtn, punchedIn && styles.smallBtnDone]}
              onPress={() => void punchMember(item, 'punch_in')}
              disabled={punchedIn}
            >
              <Text style={[styles.smallBtnText, punchedIn && styles.smallBtnTextDone]}>
                {punchedIn ? '✓ In' : 'In'}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[
                styles.smallBtn,
                !punchedIn && styles.smallBtnDisabled,
                punchedOut && styles.smallBtnDone,
              ]}
              onPress={() => void punchMember(item, 'punch_out')}
              disabled={!punchedIn || punchedOut}
            >
              <Text style={[
                styles.smallBtnText,
                !punchedIn && styles.smallBtnTextDisabled,
                punchedOut && styles.smallBtnTextDone,
              ]}>
                {punchedOut ? '✓ Out' : 'Out'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          !isDropout && (
            <Text style={[styles.inactiveNote, { color: statusColor(item.status) }]}>
              {statusLabel(item.status)}
            </Text>
          )
        )}
      </View>
    );
  }

  const sections = useMemo(() => {
    const s: Array<{ title: string; data: MemberDto[] }> = [];
    if (activeMembers.length > 0)
      s.push({ title: `Students (${activeMembers.length})`, data: activeMembers });
    if (inactiveMembers.length > 0)
      s.push({ title: `Inactive (${inactiveMembers.length})`, data: inactiveMembers });
    return s;
  }, [activeMembers, inactiveMembers]);

  // Grace countdown display — fixed calculation.
  // graceSecsLeft is total seconds remaining; convert to mm:ss.
  const graceDisplay = graceSecsLeft !== null
    ? `${Math.floor(graceSecsLeft / 60)}m ${graceSecsLeft % 60}s`
    : null;

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>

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

      <View style={styles.statusRow}>
        <Text style={pending > 0 ? styles.pendingWarn : styles.pendingOk}>
          {pending > 0 ? `${pending} pending sync` : '✓ All synced'}
        </Text>
        <TouchableOpacity onPress={() =>
          void drainOutbox().then((r) =>
            flash(`Uploaded ${r.uploaded}${r.failed > 0 ? `, ${r.failed} failed` : ''}`)
          )
        }>
          <Text style={styles.link}>Sync now</Text>
        </TouchableOpacity>
      </View>

      {visibleBatches.length > 1 && (
        <View style={styles.pillRow}>
          {visibleBatches.map((b) => (
            <TouchableOpacity
              key={b.id}
              style={[styles.pill, batchId === b.id && styles.pillActive]}
              onPress={() => void selectBatch(b.id)}
            >
              <Text style={[styles.pillText, batchId === b.id && styles.pillTextActive]}>
                {b.code}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
      )}

      {batchId && (
        <View style={styles.sessionHeader}>
          <View style={{ flex: 1 }}>
            <Text style={styles.batchName}>{batch?.name ?? batch?.code ?? ''}</Text>
            <Text style={styles.sessionStat}>
              {inCount}/{activeMembers.length} present
              {outCount > 0 ? ` · ${outCount} left` : ''}
              {inactiveMembers.length > 0 ? ` · ${inactiveMembers.length} inactive` : ''}
            </Text>
          </View>
          {graceDisplay !== null ? (
            <View style={styles.graceBadge}>
              <Text style={styles.graceText}>Grace {graceDisplay}</Text>
            </View>
          ) : sessionStart !== null ? (
            <View style={[styles.graceBadge, styles.graceClosed]}>
              <Text style={styles.graceText}>Grace closed</Text>
            </View>
          ) : null}
        </View>
      )}

      {batchId && (
        <View style={styles.actionRow}>
          <TouchableOpacity
            style={[styles.primary, (busy || !batchId) && styles.btnDisabled]}
            onPress={() => void markAllPresent()}
            disabled={busy || !batchId}
          >
            <Text style={styles.primaryText}>
              {inCount === activeMembers.length && activeMembers.length > 0
                ? '✓ All Present'
                : 'Mark All Present'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.secondary, (busy || !batchId || inCount === 0) && styles.btnDisabled]}
            onPress={() => void markAllLeft()}
            disabled={busy || !batchId || inCount === 0}
          >
            <Text style={styles.secondaryText}>
              {outCount > 0 && outCount === inCount
                ? '✓ All Left'
                : 'Mark All Left'}
            </Text>
          </TouchableOpacity>
        </View>
      )}

      <SectionList
        sections={sections}
        keyExtractor={(m) => m.id}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} />}
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>{section.title}</Text>
          </View>
        )}
        renderItem={({ item }) => punchRow(item)}
        ListEmptyComponent={
          busy
            ? <ActivityIndicator style={{ marginTop: 24 }} />
            : batchId
              ? <Text style={styles.empty}>No students cached. Pull to refresh.</Text>
              : <Text style={styles.empty}>Select a batch above.</Text>
        }
        initialNumToRender={30}
        maxToRenderPerBatch={30}
        windowSize={10}
        removeClippedSubviews
      />

      {notice ? (
        <View style={styles.toastBox}>
          <Text style={styles.toastText}>{notice}</Text>
        </View>
      ) : null}

    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff', paddingHorizontal: 12, paddingTop: 8 },
  offlineBanner: { backgroundColor: '#1f2937', borderRadius: 8, padding: 8, marginBottom: 6 },
  offlineText: { color: '#fff', fontSize: 12, textAlign: 'center' },
  warnBanner: { backgroundColor: '#fef3c7', borderRadius: 8, padding: 10, marginBottom: 6 },
  warnText: { color: '#92400e', fontSize: 13, textAlign: 'center' },
  statusRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 },
  pendingWarn: { color: '#b45309', fontWeight: '600', fontSize: 13 },
  pendingOk: { color: '#059669', fontWeight: '600', fontSize: 13 },
  link: { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 8 },
  pill: { borderWidth: 1, borderColor: '#2563eb', borderRadius: 999, paddingHorizontal: 14, paddingVertical: 6 },
  pillActive: { backgroundColor: '#2563eb' },
  pillText: { color: '#2563eb', fontWeight: '600' },
  pillTextActive: { color: '#fff', fontWeight: '600' },
  sessionHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  batchName: { fontWeight: '700', fontSize: 15, color: '#111' },
  sessionStat: { fontSize: 12, color: '#6b7280', marginTop: 1 },
  graceBadge: { backgroundColor: '#059669', borderRadius: 6, paddingHorizontal: 10, paddingVertical: 4 },
  graceClosed: { backgroundColor: '#6b7280' },
  graceText: { color: '#fff', fontWeight: '700', fontSize: 12 },
  actionRow: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  primary: { flex: 1, backgroundColor: '#2563eb', borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  primaryText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  secondary: { flex: 1, borderWidth: 2, borderColor: '#2563eb', borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  secondaryText: { color: '#2563eb', fontWeight: '700', fontSize: 15 },
  btnDisabled: { opacity: 0.4 },
  sectionHeader: { backgroundColor: '#f3f4f6', paddingHorizontal: 4, paddingVertical: 4, marginTop: 4 },
  sectionTitle: { fontSize: 12, fontWeight: '600', color: '#374151' },
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#eee', gap: 8 },
  rowInactive: { opacity: 0.6 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  name: { fontWeight: '600', fontSize: 14, color: '#111' },
  nameInactive: { color: '#6b7280' },
  nameDropout: { color: '#dc2626', fontWeight: '700' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 },
  afid: { color: '#6b7280', fontSize: 12 },
  pct: { fontSize: 12, fontWeight: '700' },
  timeNote: { color: '#6b7280', fontSize: 11, marginTop: 2 },
  statusBadge: { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  statusBadgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },
  dropoutBadge: { backgroundColor: '#dc2626', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  dropoutBadgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },
  lateBadge: { backgroundColor: '#fef3c7', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  lateBadgeText: { color: '#b45309', fontSize: 10, fontWeight: '700' },
  inactiveNote: { fontSize: 12, fontWeight: '600' },
  btnGroup: { flexDirection: 'row', gap: 6 },
  smallBtn: { borderWidth: 1.5, borderColor: '#2563eb', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 6, minWidth: 48, alignItems: 'center' },
  smallBtnText: { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  smallBtnDone: { backgroundColor: '#059669', borderColor: '#059669' },
  smallBtnTextDone: { color: '#fff' },
  smallBtnDisabled: { borderColor: '#d1d5db' },
  smallBtnTextDisabled: { color: '#d1d5db' },
  empty: { color: '#9ca3af', textAlign: 'center', marginTop: 32, fontSize: 14 },
  toastBox: {
    position: 'absolute', bottom: 16, left: 16, right: 16,
    backgroundColor: '#1f2937', borderRadius: 10, padding: 12,
  },
  toastText: { color: '#fff', textAlign: 'center', fontSize: 13 },
});
