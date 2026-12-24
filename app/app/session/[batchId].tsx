/**
 * Session screen — checkbox-based attendance marking.
 *
 * UX model:
 *   1. Trainer taps "Start Session" → grace window opens, ALL students get
 *      a checked checkbox (punch_in queued for every enrolled active student).
 *   2. Trainer unchecks absent students → their punch_in is voided (if not yet
 *      synced) or a corrective punch_out is sent immediately (if already uploaded).
 *   3. Trainer can re-check a student who arrives late → new punch_in with late reason.
 *   4. "End Session" → punch_out for all currently-checked students.
 *
 * Grace / late rules:
 *   • Within 15 min of session start → check = on_time (full attendance).
 *   • After grace closes → check = late_Xmin, attendance docked proportionally.
 *   • Before session starts → checking an individual starts the session for them (early).
 *
 * Edge cases:
 *   • Uncheck before sync  → void the queued punch_in (never uploaded).
 *   • Uncheck after sync   → corrective punch_out sent immediately.
 *   • Re-check after uncheck → new punch_in (late if grace closed).
 *   • Dropout              → row shown dimmed, checkbox hidden.
 *   • Transferred/completed → badge shown, still checkable.
 *   • Session ended        → checkboxes locked; re-open available.
 *   • Offline              → all ops go to SQLite outbox; sync when online.
 *   • Double-tap guard     → inFlightPunches ref prevents duplicates.
 *   • Bulk re-mark         → "Mark All Present" re-checks only currently unchecked.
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
  pendingCount, todayPunchStates, getSessionStart, voidPunchIn,
  type MemberPunchState,
} from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import { captureAndUploadPhoto } from '../../src/features/photos/photoCapture';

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
    case 'dropout':     return '#dc2626';
    case 'transferred': return '#d97706';
    case 'completed':   return '#059669';
    default:            return '#6b7280';
  }
}

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(new Date(iso));
}

const SESSION_DURATION_MIN = 420; // 7-hour session for late-attendance estimate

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
      if (s.punchOutTime && (!latest || s.punchOutTime > latest)) latest = s.punchOutTime;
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
  const { activeMembers, inactiveMembers } = useMemo(() => ({
    activeMembers:   members.filter(isActive),
    inactiveMembers: members.filter((m) => !isActive(m)),
  }), [members]);

  const { checkedCount, leftCount } = useMemo(() => {
    let checked = 0, left = 0;
    for (const m of activeMembers) {
      const s = punchStates.get(m.id);
      if (s?.punchedIn && !s.punchedOut) checked++;
      if (s?.punchedOut) left++;
    }
    return { checkedCount: checked, leftCount: left };
  }, [activeMembers, punchStates]);

  // Total present = checked (still in) + those who already left
  const presentTotal = checkedCount + leftCount;
  const absentCount  = activeMembers.length - presentTotal;

  const sessionOpen  = sessionStart !== null;
  const graceOpen    = graceSecsLeft !== null;
  const graceClosed  = sessionOpen && !graceOpen;
  const sessionEnded = sessionEnd !== null;

  // ── Sync ───────────────────────────────────────────────────────────────────
  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      setPending(await pendingCount());
      flash(
        r.uploaded > 0
          ? `✓ Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry`
            : '✓ Already up to date',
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
    const freshActive = freshCache.members.filter((m) => m.batchId === batch.id && isActive(m));
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    // Only mark students who are not already checked (idempotent re-start)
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
      flash(
        `${unmarked.length || freshActive.length} students checked present — grace window open`,
        'ok',
      );
    } finally {
      bulkBusy.current = false;
    }
  }

  // ── End session + punch-out all present ───────────────────────────────────
  async function endSession() {
    if (bulkBusy.current || !batch) return;
    const freshCache  = await loadCached();
    const freshActive = freshCache.members.filter((m) => m.batchId === batch.id && isActive(m));
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(freshActive.map((m) => m.id), today);
    const present     = freshActive.filter(
      (m) => freshStates.get(m.id)?.punchedIn && !freshStates.get(m.id)?.punchedOut,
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
      } else if (!ps.punchedOut) {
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

  // ── Late attendance estimate ───────────────────────────────────────────────
  function lateEstimate(punchInIso: string): { lateMin: number; pct: number } | null {
    if (!sessionStart) return null;
    const diffMin = (new Date(punchInIso).getTime() - new Date(sessionStart).getTime()) / 60_000;
    if (diffMin <= GRACE_MINUTES) return null;
    const lateMin = Math.round(diffMin - GRACE_MINUTES);
    return { lateMin, pct: Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100)) };
  }

  // ── Member row ─────────────────────────────────────────────────────────────
  function memberRow(item: MemberDto) {
    const active     = isActive(item);
    const isDropout  = item.status === 'dropout';
    const ps         = punchStates.get(item.id);
    const checked    = ps?.punchedIn  ?? false;
    const left       = ps?.punchedOut ?? false;
    const late       = checked && ps?.punchInTime ? lateEstimate(ps.punchInTime) : null;
    const histPct    = item.attendancePercentage ?? null;
    const histColor  = histPct == null ? '#9ca3af'
      : histPct >= 75 ? '#059669' : histPct >= 50 ? '#d97706' : '#dc2626';

    // Checkbox visual state
    const cbState: 'checked' | 'unchecked' | 'left' | 'disabled' =
      isDropout ? 'disabled' :
      left      ? 'left'     :
      checked   ? 'checked'  : 'unchecked';

    return (
      <TouchableOpacity
        style={[styles.row, !active && styles.rowInactive]}
        onPress={() => !isDropout && !left && void toggleMember(item)}
        activeOpacity={isDropout || left || sessionEnded ? 1 : 0.6}
        disabled={isDropout || left || sessionEnded}
      >
        {/* Checkbox */}
        <View style={[
          styles.checkbox,
          cbState === 'checked' && styles.cbChecked,
          cbState === 'left'    && styles.cbLeft,
          cbState === 'disabled'&& styles.cbDisabled,
        ]}>
          {cbState === 'checked' && <Text style={styles.cbTick}>✓</Text>}
          {cbState === 'left'    && <Text style={styles.cbTick}>→</Text>}
        </View>

        {/* Student info */}
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text style={[
              styles.name,
              isDropout && styles.nameDropout,
              left && styles.nameLeft,
            ]}>
              {item.firstName} {item.lastName ?? ''}
            </Text>
            {/* Status badge */}
            {item.status && item.status !== 'active' && (
              <View style={[styles.badge, { backgroundColor: statusColor(item.status) }]}>
                <Text style={styles.badgeTxt}>{statusLabel(item.status)}</Text>
              </View>
            )}
            {/* Late badge */}
            {late && (
              <View style={styles.lateBadge}>
                <Text style={styles.lateTxt}>{late.lateMin}m late · ~{late.pct}%</Text>
              </View>
            )}
            {/* Left badge */}
            {left && (
              <View style={styles.leftBadge}>
                <Text style={styles.leftTxt}>Left</Text>
              </View>
            )}
          </View>

          <View style={styles.metaRow}>
            <Text style={styles.code}>{item.code}</Text>
            {histPct !== null && (
              <Text style={[styles.histPct, { color: histColor }]}>{histPct.toFixed(0)}% hist.</Text>
            )}
          </View>

          {/* Punch times */}
          {(checked || left) && (
            <Text style={styles.timeNote}>
              {checked ? `In: ${fmtTime(ps?.punchInTime ?? null)}` : ''}
              {checked && left ? '  ·  ' : ''}
              {left   ? `Out: ${fmtTime(ps?.punchOutTime ?? null)}` : ''}
            </Text>
          )}
        </View>

        {/* Right-side hint when session ended */}
        {sessionEnded && !isDropout && (
          <Text style={{ fontSize: 11, color: '#9ca3af', marginLeft: 4 }}>
            {left ? 'done' : checked ? 'present' : 'absent'}
          </Text>
        )}
      </TouchableOpacity>
    );
  }

  // ── Sections ───────────────────────────────────────────────────────────────
  // Order: Absent/Unmarked first (action needed) → Present → Left → Inactive
  const sections = useMemo(() => {
    const absent   = activeMembers.filter((m) => !punchStates.get(m.id)?.punchedIn);
    const present  = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedIn && !punchStates.get(m.id)?.punchedOut);
    const leftList = activeMembers.filter((m) =>  punchStates.get(m.id)?.punchedOut);

    const absentLabel = !sessionOpen
      ? `Unmarked (${absent.length})`
      : sessionEnded
        ? `Absent (${absent.length})`
        : `Unchecked / Absent (${absent.length})`;

    const s: { title: string; data: MemberDto[] }[] = [];
    if (absent.length)              s.push({ title: absentLabel,                              data: absent });
    if (present.length)             s.push({ title: `Present ✓ (${present.length})`,         data: present });
    if (leftList.length)            s.push({ title: `Left (${leftList.length})`,             data: leftList });
    if (inactiveMembers.length)     s.push({ title: `Inactive (${inactiveMembers.length})`, data: inactiveMembers });
    return s;
  }, [activeMembers, inactiveMembers, punchStates, sessionOpen, sessionEnded]);

  // ── Banner ─────────────────────────────────────────────────────────────────
  const graceDisplay = graceSecsLeft !== null
    ? `${Math.floor(graceSecsLeft / 60)}m ${graceSecsLeft % 60}s`
    : null;

  const bannerBg =
    sessionEnded ? '#f3f4f6' :
    graceOpen    ? '#dcfce7' :
    sessionOpen  ? '#fef2f2' : '#fef9c3';

  const bannerBorder =
    sessionEnded ? '#e5e7eb' :
    graceOpen    ? '#86efac' :
    sessionOpen  ? '#fca5a5' : '#fde68a';

  function bannerTitle() {
    if (sessionEnded) return '⬛ Session ended';
    if (graceOpen)    return `🟢 Grace window — ${graceDisplay} left`;
    if (sessionOpen)  return '🔴 Grace closed — late arrivals docked';
    return                   '⏸ Not started — tap Start Session';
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

  const toastBg = notice?.type === 'ok' ? '#059669' : notice?.type === 'warn' ? '#b45309' : '#1f2937';

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <View style={styles.root}>

      {/* Top bar */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
          <Text style={styles.backTxt}>← Back</Text>
        </TouchableOpacity>
        <View style={{ flex: 1, marginHorizontal: 8 }}>
          <Text style={styles.heading} numberOfLines={1}>{batch?.name ?? 'Loading…'}</Text>
          <Text style={styles.subheading}>{batch?.code ?? ''}</Text>
        </View>
        <TouchableOpacity
          onPress={() => void syncNow()}
          disabled={syncing}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
        >
          {syncing
            ? <ActivityIndicator size="small" color="#2563eb" />
            : <View style={[styles.syncPill, pending > 0 && styles.syncPillWarn]}>
                <Text style={[styles.syncTxt, pending > 0 && styles.syncTxtWarn]}>
                  {pending > 0 ? `↑ ${pending}` : '✓ Synced'}
                </Text>
              </View>
          }
        </TouchableOpacity>
      </View>

      {/* Offline strip */}
      {!online && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineTxt}>Offline — punches saved locally, will sync when connected</Text>
        </View>
      )}

      {/* Session banner */}
      <View style={[styles.banner, { backgroundColor: bannerBg, borderBottomColor: bannerBorder }]}>
        <Text style={styles.bannerTitle}>{bannerTitle()}</Text>
        <Text style={styles.bannerSub}>{bannerSub()}</Text>
      </View>

      {/* Stats bar */}
      <View style={styles.statsBar}>
        {[
          { label: 'Enrolled', value: activeMembers.length,  color: '#111'    },
          { label: 'Present',  value: presentTotal,          color: '#059669' },
          { label: 'Absent',   value: absentCount,           color: '#dc2626' },
          { label: 'Left',     value: leftCount,             color: '#6b7280' },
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
          <TouchableOpacity
            style={[
              styles.primaryBtn,
              presentTotal === activeMembers.length && activeMembers.length > 0 && styles.primaryBtnDone,
            ]}
            onPress={() => void startSession()}
            disabled={busy}
          >
            <Text style={styles.primaryBtnTxt}>
              {!sessionOpen
                ? '▶  Start Session  (checks all)'
                : presentTotal === activeMembers.length && activeMembers.length > 0
                  ? '✓  All Present'
                  : `Check ${absentCount} Remaining`}
            </Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity
            style={[styles.primaryBtn, { backgroundColor: '#6b7280' }]}
            onPress={() => void startSession()}
            disabled={busy}
          >
            <Text style={styles.primaryBtnTxt}>↺  Re-open Session</Text>
          </TouchableOpacity>
        )}

        <TouchableOpacity
          style={[
            styles.endBtn,
            (sessionEnded || (!sessionOpen && presentTotal === 0)) && styles.endBtnOff,
          ]}
          onPress={() => void endSession()}
          disabled={sessionEnded || (!sessionOpen && presentTotal === 0)}
        >
          <Text style={styles.endBtnTxt}>
            {sessionEnded ? '⬛ Ended' : '■  End Session'}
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
        renderItem={({ item }) => memberRow(item)}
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

      {/* Toast */}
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

  syncPill:    { borderWidth: 1.5, borderColor: '#059669', borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4 },
  syncPillWarn:{ borderColor: '#d97706', backgroundColor: '#fffbeb' },
  syncTxt:     { color: '#059669', fontWeight: '700', fontSize: 12 },
  syncTxtWarn: { color: '#d97706' },

  offlineBanner: { backgroundColor: '#1f2937', padding: 7 },
  offlineTxt:    { color: '#fff', fontSize: 12, textAlign: 'center' },

  banner:      { paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1 },
  bannerTitle: { fontWeight: '700', fontSize: 13, color: '#111' },
  bannerSub:   { fontSize: 12, color: '#374151', marginTop: 3 },

  statsBar:       { flexDirection: 'row', backgroundColor: '#f8fafc', borderBottomWidth: 1, borderBottomColor: '#e5e7eb', paddingVertical: 10 },
  statCell:       { flex: 1, alignItems: 'center' },
  statCellBorder: { borderRightWidth: 1, borderRightColor: '#e5e7eb' },
  statNum:        { fontSize: 20, fontWeight: '800' },
  statLbl:        { fontSize: 11, color: '#6b7280', marginTop: 1 },

  actionRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 10, paddingVertical: 10 },
  primaryBtn:     { flex: 2, backgroundColor: '#2563eb', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  primaryBtnDone: { backgroundColor: '#059669' },
  primaryBtnTxt:  { color: '#fff', fontWeight: '700', fontSize: 14 },
  endBtn:         { flex: 1, borderWidth: 2, borderColor: '#dc2626', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  endBtnOff:      { borderColor: '#d1d5db', opacity: 0.45 },
  endBtnTxt:      { color: '#dc2626', fontWeight: '700', fontSize: 14 },

  sectionHeader: { backgroundColor: '#f3f4f6', paddingHorizontal: 12, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: '#e5e7eb' },
  sectionTitle:  { fontSize: 12, fontWeight: '700', color: '#374151' },

  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, paddingHorizontal: 12,
    borderBottomWidth: 1, borderBottomColor: '#f3f4f6', gap: 10,
  },
  rowInactive: { opacity: 0.55 },

  // Checkbox
  checkbox:   { width: 26, height: 26, borderRadius: 6, borderWidth: 2, borderColor: '#d1d5db', alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff' },
  cbChecked:  { backgroundColor: '#059669', borderColor: '#059669' },
  cbLeft:     { backgroundColor: '#6b7280', borderColor: '#6b7280' },
  cbDisabled: { backgroundColor: '#f3f4f6', borderColor: '#e5e7eb' },
  cbTick:     { color: '#fff', fontWeight: '900', fontSize: 14 },

  nameRow:  { flexDirection: 'row', alignItems: 'center', gap: 5, flexWrap: 'wrap' },
  name:     { fontWeight: '600', fontSize: 14, color: '#111' },
  nameDropout: { color: '#dc2626' },
  nameLeft: { color: '#6b7280' },
  metaRow:  { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 2 },
  code:     { color: '#6b7280', fontSize: 12 },
  histPct:  { fontSize: 12, fontWeight: '700' },
  timeNote: { color: '#9ca3af', fontSize: 11, marginTop: 3 },

  badge:     { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  badgeTxt:  { color: '#fff', fontSize: 10, fontWeight: '700' },
  lateBadge: { backgroundColor: '#fef3c7', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  lateTxt:   { color: '#b45309', fontSize: 10, fontWeight: '700' },
  leftBadge: { backgroundColor: '#f3f4f6', borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  leftTxt:   { color: '#6b7280', fontSize: 10, fontWeight: '600' },

  empty:    { color: '#9ca3af', textAlign: 'center', marginTop: 32, fontSize: 14 },
  toast:    { position: 'absolute', bottom: 16, left: 16, right: 16, borderRadius: 10, padding: 12 },
  toastTxt: { color: '#fff', textAlign: 'center', fontSize: 13, fontWeight: '500' },
});
