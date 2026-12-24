/**
 * Session screen — attendance marking for one batch.
 *
 * Rules:
 *   • Before session starts  → students are "unmarked" (not absent)
 *   • Tap "Start Session"    → records session start, bulk punch-in all, opens 15-min grace
 *   • Within grace window    → any In = on_time (full attendance)
 *   • After grace closes     → late arrivals get late_Xmin + ~attendance% badge
 *   • "End Session"          → records session end time, bulk punch-out remaining present students
 *   • After session ended    → counter stops, start+end times shown, re-open allowed
 *
 * Edge cases:
 *   • Double-tap guard on every button (inFlightPunches ref + React disabled state)
 *   • Bulk ops guarded by bulkBusy ref
 *   • Individual punch before bulk start → reason='early', counted as on_time by server
 *   • Individual punch after session ended → allowed (correction), shown with late badge
 *   • Dropout → dimmed row, no buttons
 *   • Transferred/completed → badge, still punchable
 *   • All students left → counter stops, session-end time locked
 *   • Offline → SQLite outbox, manual or background sync
 *   • Camera unavailable on emulator → photo skipped silently, punch still records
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
import { captureAndUploadPhoto } from '../../src/features/photos/photoCapture';

// ─── Helpers ──────────────────────────────────────────────────────────────────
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
    case 'dropout':     return '#dc2626';
    case 'transferred': return '#d97706';
    case 'completed':   return '#059669';
    default:            return '#6b7280';
  }
}

/** Format an ISO timestamp as HH:MM am/pm IST — compact for the session banner. */
function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

// 7-hour session assumed for late-attendance estimate. Informational only.
const SESSION_DURATION_MIN = 420;

// ─── Component ────────────────────────────────────────────────────────────────
export default function SessionScreen() {
  const { batchId } = useLocalSearchParams<{ batchId: string }>();
  const router = useRouter();

  const [batch,        setBatch]        = useState<BatchDto | null>(null);
  const [members,      setMembers]      = useState<MemberDto[]>([]);
  const [punchStates,  setPunchStates]  = useState<Map<string, MemberPunchState>>(new Map());
  const [sessionStart, setSessionStart] = useState<string | null>(null);
  // sessionEnd = time when the last punch-out was recorded (or "End Session" tapped).
  // Derived from outbox — the latest punch_out time across all members today.
  const [sessionEnd,   setSessionEnd]   = useState<string | null>(null);
  // Live countdown — seconds of grace remaining (null = not started or grace closed)
  const [graceSecsLeft, setGraceSecsLeft] = useState<number | null>(null);
  const [syncing,      setSyncing]      = useState(false);
  const [pending,      setPending]      = useState(0);
  const [busy,         setBusy]         = useState(false);
  const [online,       setOnline]       = useState(true);
  const [notice,       setNotice]       = useState<{ text: string; type: 'info'|'warn'|'ok' } | null>(null);

  const bulkBusy        = useRef(false);
  const inFlightPunches = useRef<Set<string>>(new Set());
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
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  // ── Derive session-end from outbox (latest punch_out time today) ───────────
  function deriveSessionEnd(states: Map<string, MemberPunchState>): string | null {
    let latest: string | null = null;
    for (const s of states.values()) {
      if (s.punchOutTime) {
        if (!latest || s.punchOutTime > latest) latest = s.punchOutTime;
      }
    }
    return latest;
  }

  // ── Punch-state refresh ────────────────────────────────────────────────────
  const refreshPunchStates = useCallback(async (mems: MemberDto[]) => {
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
      await refreshPunchStates(cached.members);
      setPending(await pendingCount());
      try {
        await refreshReference(batchId);
        const fresh = await loadCached();
        setBatch(fresh.batches.find((x) => x.id === batchId) ?? null);
        setMembers(fresh.members.filter((m) => m.batchId === batchId));
        await refreshPunchStates(fresh.members);
        setPending(await pendingCount());
      } catch {
        flash('Showing cached data — could not reach server.', 'warn');
      }
    } finally {
      setBusy(false);
    }
  }, [batchId, refreshPunchStates]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Grace countdown — stops when grace closes OR session ended ─────────────
  useEffect(() => {
    // Once session is ended (all left), stop the counter entirely
    if (!sessionStart || sessionEnd) { setGraceSecsLeft(null); return; }
    function tick() {
      const elapsed = Date.now() - new Date(sessionStart!).getTime();
      const left    = GRACE_MINUTES * 60_000 - elapsed;
      setGraceSecsLeft(left > 0 ? Math.ceil(left / 1_000) : null);
    }
    tick();
    const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [sessionStart, sessionEnd]);

  // ── Derived ────────────────────────────────────────────────────────────────
  const { activeMembers, inactiveMembers } = useMemo(() => ({
    activeMembers:   members.filter(isActive),
    inactiveMembers: members.filter((m) => !isActive(m)),
  }), [members]);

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
  // Session is "ended" when all present students have punched out OR trainer
  // explicitly ended it (tracked via sessionEnd state).
  const sessionEnded  = sessionEnd !== null;
  const allLeft       = inCount > 0 && outCount === inCount;

  // ── Sync now ───────────────────────────────────────────────────────────────
  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      setPending(await pendingCount());
      if (r.uploaded > 0 || r.failed === 0) {
        flash(
          r.uploaded > 0
            ? `✓ Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
            : '✓ Already up to date',
          'ok',
        );
      } else {
        flash(`Sync failed for ${r.failed} event${r.failed !== 1 ? 's' : ''} — will retry`, 'warn');
      }
    } catch {
      flash('Sync error — will retry automatically', 'warn');
    } finally {
      setSyncing(false);
    }
  }

  // ── Start session + bulk punch-in ──────────────────────────────────────────
  async function startSession() {
    if (bulkBusy.current || !batch) return;
    const freshCache   = await loadCached();
    const freshActive  = freshCache.members.filter((m) => m.batchId === batch.id && isActive(m));
    const today        = istDayKey(utcNowIso());
    const freshStates  = await todayPunchStates(freshActive.map((m) => m.id), today);
    const unmarked     = freshActive.filter((m) => !freshStates.get(m.id)?.punchedIn);

    if (!sessionOpen && unmarked.length === 0) {
      flash('All students already marked — session not started yet, re-opening.', 'warn');
    }

    if (unmarked.length === 0 && sessionOpen) {
      flash('All students already marked present.', 'ok'); return;
    }

    bulkBusy.current = true;
    try {
      await captureBulkPunchIn(unmarked.length ? unmarked : freshActive, batch);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);
      setSessionEnd(null); // re-opening session clears the end marker
      setPending(await pendingCount());
      await refreshPunchStates(freshCache.members);
      flash(
        unmarked.length
          ? `${unmarked.length} students marked present — grace window open`
          : 'Session started — grace window open',
        'ok',
      );
    } finally {
      bulkBusy.current = false;
    }
  }

  // ── Mark all left / end session ────────────────────────────────────────────
  async function endSession() {
    if (bulkBusy.current || !batch) return;
    const freshCache  = await loadCached();
    const freshActive = freshCache.members.filter((m) => m.batchId === batch.id && isActive(m));
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const present     = freshActive.filter(
      (m) => freshStates.get(m.id)?.punchedIn && !freshStates.get(m.id)?.punchedOut,
    );

    const msg = present.length
      ? `Mark ${present.length} present student${present.length !== 1 ? 's' : ''} as left and end session?`
      : 'All students already left. End session?';

    Alert.alert('End Session', msg, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'End Session', style: 'destructive',
        onPress: async () => {
          bulkBusy.current = true;
          try {
            if (present.length) await captureBulkPunchOut(present, batch);
            const now = utcNowIso();
            setSessionEnd(now);  // mark session as ended
            setPending(await pendingCount());
            await refreshPunchStates(freshCache.members);
            flash(
              present.length
                ? `Session ended — ${present.length} students marked left`
                : 'Session ended',
              'ok',
            );
          } finally {
            bulkBusy.current = false;
          }
        },
      },
    ]);
  }

  // ── Individual punch ───────────────────────────────────────────────────────
  async function punchMember(member: MemberDto, kind: 'punch_in' | 'punch_out') {
    const key = `${member.id}:${kind}`;
    if (inFlightPunches.current.has(key) || !batch) return;
    inFlightPunches.current.add(key);
    try {
      const outcome = await capturePunch({ kind, member, batch });
      setPending(outcome.pendingAfter);

      // Attempt photo for punch_in (best-effort — never blocks the punch)
      if (kind === 'punch_in') {
        void captureAndUploadPhoto(outcome.eventId).catch(() => null);
      }

      const freshCache = await loadCached();
      await refreshPunchStates(freshCache.members);

      // Toast: late arrival feedback
      if (kind === 'punch_in' && graceClosed && sessionStart) {
        const diffMin = (Date.now() - new Date(sessionStart).getTime()) / 60_000;
        const lateMin = Math.round(diffMin - GRACE_MINUTES);
        const est     = Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100));
        flash(`${member.firstName} marked in — ${lateMin}m late · ~${est}% attendance`, 'warn');
      }
    } finally {
      inFlightPunches.current.delete(key);
    }
  }

  // ── Late attendance estimate ───────────────────────────────────────────────
  function lateEstimate(punchInIso: string): { lateMin: number; pct: number } | null {
    if (!sessionStart) return null;
    const diffMin = (new Date(punchInIso).getTime() - new Date(sessionStart).getTime()) / 60_000;
    if (diffMin <= GRACE_MINUTES) return null;
    const lateMin = Math.round(diffMin - GRACE_MINUTES);
    const pct     = Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100));
    return { lateMin, pct };
  }

  // ── Member row renderer ────────────────────────────────────────────────────
  function punchRow(item: MemberDto) {
    const active     = isActive(item);
    const isDropout  = item.status === 'dropout';
    const ps         = punchStates.get(item.id);
    const punchedIn  = ps?.punchedIn  ?? false;
    const punchedOut = ps?.punchedOut ?? false;

    const late       = punchedIn && ps?.punchInTime ? lateEstimate(ps.punchInTime) : null;
    const histPct    = item.attendancePercentage ?? null;
    const histColor  = histPct == null ? '#9ca3af'
      : histPct >= 75 ? '#059669' : histPct >= 50 ? '#d97706' : '#dc2626';

    return (
      <View style={[styles.row, !active && styles.rowInactive]}>
        <View style={{ flex: 1 }}>
          {/* Name + badges */}
          <View style={styles.nameRow}>
            <Text style={[styles.name, isDropout && styles.nameDropout]}>
              {item.firstName} {item.lastName ?? ''}
            </Text>
            {isDropout && <View style={[styles.badge, { backgroundColor: '#dc2626' }]}><Text style={styles.badgeTxt}>Dropout</Text></View>}
            {!isDropout && item.status && item.status !== 'active' && (
              <View style={[styles.badge, { backgroundColor: statusColor(item.status) }]}>
                <Text style={styles.badgeTxt}>{statusLabel(item.status)}</Text>
              </View>
            )}
            {late && (
              <View style={styles.lateBadge}>
                <Text style={styles.lateBadgeTxt}>{late.lateMin}m late · ~{late.pct}%</Text>
              </View>
            )}
          </View>

          {/* Code + historical attendance */}
          <View style={styles.metaRow}>
            <Text style={styles.code}>{item.code}</Text>
            {histPct !== null && (
              <Text style={[styles.pct, { color: histColor }]}>{histPct.toFixed(0)}% hist.</Text>
            )}
          </View>

          {/* Punch times — always show if either In or Out is recorded */}
          {(punchedIn || punchedOut) && (
            <Text style={styles.timeNote}>
              {punchedIn  ? `In: ${fmtTime(ps?.punchInTime ?? null)}`  : ''}
              {punchedIn && punchedOut ? '  ·  ' : ''}
              {punchedOut ? `Out: ${fmtTime(ps?.punchOutTime ?? null)}` : ''}
            </Text>
          )}
        </View>

        {/* Punch buttons — hidden for dropouts */}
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
              style={[styles.btn, (!punchedIn || punchedOut) && styles.btnOff, punchedOut && styles.btnDone]}
              onPress={() => void punchMember(item, 'punch_out')}
              disabled={!punchedIn || punchedOut}
            >
              <Text style={[styles.btnTxt, (!punchedIn || punchedOut) && styles.btnTxtOff, punchedOut && styles.btnTxtDone]}>
                {punchedOut ? '✓ Out' : 'Out'}
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <Text style={{ color: '#dc2626', fontSize: 12, fontWeight: '600' }}>Dropout</Text>
        )}
      </View>
    );
  }

  // ── Sections — ordered: Unmarked → Present → Left → Inactive ──────────────
  // "Unmarked" label changes based on session state:
  //   • Before session starts  → "Unmarked"  (not absent — session hasn't begun)
  //   • After session started  → "Not yet in"
  //   • After session ended    → "Absent"    (session over, still not in = absent)
  const sections = useMemo(() => {
    const punchedOut = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedOut);
    const punchedIn  = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedIn && !punchStates.get(m.id)?.punchedOut);
    const unmarked   = activeMembers.filter((m) => !punchStates.get(m.id)?.punchedIn);

    const unmarkedLabel = !sessionOpen
      ? `Unmarked (${unmarked.length})`
      : sessionEnded
        ? `Absent (${unmarked.length})`
        : `Not yet in (${unmarked.length})`;

    const s: { title: string; data: MemberDto[] }[] = [];
    if (unmarked.length)              s.push({ title: unmarkedLabel,                     data: unmarked });
    if (punchedIn.length)             s.push({ title: `Present (${punchedIn.length})`,   data: punchedIn });
    if (punchedOut.length)            s.push({ title: `Left (${punchedOut.length})`,     data: punchedOut });
    if (inactiveMembers.length)       s.push({ title: `Inactive (${inactiveMembers.length})`, data: inactiveMembers });
    return s;
  }, [activeMembers, inactiveMembers, punchStates, sessionOpen, sessionEnded]);

  // ── Banner state ───────────────────────────────────────────────────────────
  const graceDisplay = graceSecsLeft !== null
    ? `${Math.floor(graceSecsLeft / 60)}m ${graceSecsLeft % 60}s left`
    : null;

  const bannerColor =
    sessionEnded ? '#f3f4f6' :
    graceOpen    ? '#dcfce7' :
    sessionOpen  ? '#fef2f2' :
                   '#fef9c3';

  const bannerBorder =
    sessionEnded ? '#e5e7eb' :
    graceOpen    ? '#bbf7d0' :
    sessionOpen  ? '#fecaca' :
                   '#fde68a';

  function bannerTitle() {
    if (sessionEnded) return '⬛ Session ended';
    if (graceOpen)    return '🟢 Grace window open';
    if (sessionOpen)  return '🔴 Grace window closed';
    return                   '⏸ Session not started';
  }

  function bannerSub() {
    if (sessionEnded)
      return `Started ${fmtTime(sessionStart)}  ·  Ended ${fmtTime(sessionEnd)}`;
    if (graceOpen)
      return `Started ${fmtTime(sessionStart)}  ·  Grace closes in ${graceDisplay}`;
    if (sessionOpen)
      return `Started ${fmtTime(sessionStart)}  ·  Late arrivals will be docked`;
    return 'Tap "Start Session" to open the grace window';
  }

  const toastBg = notice?.type === 'ok' ? '#059669' : notice?.type === 'warn' ? '#b45309' : '#1f2937';

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>

      {/* ── Top bar ── */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
          <Text style={styles.backTxt}>← Back</Text>
        </TouchableOpacity>
        <View style={{ flex: 1, marginHorizontal: 8 }}>
          <Text style={styles.heading} numberOfLines={1}>{batch?.name ?? 'Loading…'}</Text>
          <Text style={styles.subheading}>{batch?.code ?? ''}</Text>
        </View>
        {/* Sync button — always tappable, shows spinner while syncing */}
        <TouchableOpacity
          onPress={() => void syncNow()}
          disabled={syncing}
          style={styles.syncTouchable}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          {syncing
            ? <ActivityIndicator size="small" color="#2563eb" />
            : <View style={[styles.syncPill, pending > 0 && styles.syncPillPending]}>
                <Text style={[styles.syncPillTxt, pending > 0 && styles.syncPillTxtPending]}>
                  {pending > 0 ? `↑ ${pending}` : '✓ Synced'}
                </Text>
              </View>
          }
        </TouchableOpacity>
      </View>

      {/* ── Offline banner ── */}
      {!online && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineTxt}>Offline — punches saved, will sync when connected</Text>
        </View>
      )}

      {/* ── Session status banner ── */}
      <View style={[styles.banner, { backgroundColor: bannerColor, borderBottomColor: bannerBorder }]}>
        <Text style={styles.bannerTitle}>{bannerTitle()}</Text>
        <Text style={styles.bannerSub}>{bannerSub()}</Text>
      </View>

      {/* ── Stats bar ── */}
      <View style={styles.statsBar}>
        {[
          { label: 'Enrolled', value: activeMembers.length,              color: '#111' },
          { label: 'Present',  value: inCount,                           color: '#2563eb' },
          { label: 'Absent',   value: activeMembers.length - inCount,    color: '#dc2626' },
          { label: 'Left',     value: outCount,                          color: '#6b7280' },
        ].map(({ label, value, color }, i, arr) => (
          <View key={label} style={[styles.statCell, i < arr.length - 1 && styles.statCellBorder]}>
            <Text style={[styles.statNum, { color }]}>{value}</Text>
            <Text style={styles.statLbl}>{label}</Text>
          </View>
        ))}
      </View>

      {/* ── Action buttons ── */}
      <View style={styles.actionRow}>
        {/* Primary: Start / Mark remaining / Re-open */}
        {!sessionEnded ? (
          <TouchableOpacity
            style={[styles.primaryBtn,
              inCount === activeMembers.length && activeMembers.length > 0 && styles.primaryBtnDone]}
            onPress={() => void startSession()}
            disabled={busy}
          >
            <Text style={styles.primaryBtnTxt}>
              {!sessionOpen
                ? '▶  Start Session'
                : inCount === activeMembers.length && activeMembers.length > 0
                  ? '✓  All Present'
                  : `Mark ${activeMembers.length - inCount} More Present`}
            </Text>
          </TouchableOpacity>
        ) : (
          /* Re-open session (e.g. late arrival after session ended) */
          <TouchableOpacity
            style={[styles.primaryBtn, { backgroundColor: '#6b7280' }]}
            onPress={() => void startSession()}
            disabled={busy}
          >
            <Text style={styles.primaryBtnTxt}>↺  Re-open Session</Text>
          </TouchableOpacity>
        )}

        {/* Secondary: End Session (replaces "Mark All Left") */}
        <TouchableOpacity
          style={[styles.secondaryBtn,
            (sessionEnded || (!sessionOpen && inCount === 0)) && styles.secondaryBtnOff]}
          onPress={() => void endSession()}
          disabled={sessionEnded || (!sessionOpen && inCount === 0)}
        >
          <Text style={styles.secondaryBtnTxt}>
            {sessionEnded ? '⬛ Ended' : allLeft ? '✓ End Session' : 'End Session'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* ── Student list ── */}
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

      {/* ── Toast ── */}
      {notice && (
        <View style={[styles.toast, { backgroundColor: toastBg }]}>
          <Text style={styles.toastTxt}>{notice.text}</Text>
        </View>
      )}

    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff' },

  topBar: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 12, paddingTop: 12, paddingBottom: 10,
    borderBottomWidth: 1, borderBottomColor: '#e5e7eb',
  },
  backTxt:    { color: '#2563eb', fontWeight: '600', fontSize: 15 },
  heading:    { fontWeight: '700', fontSize: 15, color: '#111' },
  subheading: { fontSize: 11, color: '#6b7280', marginTop: 1 },

  syncTouchable: { paddingLeft: 4 },
  syncPill: {
    borderWidth: 1.5, borderColor: '#059669', borderRadius: 999,
    paddingHorizontal: 10, paddingVertical: 4,
  },
  syncPillPending:    { borderColor: '#d97706', backgroundColor: '#fffbeb' },
  syncPillTxt:        { color: '#059669', fontWeight: '700', fontSize: 12 },
  syncPillTxtPending: { color: '#d97706' },

  offlineBanner: { backgroundColor: '#1f2937', padding: 7 },
  offlineTxt:    { color: '#fff', fontSize: 12, textAlign: 'center' },

  banner: {
    paddingHorizontal: 14, paddingVertical: 10,
    borderBottomWidth: 1,
  },
  bannerTitle: { fontWeight: '700', fontSize: 13, color: '#111' },
  bannerSub:   { fontSize: 12, color: '#374151', marginTop: 3 },

  statsBar: {
    flexDirection: 'row', backgroundColor: '#f8fafc',
    borderBottomWidth: 1, borderBottomColor: '#e5e7eb', paddingVertical: 10,
  },
  statCell:       { flex: 1, alignItems: 'center' },
  statCellBorder: { borderRightWidth: 1, borderRightColor: '#e5e7eb' },
  statNum:        { fontSize: 20, fontWeight: '800' },
  statLbl:        { fontSize: 11, color: '#6b7280', marginTop: 1 },

  actionRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 10, paddingVertical: 10 },
  primaryBtn: {
    flex: 2, backgroundColor: '#2563eb', borderRadius: 10,
    paddingVertical: 13, alignItems: 'center',
  },
  primaryBtnDone: { backgroundColor: '#059669' },
  primaryBtnTxt:  { color: '#fff', fontWeight: '700', fontSize: 14 },
  secondaryBtn: {
    flex: 1, borderWidth: 2, borderColor: '#dc2626', borderRadius: 10,
    paddingVertical: 13, alignItems: 'center',
  },
  secondaryBtnOff: { borderColor: '#d1d5db', opacity: 0.45 },
  secondaryBtnTxt: { color: '#dc2626', fontWeight: '700', fontSize: 14 },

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
  timeNote:    { color: '#9ca3af', fontSize: 11, marginTop: 3 },

  badge:        { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  badgeTxt:     { color: '#fff', fontSize: 10, fontWeight: '700' },
  lateBadge:    { backgroundColor: '#fef3c7', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  lateBadgeTxt: { color: '#b45309', fontSize: 10, fontWeight: '700' },

  btnGroup: { flexDirection: 'row', gap: 6 },
  btn:        { borderWidth: 1.5, borderColor: '#2563eb', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 7, minWidth: 50, alignItems: 'center' },
  btnTxt:     { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  btnDone:    { backgroundColor: '#059669', borderColor: '#059669' },
  btnTxtDone: { color: '#fff' },
  btnOff:     { borderColor: '#d1d5db' },
  btnTxtOff:  { color: '#d1d5db' },

  empty:    { color: '#9ca3af', textAlign: 'center', marginTop: 32, fontSize: 14 },
  toast:    { position: 'absolute', bottom: 16, left: 16, right: 16, borderRadius: 10, padding: 12 },
  toastTxt: { color: '#fff', textAlign: 'center', fontSize: 13, fontWeight: '500' },
});
