/**
 * Session screen — attendance marking with explicit start choices.
 *
 * UX model (spec-compliant):
 *   1. Trainer taps "Start Session" → dialog offers:
 *        a. Mark all present (bulk punch-in all active students)
 *        b. Same as last ended class (copy previous session's present list)
 *        c. Mark one by one (opens session with no auto-marks)
 *   2. Main list shows only Unmarked students. Marked students appear on a
 *      separate "Present (N)" tab with Undo.
 *   3. During a session: Absent state does not exist — students are either
 *      Unmarked or Present. Absent only appears after the session is ended.
 *   4. "End Session" confirms absent count, stops grace timer, locks marking.
 */

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, Image, Modal, StyleSheet,
  Text, TouchableOpacity, TouchableWithoutFeedback, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { FlashList } from '@shopify/flash-list';
import { useLocalSearchParams, useRouter } from 'expo-router';
import Ionicons from '@expo/vector-icons/Ionicons';
import type { BatchDto, MemberDto } from '../../src/api/types';
import { api } from '../../src/api/client';
import {
  captureBulkPunchIn, captureBulkPunchOut, capturePunch, captureMultiPunchIn, sessionScheduleSnapshot,
  loadDays, checkScheduleWindow, estimateLateAndPct,
} from '../../src/features/attendance/punch';
import { loadCached, refreshReference, getCachedReference } from '../../src/sync/reference';
import {
  todayPunchStates, getSessionStart, getSessionEnd, recordSessionEnd, recordSessionStart, voidPunchIn,
  computeAttendanceCounts, upsertServerSessionState,
  reloadAttendanceMirror, getAttendanceMirror, subscribeAttendance, applyOptimisticMark, rollbackOptimisticMark,
  type MemberPunchState, type OutboxState,
} from '../../src/db/outbox';
import { useSyncStatus } from '../../src/sync/SyncContext';
import { istDayKey, utcNowIso } from '../../src/lib/time';
import {
  fmtClockCountdown, fmtDuration, scheduleLabel, sessionClock,
} from '../../src/lib/sessionClock';
import { clockOffsetMinutes } from '../../src/lib/serverClock';
import { captureAndUploadPhoto, queueClassPhoto } from '../../src/features/photos/photoCapture';
import * as Camera from 'expo-camera';
import * as ImagePicker from 'expo-image-picker';
import { colors, fs, ms, radius, shadow, spacing, weight } from '../../src/components/theme';
import AnimatedCheckbox from '../../src/components/AnimatedCheckbox';
import AnimatedPressable from '../../src/components/AnimatedPressable';
import SearchBar from '../../src/components/SearchBar';
import SkeletonLoader from '../../src/components/SkeletonLoader';
import Toast from '../../src/components/Toast';

// ─── Confirm dialog (replaces native Alert — styled, Fabric-safe) ────────────

interface DialogConfig {
  title: string;
  body: string;
  confirmLabel: string;
  confirmVariant: 'danger' | 'primary';
  iconName: string;
  onConfirm: () => void;
}

function ConfirmDialog({
  config,
  visible,
  busy,
  onCancel,
}: {
  config: DialogConfig | null;
  visible: boolean;
  busy: boolean;
  onCancel: () => void;
}) {
  if (!config) return null;
  const isPrimary = config.confirmVariant === 'primary';

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onCancel}
    >
      <TouchableWithoutFeedback onPress={onCancel}>
        <View style={dlg.backdrop}>
          <TouchableWithoutFeedback>
            <View style={dlg.card}>

              {/* Icon badge */}
              <View style={[
                dlg.iconWrap,
                { backgroundColor: isPrimary ? colors.primarySoft : colors.dangerSoft },
              ]}>
                <Ionicons
                  name={config.iconName as never}
                  size={ms(28)}
                  color={isPrimary ? colors.primary : colors.danger}
                />
              </View>

              {/* Text */}
              <Text style={dlg.title}>{config.title}</Text>
              <Text style={dlg.body}>{config.body}</Text>

              <View style={dlg.divider} />

              {/* Confirm */}
              <TouchableOpacity
                style={[dlg.btn, isPrimary ? dlg.btnPrimary : dlg.btnDanger]}
                onPress={config.onConfirm}
                disabled={busy}
                activeOpacity={0.82}
              >
                {busy
                  ? <Text style={dlg.btnTxtLight}>Working…</Text>
                  : <Text style={dlg.btnTxtLight}>{config.confirmLabel}</Text>}
              </TouchableOpacity>

              {/* Cancel */}
              <TouchableOpacity
                style={dlg.btnCancel}
                onPress={onCancel}
                disabled={busy}
                activeOpacity={0.7}
              >
                <Text style={dlg.btnTxtCancel}>Cancel</Text>
              </TouchableOpacity>

            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

// ─── Pure helpers ─────────────────────────────────────────────────────────────
function isActive(m: MemberDto) { return !m.status || m.status === 'active'; }
/** Dropout students can be manually marked present but are excluded from bulk start/end. */
function isDropout(m: MemberDto) { return m.status === 'dropout'; }
/** Students eligible for display (all statuses except transferred/completed). */
function isVisible(m: MemberDto) {
  return !m.status || m.status === 'active' || m.status === 'dropout';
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
    case 'dropout':     return colors.danger;
    case 'transferred': return colors.warning;
    case 'completed':   return colors.success;
    default:            return colors.neutral;
  }
}

// ─── Cached formatter ─────────────────────────────────────────────────────────
const IST_TIME_FMT = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true,
});

function fmtTime(iso: string | null): string {
  if (!iso) return '—';
  return IST_TIME_FMT.format(new Date(iso));
}

const SESSION_DURATION_MIN = 420;

// ─── List row model ───────────────────────────────────────────────────────────
type SessionRow =
  | { kind: 'header'; key: string; title: string }
  | {
      kind: 'member'; key: string; member: MemberDto;
      checked: boolean; left: boolean;
      lateMin: number | null; latePct: number | null;
      histPct: number | null; timeLabel: string | null;
      statusBadge: string | null; statusBadgeColor: string;
      rowDimmed: boolean; rowDisabled: boolean;
      syncState: OutboxState | null;
      rejectReason: string | null;
    };

// ─── Animated pieces ──────────────────────────────────────────────────────────

function PulseDot({ color }: { color: string }) {
  const scale = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    Animated.loop(
      Animated.sequence([
        Animated.timing(scale, { toValue: 1.35, duration: 500, useNativeDriver: true }),
        Animated.timing(scale, { toValue: 1,    duration: 500, useNativeDriver: true }),
      ])
    ).start();
  }, [scale]);

  return (
    <Animated.View
      style={[styles.pulseDot, { backgroundColor: color, transform: [{ scale }] }]}
    />
  );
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
  item, onToggle, onSelectToggle, selected, sessionOpen, sessionEnded,
  endSelectMode, endSelected, onEndSelectToggle,
}: {
  item: Extract<SessionRow, { kind: 'member' }>;
  onToggle: (member: MemberDto) => void;
  onSelectToggle: (member: MemberDto) => void;
  selected: boolean;
  sessionOpen: boolean;
  sessionEnded: boolean;
  endSelectMode: boolean;
  endSelected: boolean;
  onEndSelectToggle: (member: MemberDto) => void;
}) {
  const cbState: 'checked' | 'unchecked' =
    item.checked ? 'checked' : 'unchecked';

  const isAbsentSelectable = !item.checked && !item.rowDimmed && sessionOpen && !sessionEnded;
  const isPresentUncheckable = item.checked && !sessionEnded && sessionOpen;

  const histColor = item.histPct == null ? colors.textFaint
    : item.histPct >= 75 ? colors.success : item.histPct >= 50 ? colors.warning : colors.danger;

  function handlePress() {
    if (endSelectMode && item.checked) {
      onEndSelectToggle(item.member);
    } else if (isAbsentSelectable) {
      onSelectToggle(item.member);
    } else if (isPresentUncheckable) {
      onToggle(item.member);
    }
  }

  return (
    <AnimatedPressable
      style={[
        styles.row,
        item.rowDimmed && styles.rowInactive,
        item.checked && styles.rowPresent,
        (selected || endSelected) && styles.rowSelected,
      ]}
      onPress={handlePress}
      activeOpacity={(!isAbsentSelectable && !isPresentUncheckable && !(endSelectMode && item.checked)) ? 1 : 0.75}
      disabled={false}
    >
      {endSelectMode && item.checked ? (
        <View style={[styles.selectionCircle, endSelected && styles.selectionCircleActive]}>
          {endSelected && <Ionicons name="checkmark" size={ms(14)} color="#ffffff" />}
        </View>
      ) : isAbsentSelectable ? (
        <View style={[styles.selectionCircle, selected && styles.selectionCircleActive]}>
          {selected && <Ionicons name="checkmark" size={ms(14)} color="#ffffff" />}
        </View>
      ) : (
        <AnimatedCheckbox state={cbState} size={ms(26)} />
      )}

      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={styles.nameRow}>
          <Text
            style={[
              styles.name,
              item.member.status === 'dropout' && styles.nameDropout,
              item.checked && styles.namePresent,
            ]}
            numberOfLines={1}
          >
            {item.member.firstName} {item.member.lastName ?? ''}
          </Text>
          {item.statusBadge && (
            <View style={[styles.badge, { backgroundColor: item.statusBadgeColor }]}>
              <Text style={styles.badgeTxt}>{item.statusBadge}</Text>
            </View>
          )}
          {item.lateMin !== null && (
            <View style={styles.lateBadge}>
              <Text style={styles.lateTxt}>{item.lateMin}m late · ~{item.latePct}%</Text>
            </View>
          )}
        </View>

        <View style={styles.metaRow}>
          <Text style={styles.code}>{item.member.code}</Text>
          {item.histPct !== null && (
            <Text style={[styles.histPct, { color: histColor }]}>{item.histPct.toFixed(0)}% hist.</Text>
          )}
          {item.timeLabel && (
            <Text style={styles.timeNote} numberOfLines={1}>{item.timeLabel}</Text>
          )}
        </View>
      </View>

      {item.rowDisabled && item.member.status !== 'dropout' && (
        <Text style={styles.doneHint}>
          {item.checked ? 'present' : 'absent'}
        </Text>
      )}

      {/* Per-row sync indicator (A3): Pending / Synced / Failed with reason */}
      {item.checked && (
        <SyncStateChip state={item.syncState} />
      )}

      {/* Server-rejected mark — student is back in the unmarked list with the reason (C12) */}
      {!item.checked && item.rejectReason && (
        <View style={[styles.syncChip, { backgroundColor: colors.dangerSoft }]}>
          <Ionicons name="alert-circle-outline" size={ms(11)} color={colors.danger} />
          <Text style={[styles.syncChipTxt, { color: colors.danger }]} numberOfLines={1}>
            {rejectReasonLabel(item.rejectReason)}
          </Text>
        </View>
      )}
    </AnimatedPressable>
  );
});

/** Friendly label for server rejection reason codes. */
function rejectReasonLabel(reason: string): string {
  switch (reason) {
    case 'batch_not_assigned': return 'Not assigned — retrying';
    case 'session_ended':      return 'Rejected — session ended';
    case 'clock_drift':        return 'Rejected — device clock off';
    case 'invalid_payload':    return 'Rejected — invalid record';
    default:                   return 'Rejected';
  }
}

/** Small chip showing the outbox state of this student's punch_in. */
function SyncStateChip({ state }: { state: OutboxState | null }) {
  if (!state) return null;
  if (state === 'synced' || state === 'uploading') {
    return (
      <View style={[styles.syncChip, { backgroundColor: colors.successSoft }]}>
        <Ionicons name="cloud-done" size={ms(11)} color={colors.success} />
        <Text style={[styles.syncChipTxt, { color: colors.success }]}>
          {state === 'synced' ? 'Synced' : 'Syncing'}
        </Text>
      </View>
    );
  }
  if (state === 'failed') {
    return (
      <View style={[styles.syncChip, { backgroundColor: colors.dangerSoft }]}>
        <Ionicons name="cloud-offline-outline" size={ms(11)} color={colors.danger} />
        <Text style={[styles.syncChipTxt, { color: colors.danger }]}>Failed — retrying</Text>
      </View>
    );
  }
  if (state === 'quarantined') {
    return (
      <View style={[styles.syncChip, { backgroundColor: colors.neutralSoft }]}>
        <Ionicons name="alert-circle-outline" size={ms(11)} color={colors.neutral} />
        <Text style={[styles.syncChipTxt, { color: colors.neutral }]}>Rejected</Text>
      </View>
    );
  }
  // queued — waiting to upload
  return (
    <View style={[styles.syncChip, { backgroundColor: colors.warningSoft }]}>
      <Ionicons name="cloud-upload-outline" size={ms(11)} color="#92400e" />
      <Text style={[styles.syncChipTxt, { color: '#92400e' }]}>Pending</Text>
    </View>
  );
}

// ─── Selection action bar ─────────────────────────────────────────────────────

function SelectionBar({
  count,
  totalAbsent,
  onCancel,
  onSelectAll,
  onMarkPresent,
  busy,
  disabled,
}: {
  count: number;
  totalAbsent: number;
  onCancel: () => void;
  onSelectAll: () => void;
  onMarkPresent: () => void;
  busy: boolean;
  disabled: boolean;
}) {
  const allSelected = count > 0 && count === totalAbsent;
  return (
    <View style={sel.bar}>
      <TouchableOpacity
        onPress={onCancel}
        hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        style={sel.cancelBtn}
      >
        <Ionicons name="close" size={ms(20)} color={colors.textSoft} />
      </TouchableOpacity>

      <View style={sel.mid}>
        <Text style={sel.countTxt}>{count} selected</Text>
        {totalAbsent > 0 && !allSelected && (
          <TouchableOpacity onPress={onSelectAll} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={sel.selectAllTxt}>Select all {totalAbsent}</Text>
          </TouchableOpacity>
        )}
      </View>

      <TouchableOpacity
        style={[sel.markBtn, (disabled || busy || count === 0) && sel.markBtnDisabled]}
        onPress={onMarkPresent}
        disabled={disabled || busy || count === 0}
        activeOpacity={0.8}
      >
        <Ionicons name="camera" size={ms(16)} color="#ffffff" />
        <Text style={sel.markTxt}>{busy ? 'Working…' : 'Mark Present'}</Text>
      </TouchableOpacity>
    </View>
  );
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function SessionScreen() {
  const { batchId } = useLocalSearchParams<{ batchId: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();

  // Seed from in-memory mirror synchronously — no async wait on first render.
  const mirrorRef = getCachedReference();
  const [batch,   setBatch]   = useState<BatchDto | null>(
    () => mirrorRef.batches.find((x) => x.id === batchId) ?? null,
  );
  const [members, setMembers] = useState<MemberDto[]>(
    () => mirrorRef.members.filter((m) => m.batchId === batchId),
  );
  // ── Attendance state read from mirror synchronously ────────────────────────
  const [, forceAttn] = useState(0);
  useEffect(() => {
    const unsub = subscribeAttendance(() => forceAttn(n => n + 1));
    return unsub;
  }, []);

  const today = istDayKey(utcNowIso());
  const { punchStates, sessionStates } = getAttendanceMirror(today);
  const sessionSt    = batchId ? sessionStates.get(batchId) : undefined;
  const [sessionStart,  setSessionStart]  = useState<string | null>(sessionSt?.startedAt ?? null);
  const [sessionEnd,    setSessionEnd]    = useState<string | null>(sessionSt?.endedAt   ?? null);
  const [, setSessionTick] = useState(0);
  const sessionEndRef = useRef<string | null>(sessionSt?.endedAt ?? null);
  const [busy,          setBusy]          = useState(false);
  const [notice,        setNotice]        = useState<{ text: string; type: 'info'|'warn'|'ok' } | null>(null);
  const [query,         setQuery]         = useState('');
  const [dialog,        setDialog]        = useState<DialogConfig | null>(null);
  const [filterAbsent,  setFilterAbsent]  = useState(false);
  const [selection,     setSelection]     = useState<Set<string>>(new Set());
  const [multiBusy,     setMultiBusy]     = useState(false);
  // 'unmarked' = main list; 'present' = students who are marked present this session
  const [activeTab,     setActiveTab]     = useState<'unmarked' | 'present'>('unmarked');
  // Shows the "how to start?" choice sheet
  const [startChoiceVisible, setStartChoiceVisible] = useState(false);
  // B: End Session choice sheet + individual-checkout selection state
  const [endChoiceVisible,     setEndChoiceVisible]     = useState(false);
  const [endSelectMode,        setEndSelectMode]         = useState(false);
  const [endCheckoutSelection, setEndCheckoutSelection]  = useState<Set<string>>(new Set());
  const endPresentMembersRef = useRef<MemberDto[]>([]);
  const { triggerSync, refreshPending, bumpEpoch, syncBarVisible } = useSyncStatus();

  // Photo confirm preview modal state
  const [previewPhotoUri,   setPreviewPhotoUri]   = useState<string | null>(null);
  const [previewNames,      setPreviewNames]      = useState<string[]>([]);
  const [previewKind,       setPreviewKind]       = useState<'in' | 'out'>('in');
  const [previewMembers,    setPreviewMembers]    = useState<MemberDto[]>([]);
  const [previewOnConfirm,  setPreviewOnConfirm]  = useState<((uri: string) => Promise<void>) | null>(null);

  const bulkBusy        = useRef(false);
  const inFlight        = useRef<Set<string>>(new Set());
  const noticeTimer     = useRef<ReturnType<typeof setTimeout> | null>(null);

  const bannerOpacity = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    Animated.timing(bannerOpacity, { toValue: 1, duration: 180, useNativeDriver: true }).start();
  }, [bannerOpacity]);

  function flash(text: string, type: 'info'|'warn'|'ok' = 'info') {
    setNotice({ text, type });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_500);
  }

  const refreshStates = useCallback(async (mems: MemberDto[]) => {
    if (!batchId) return;
    const memberIds = mems.filter((m) => m.batchId === batchId).map((m) => m.id);
    if (!memberIds.length) {
      setSessionStart(null);
      setSessionEnd(null);
      sessionEndRef.current = null;
      return;
    }
    // Reload the attendance mirror (async SQLite → mirror → listeners fire → re-render)
    await reloadAttendanceMirror(memberIds, [batchId], today);
    // Session start/end come from the mirror after reload
    const { sessionStates: ss } = getAttendanceMirror(today);
    const st = ss.get(batchId);
    setSessionStart(st?.startedAt ?? null);
    const persistedEnd = st?.endedAt ?? null;
    sessionEndRef.current = persistedEnd;
    setSessionEnd(persistedEnd);
  }, [batchId, today]);

  const reload = useCallback(async () => {
    if (!batchId) return;
    setBusy(true);
    const t0 = Date.now();
    try {
      // Mirror already seeded synchronously; refresh states from SQLite first
      const cached = getCachedReference();
      setBatch(cached.batches.find((x) => x.id === batchId) ?? null);
      setMembers(cached.members.filter((m) => m.batchId === batchId));
      await refreshStates(cached.members);
      console.log(`[Perf] session reload (cache): ${Date.now() - t0}ms`);
      try {
        // Pull fresh members, attendance, and session state from server
        await refreshReference(batchId);
        const fresh = getCachedReference();
        setBatch(fresh.batches.find((x) => x.id === batchId) ?? null);
        setMembers(fresh.members.filter((m) => m.batchId === batchId));

        // Pull server session state so Phone B sees Phone A's session
        const today = istDayKey(utcNowIso());
        try {
          // /sessions/state is authoritative for BOTH start and end — the same
          // values Phone A recorded (device start time, server end time).
          const st = await api.sessionState(batchId, today);
          const days = await api.days(batchId, today, today);
          const earliestIn = days
            .filter((d) => d.firstIn)
            .map((d) => d.clientFirstIn ?? d.firstIn!)
            .sort()[0];
          const startedAt = st.started ? (st.clientStartedAt ?? earliestIn ?? null) : null;
          const endedAt    = st.ended ? (st.endedAt ?? null) : null;
          if (startedAt) {
            await upsertServerSessionState(batchId, today, startedAt, endedAt, {
              scheduledStartUtc: st.scheduledStartUtc ?? null,
              scheduledEndUtc: st.scheduledEndUtc ?? null,
            });
          }
        } catch { /* session state is best-effort */ }

        await refreshStates(fresh.members);
        console.log(`[Perf] session reload (network): ${Date.now() - t0}ms`);
      } catch {
        flash('Showing cached data — could not reach server.', 'warn');
      }
    } finally {
      setBusy(false);
    }
  }, [batchId, refreshStates]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // One shared clock drives the banner: elapsed during the 15-minute grace
    // window, then remaining = scheduled end − now (clamped at zero). A live
    // session without an end mark keeps the ticker alive even past the end so
    // the "Overrunning" state updates in real time.
    const live = sessionStart !== null && sessionEnd === null;
    if (!live) return;
    setSessionTick(t => t + 1);
    const id = setInterval(() => setSessionTick(t => t + 1), 1_000);
    return () => clearInterval(id);
  }, [sessionStart, sessionEnd]);

  const activeMembers = useMemo(() => members.filter(isActive), [members]);
  /** Members shown in the list: active + dropout (transferred/completed are hidden). */
  const visibleMembers = useMemo(() => members.filter(isVisible), [members]);

  const {
    presentActiveCount, dropoutPresentCount,
  } = useMemo(() => {
    const { present, dropoutPresent } = computeAttendanceCounts(visibleMembers, punchStates);
    return { presentActiveCount: present, dropoutPresentCount: dropoutPresent };
  }, [visibleMembers, punchStates]);

  // Present = active students marked present this session. A marked dropout
  // counts for the session but is surfaced separately so Present never exceeds
  // Enrolled (C13/C14).
  const presentTotal  = presentActiveCount;
  // Unmarked/Absent = active students not yet marked. Dropouts are excluded from
  // this count so Enrolled + Unmarked/Absent always add up consistently (C14).
  const absentCount   = activeMembers.length - presentActiveCount;

  // Students with an In mark — shown on the Present tab regardless of Out mark.
  const presentVisible = useMemo(
    () => visibleMembers.filter((m) => punchStates.get(m.id)?.punchedIn),
    [visibleMembers, punchStates],
  );

  const sessionOpen  = sessionStart !== null;
  const sessionEnded = sessionEnd !== null;

  // Session timetable snapshot from the mirror — frozen at session start so a
  // mid-session timetable edit cannot move this countdown (server rule parity).
  const schedSnapshot = batchId ? sessionStates.get(batchId) : undefined;

  const clock = sessionClock({
    scheduledStart: batch?.scheduledStartTime ?? null,
    scheduledEnd: batch?.scheduledEndTime ?? null,
    scheduledStartUtc: schedSnapshot?.scheduledStartUtc ?? null,
    scheduledEndUtc: schedSnapshot?.scheduledEndUtc ?? null,
    sessionStart,
    sessionEnd,
    istDay: today,
  });
  const graceOpen   = clock.phase === 'grace';
  const graceClosed  = sessionOpen && !graceOpen && !sessionEnded;

  function lateEstimate(punchInIso: string): { lateMin: number; pct: number } | null {
    // Mirrors the server rule: scheduled class start first, session start only
    // as the no-timetable fallback. The badge shows what the admin report will.
    return estimateLateAndPct(batch, sessionStart, punchInIso, SESSION_DURATION_MIN);
  }

  async function startSession() {
    if (bulkBusy.current || !batch) return;
    // Show the choice sheet — do NOT auto-mark anyone
    setStartChoiceVisible(true);
  }

  /** Called when trainer picks "Mark all present" from the start-choice sheet */
  async function startWithMarkAll() {
    if (bulkBusy.current || !batch) return;
    setStartChoiceVisible(false);

    // Warn if starting outside the scheduled window (non-blocking).
    const scheduleWarn = checkScheduleWindow(batch, utcNowIso());
    if (scheduleWarn) flash(scheduleWarn, 'warn');
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(members.map((m) => m.id), today);
    const activeNow   = members.filter(isActive);
    const unmarked    = activeNow.filter((m) => !freshStates.get(m.id)?.punchedIn);

    if (unmarked.length === 0 && sessionOpen) {
      flash('All students already marked present.', 'ok'); return;
    }

    // Photo is required before saving marks.
    const photoUri = await captureEndPhoto();
    if (photoUri === 'cancelled') {
      flash('Photo cancelled — no students marked. Take a class photo to confirm.', 'warn');
      return;
    }
    if (photoUri === 'denied') {
      flash('Camera permission required to mark all present.', 'warn');
      return;
    }

    bulkBusy.current = true;
    try {
      await captureBulkPunchIn(unmarked.length ? unmarked : activeNow, batch, photoUri);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);
      sessionEndRef.current = null;
      setSessionEnd(null);
      await refreshStates(members);
      bumpEpoch();
      refreshPending();
      triggerSync();
      flash(`${unmarked.length || activeNow.length} students checked present — grace window open`, 'ok');
    } finally {
      bulkBusy.current = false;
    }
  }

  /** Called when trainer picks "Same as last class" from the start-choice sheet */
  async function startWithLastClass() {
    if (bulkBusy.current || !batch) return;
    setStartChoiceVisible(false);
    const today   = istDayKey(utcNowIso());
    const todayDt = new Date(`${today}T00:00:00+05:30`);

    // Warn if starting outside the scheduled window (non-blocking).
    const scheduleWarn = checkScheduleWindow(batch, utcNowIso());
    if (scheduleWarn) flash(scheduleWarn, 'warn');

    // Photo is required before saving marks.
    const photoUri = await captureEndPhoto();
    if (photoUri === 'cancelled') {
      flash('Photo cancelled — no students marked. Take a class photo to confirm.', 'warn');
      return;
    }
    if (photoUri === 'denied') {
      flash('Camera permission required to mark attendance.', 'warn');
      return;
    }

    bulkBusy.current = true;
    try {
      // Find the last IST day before today that had any present members in this batch
      let lastClassMemberIds: Set<string> | null = null;
      for (let daysBack = 1; daysBack <= 30; daysBack++) {
        const checkDate = new Date(todayDt.getTime() - daysBack * 86_400_000);
        const yyyy = checkDate.getUTCFullYear();
        const mm = String(checkDate.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(checkDate.getUTCDate()).padStart(2, '0');
        const checkDay = `${yyyy}-${mm}-${dd}`;
        try {
          const days = await loadDays(batch.id, checkDay, checkDay);
          const present = days.filter((d) =>
            (d.attendanceStatus === 'present' || d.attendanceStatus === 'partial') &&
            d.firstIn != null,
          );
          if (present.length > 0) {
            lastClassMemberIds = new Set(present.map((d) => d.memberId));
            break;
          }
        } catch { /* network miss — skip */ }
      }

      if (!lastClassMemberIds || lastClassMemberIds.size === 0) {
        flash('No previous class found — marking one by one.', 'info');
        // Still open the session so the timer starts
        await recordSessionStartOnly(batch, today);
        return;
      }

      const freshStates = await todayPunchStates(members.map((m) => m.id), today);
      const toMark = members.filter(
        (m) => isActive(m) && lastClassMemberIds!.has(m.id) && !freshStates.get(m.id)?.punchedIn,
      );

      if (toMark.length === 0) {
        flash('All students from last class already marked. Session started.', 'ok');
        await recordSessionStartOnly(batch, today);
        return;
      }

      await captureBulkPunchIn(toMark, batch, photoUri);
      const start = await getSessionStart(batch.id, today);
      setSessionStart(start);
      sessionEndRef.current = null;
      setSessionEnd(null);
      await refreshStates(members);
      bumpEpoch();
      refreshPending();
      triggerSync();
      flash(`${toMark.length} students from last class marked present`, 'ok');
    } finally {
      bulkBusy.current = false;
    }
  }

  /** Called when trainer picks "Mark one by one" — just starts the timer, no auto-marks */
  async function startOneByOne() {
    if (bulkBusy.current || !batch) return;
    setStartChoiceVisible(false);
    const today = istDayKey(utcNowIso());

    // Warn if starting outside the scheduled window (non-blocking).
    const scheduleWarn = checkScheduleWindow(batch, utcNowIso());
    if (scheduleWarn) flash(scheduleWarn, 'warn');
    bulkBusy.current = true;
    try {
      await recordSessionStartOnly(batch, today);
      flash('Session started — mark students one by one', 'info');
    } finally {
      bulkBusy.current = false;
    }
  }

  /** Records a session start without marking anyone present */
  async function recordSessionStartOnly(b: BatchDto, today: string) {
    await recordSessionStart(b.id, today, sessionScheduleSnapshot(b, today));
    const start = await getSessionStart(b.id, today);
    setSessionStart(start);
    sessionEndRef.current = null;
    setSessionEnd(null);
    bumpEpoch();
  }

  async function endSession() {
    if (bulkBusy.current || !batch) return;
    const today       = istDayKey(utcNowIso());
    const freshStates = await todayPunchStates(members.map((m) => m.id), today);

    // Build the present list (active + dropouts who are checked in)
    const presentMembers = members.filter(
      (m) => (isActive(m) || isDropout(m)) &&
             freshStates.get(m.id)?.punchedIn,
    );

    if (presentMembers.length === 0) {
      // Nobody to check out — confirm and end immediately
      setDialog({
        title: 'End Session',
        body: clock.phase === 'overrunning'
          ? 'The class has run past its scheduled end time. All students already left. Mark session as ended?'
          : 'All students already left. Mark session as ended?',
        confirmLabel: 'End Session',
        confirmVariant: 'danger',
        iconName: 'stop-circle-outline',
        onConfirm: () => { setDialog(null); void commitEndSession([], batch, today); },
      });
      return;
    }

    // Show the choice sheet — B spec: "Select individual" or "Mark all"
    setEndChoiceVisible(true);
    endPresentMembersRef.current = presentMembers;
  }

  /** Called when trainer picks "Mark all" from end-session choice sheet */
  async function endWithMarkAll() {
    setEndChoiceVisible(false);
    const presentMembers = endPresentMembersRef.current ?? [];
    if (!batch) return;
    const today = istDayKey(utcNowIso());

    // Take a class photo before confirming
    const photoUri = await captureEndPhoto();
    if (photoUri === 'cancelled') return;
    if (photoUri === 'denied') {
      flash('Camera permission required to end session.', 'warn');
      return;
    }

    // Show preview — confirm triggers end session
    setPreviewPhotoUri(photoUri);
    setPreviewNames(presentMembers.map((m) => `${m.firstName} ${m.lastName ?? ''}`.trim()));
    setPreviewKind('out');
    setPreviewMembers(presentMembers);
    setPreviewOnConfirm(() => async (uri: string) => {
      setPreviewPhotoUri(null);
      setDialog({
        title: 'End Session',
        body: `Check out all ${presentMembers.length} present student${presentMembers.length !== 1 ? 's' : ''} and end session?`,
        confirmLabel: 'Confirm End',
        confirmVariant: 'danger',
        iconName: 'stop-circle-outline',
        onConfirm: () => { setDialog(null); void commitEndSession(presentMembers, batch!, today, uri); },
      });
    });
  }

  /** Called when trainer picks "Select individual" — a multi-select sheet */
  async function endWithSelectIndividual() {
    setEndChoiceVisible(false);
    // Re-use the existing multi-select mechanism: switch to Present tab and
    // enter selection mode for checkout. Easier than a full new modal.
    setActiveTab('present');
    setEndSelectMode(true);
    flash('Select who to check out, then tap "Check Out Selected"', 'info');
  }

  /** Confirm checkout of a custom selection (called from the checkout bar) */
  async function commitCheckoutSelection() {
    if (!batch || endCheckoutSelection.size === 0) return;
    const today = istDayKey(utcNowIso());
    const toCheckOut = members.filter((m) => endCheckoutSelection.has(m.id));

    const photoUri = await captureEndPhoto();
    if (photoUri === 'cancelled') return;
    if (photoUri === 'denied') {
      flash('Camera permission required.', 'warn');
      return;
    }

    // Show preview — confirm triggers checkout
    setPreviewPhotoUri(photoUri);
    setPreviewNames(toCheckOut.map((m) => `${m.firstName} ${m.lastName ?? ''}`.trim()));
    setPreviewKind('out');
    setPreviewMembers(toCheckOut);
    setPreviewOnConfirm(() => async (uri: string) => {
      setPreviewPhotoUri(null);
      setDialog({
        title: 'Check Out & End Session',
        body: `Check out ${toCheckOut.length} student${toCheckOut.length !== 1 ? 's' : ''} and end session?\nUnselected present students will be marked "No check-out".`,
        confirmLabel: 'Confirm End',
        confirmVariant: 'danger',
        iconName: 'stop-circle-outline',
        onConfirm: () => { setDialog(null); void commitEndSession(toCheckOut, batch!, today, uri); },
      });
    });
  }

  /**
   * Shared end-session commit path.
   * toCheckOut = members who get a punch_out. Everyone else present gets "no check-out" (no punch_out row).
   */
  async function commitEndSession(
    toCheckOut: MemberDto[],
    b: BatchDto,
    today: string,
    photoUri?: string,
  ) {
    bulkBusy.current = true;
    try {
      if (toCheckOut.length > 0) {
        await captureBulkPunchOut(toCheckOut, b);
        // Attach the end-session photo to the first punch_out event
        if (photoUri) {
          const { enqueuePendingPhoto } = await import('../../src/db/photoQueue');
          const { normaliseToJpeg }     = await import('../../src/features/photos/photoCapture');
          const jpeg       = await normaliseToJpeg(photoUri).catch(() => photoUri);
          const persisted  = await enqueuePendingPhoto(`end-${b.id}-${today}`, jpeg);
          console.log('[Photo] end-session photo queued:', persisted);
        }
      }
      const endTime = utcNowIso();
      sessionEndRef.current = endTime;
      setSessionEnd(endTime);
      setEndSelectMode(false);
      setEndCheckoutSelection(new Set());
      await recordSessionEnd(b.id, today, endTime);
      // Enqueue End Session for durable offline delivery — replaces fire-and-forget.
      const { enqueueSessionEnd } = await import('../../src/db/outbox');
      await enqueueSessionEnd(b.id, today, endTime);
      // Best-effort immediate drain; session_end_outbox retries if offline.
      void import('../../src/sync/engine').then(({ drainOutbox }) =>
        drainOutbox().catch(() => undefined),
      );
      await refreshStates(members);
      bumpEpoch();
      refreshPending();
      flash(toCheckOut.length
        ? `Session ended — ${toCheckOut.length} checked out`
        : 'Session ended', 'ok');
    } finally {
      bulkBusy.current = false;
    }
  }

  /** Capture a photo for end-session. Returns uri, 'cancelled', or 'denied'. */
  async function captureEndPhoto(): Promise<string | 'cancelled' | 'denied'> {
    try {
      const { status } = await Camera.Camera.requestCameraPermissionsAsync();
      if (status !== Camera.PermissionStatus.GRANTED) return 'denied';
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: 'images', quality: 0.85, allowsEditing: false, exif: false,
      });
      if (result.canceled || !result.assets?.[0]?.uri) return 'cancelled';
      return result.assets[0].uri;
    } catch {
      return 'cancelled';
    }
  }

  async function toggleMember(member: MemberDto) {
    const key = member.id;
    if (inFlight.current.has(key) || !batch || sessionEnded) return;
    // C9: Before session start, individual marking is disabled
    if (!sessionOpen) return;
    inFlight.current.add(key);

    const today = istDayKey(utcNowIso());
    const ps    = punchStates.get(member.id);
    // Snapshot for rollback
    const prevState = ps ?? {
      memberId: member.id, punchedIn: false, punchInTime: null, punchOutTime: null,
      punchInEventId: null, punchInSynced: false, punchInState: null, punchInRejectReason: null,
    };

    // Apply optimistic mark to mirror immediately — renders in one frame
    if (!ps?.punchedIn) {
      applyOptimisticMark(member.id, 'punch_in', today, utcNowIso());
    }

    const t0 = Date.now();

    try {
      if (!ps?.punchedIn) {
        // Photo is required before saving a single mark-in.
        let photoUri: string | null = null;
        try {
          const { status } = await Camera.Camera.requestCameraPermissionsAsync();
          if (status !== Camera.PermissionStatus.GRANTED) {
            flash('Camera permission required to mark present.', 'warn');
            rollbackOptimisticMark(member.id, today, prevState);
            return;
          }
          const result = await ImagePicker.launchCameraAsync({
            mediaTypes: 'images', quality: 0.85, allowsEditing: false, exif: false,
          });
          if (result.canceled || !result.assets?.[0]?.uri) {
            flash('Photo required — tap the student again to mark present.', 'warn');
            rollbackOptimisticMark(member.id, today, prevState);
            return;
          }
          photoUri = result.assets[0].uri;
        } catch {
          flash('Camera error — could not open camera. Try again.', 'warn');
          rollbackOptimisticMark(member.id, today, prevState);
          return;
        }

        const outcome = await capturePunch({ kind: 'punch_in', member, batch });
        bumpEpoch();
        refreshPending();
        triggerSync();
        // Queue the photo that was already captured, keyed to the new event.
        void queueClassPhoto(outcome.eventId, photoUri).catch(() => null);
        // Members don't change mid-session — only re-read punch states, not the full cache
        await refreshStates(members);
        console.log(`[Perf] mark present: ${Date.now() - t0}ms`);
        if (graceClosed && sessionStart) {
          const diffMin = (Date.now() - new Date(sessionStart).getTime()) / 60_000;
          const lateMin = Math.round(diffMin - 15);
          const est     = Math.max(0, Math.round(((SESSION_DURATION_MIN - lateMin) / SESSION_DURATION_MIN) * 100));
          flash(`${member.firstName} checked in — ${lateMin}m late · ~${est}% attendance`, 'warn');
        }
      } else if (!ps.punchOutTime) {
        const voided = await voidPunchIn(member.id, today);
        if (voided) {
          bumpEpoch();
          refreshPending();
          await refreshStates(members);
          flash(`${member.firstName} unchecked — marked absent`, 'info');
        } else {
          setDialog({
            title: 'Mark Absent',
            body: `${member.firstName} ${member.lastName ?? ''} has already synced to the server. Send a correction to mark them absent?`,
            confirmLabel: 'Mark Absent',
            confirmVariant: 'danger',
            iconName: 'person-remove-outline',
            onConfirm: async () => {
              setDialog(null);
              await capturePunch({ kind: 'punch_out', member, batch });
              bumpEpoch();
              refreshPending();
              await refreshStates(members);
              flash(`${member.firstName} corrected — marked absent`, 'warn');
            },
          });
        }
      }
    } finally {
      inFlight.current.delete(key);
    }
  }

  const handleToggle = useCallback((member: MemberDto) => { void toggleMember(member); }, [
    batch, sessionEnded, punchStates, graceClosed, sessionStart,
  ]);

  // ── Multi-select: tap absent students to build a selection, then mark all present with one class photo ──
  const selectionMode = selection.size > 0;

  const toggleSelect = useCallback((member: MemberDto) => {
    // Guard: only absent visible (active + dropout) students can be selected
    const ps = punchStates.get(member.id);
    if (ps?.punchedIn || (!isActive(member) && !isDropout(member))) return;
    setSelection((prev) => {
      const next = new Set(prev);
      if (next.has(member.id)) next.delete(member.id);
      else next.add(member.id);
      return next;
    });
  }, [punchStates]);

  const clearSelection = useCallback(() => setSelection(new Set()), []);

  // Select every currently-absent active/dropout student at once
  const selectAllAbsent = useCallback(() => {
    const absentIds = visibleMembers
      .filter((m) => !punchStates.get(m.id)?.punchedIn && sessionOpen && !sessionEnded)
      .map((m) => m.id);
    setSelection(new Set(absentIds));
  }, [visibleMembers, punchStates, sessionOpen, sessionEnded]);

  /**
   * Mark all selected absent students present.
   * Photo is REQUIRED — opens camera, shows preview modal, then confirms.
   */
  async function markSelectionPresent() {
    if (!batch || !sessionOpen || sessionEnded || multiBusy) return;
    if (selection.size === 0) return;

    // Re-resolve members from current state (race-condition guard)
    const selectedMembers = members.filter(
      (m) => selection.has(m.id) && isVisible(m) && !punchStates.get(m.id)?.punchedIn,
    );
    if (selectedMembers.length === 0) {
      flash('All selected students are already present.', 'warn');
      clearSelection();
      return;
    }

    // Open camera
    let photoUri: string | null = null;
    try {
      const { status } = await Camera.Camera.requestCameraPermissionsAsync();
      if (status !== Camera.PermissionStatus.GRANTED) {
        flash('Camera permission required to mark students present.', 'warn');
        return;
      }
      const result = await ImagePicker.launchCameraAsync({ mediaTypes: 'images', quality: 0.85, allowsEditing: false, exif: false });
      if (result.canceled || !result.assets?.[0]?.uri) {
        flash('Photo cancelled — no students marked.', 'warn');
        return;
      }
      photoUri = result.assets[0].uri;
    } catch {
      flash('Camera error — try again.', 'warn');
      return;
    }

    // Show preview — confirm triggers the actual mark
    setPreviewPhotoUri(photoUri);
    setPreviewNames(selectedMembers.map((m) => `${m.firstName} ${m.lastName ?? ''}`.trim()));
    setPreviewKind('in');
    setPreviewMembers(selectedMembers);
    setPreviewOnConfirm(() => async (uri: string) => {
      setMultiBusy(true);
      try {
        const { eventIds, skipped } = await captureMultiPunchIn(selectedMembers, batch!, uri);
        bumpEpoch(); refreshPending(); triggerSync();
        await refreshStates(members);
        clearSelection();
        setPreviewPhotoUri(null);
        const marked = eventIds.length;
        if (marked === 0) flash('No students were marked.', 'warn');
        else if (skipped > 0) flash(`${marked} marked · ${skipped} already present (skipped)`, 'ok');
        else flash(`${marked} student${marked !== 1 ? 's' : ''} marked present`, 'ok');
      } finally {
        setMultiBusy(false);
      }
    });
  }

  const handleMarkSelectionPresent = useCallback(
    () => { void markSelectionPresent(); },
    [batch, sessionOpen, sessionEnded, multiBusy, selection, members, punchStates],
  );
  const { rows, stickyHeaderIndices } = useMemo(() => {
    const q = query.trim().toLowerCase();
    let scoped = q
      ? visibleMembers.filter((m) =>
          `${m.firstName} ${m.lastName ?? ''}`.toLowerCase().includes(q) ||
          m.code.toLowerCase().includes(q))
      : visibleMembers;

    // When trainer taps "Review absentees" after session start, filter to absent only
    if (filterAbsent && sessionOpen && !sessionEnded) {
      scoped = scoped.filter((m) => !punchStates.get(m.id)?.punchedIn);
    }

    const absent   = scoped.filter((m) => !punchStates.get(m.id)?.punchedIn);
    const present  = scoped.filter((m) =>  punchStates.get(m.id)?.punchedIn);

    // ── Tab-based rendering (C8, C11) ─────────────────────────────────────────
    // Before session start: single section "Unmarked (N)" (C8: no Absent before session ends)
    // During session, unmarked tab: only unmarked students (C11)
    // During session, present tab: present + left students with Undo
    // After session ends: Absent section only (D16: no Present tab, no mark button)
    let displayList: MemberDto[];
    let sectionTitle: string;

    if (!sessionOpen) {
      // Not started — show all as Unmarked (C9: marking disabled until Start)
      displayList = scoped;
      sectionTitle = `Unmarked (${scoped.length})`;
    } else if (sessionEnded) {
      // Session ended — show Absent only
      displayList = absent;
      sectionTitle = `Absent (${absent.length})`;
    } else if (activeTab === 'present') {
      // Present tab — all students with an In mark
      displayList = present;
      sectionTitle = `Present (${present.length})`;
    } else {
      // Unmarked tab (default during session)
      displayList = absent;
      sectionTitle = `Unmarked (${absent.length})`;
    }

    const out: SessionRow[] = [];
    const sticky: number[] = [];
    const pushSection = (title: string, list: MemberDto[]) => {
      if (!list.length) return;
      sticky.push(out.length);
      out.push({ kind: 'header', key: `hdr-${title}`, title });
      for (const m of list) {
        const ps   = punchStates.get(m.id);
        const checked = ps?.punchedIn ?? false;
        const late    = checked && ps?.punchInTime ? lateEstimate(ps.punchInTime) : null;
        const histPct = m.attendancePercentage ?? null;
        out.push({
          kind: 'member',
          key: m.id,
          member: m,
          checked,
          left: false,
          lateMin: late?.lateMin ?? null,
          latePct: late?.pct ?? null,
          histPct,
          timeLabel: checked
            ? `In: ${fmtTime(ps?.punchInTime ?? null)}${ps?.punchOutTime ? `  ·  Out: ${fmtTime(ps.punchOutTime)}` : ''}`
            : null,
          statusBadge: m.status && m.status !== 'active' ? statusLabel(m.status) : null,
          statusBadgeColor: statusColor(m.status),
          rowDimmed: m.status === 'transferred' || m.status === 'completed',
          rowDisabled: sessionEnded,
          syncState: checked ? (ps?.punchInState ?? null) : null,
          rejectReason: !checked ? (ps?.punchInRejectReason ?? null) : null,
        });
      }
    };

    if (!sessionOpen) {
      pushSection(sectionTitle, displayList.filter((m) => !isDropout(m)));
      const dropouts = displayList.filter(isDropout);
      if (dropouts.length > 0) pushSection(`Dropouts (${dropouts.length}) — mark manually`, dropouts);
    } else if (sessionEnded) {
      pushSection(sectionTitle, displayList.filter((m) => !isDropout(m)));
      const dropouts = displayList.filter(isDropout);
      if (dropouts.length > 0) pushSection(`Dropouts (${dropouts.length})`, dropouts);
    } else if (activeTab === 'present') {
      pushSection(sectionTitle, displayList);
    } else {
      pushSection(sectionTitle, displayList.filter((m) => !isDropout(m)));
      const dropouts = displayList.filter(isDropout);
      if (dropouts.length > 0) pushSection(`Dropouts (${dropouts.length}) — mark manually`, dropouts);
    }

    return { rows: out, stickyHeaderIndices: sticky };
  }, [members, punchStates, query, sessionOpen, sessionEnded, sessionStart, filterAbsent, activeTab]);

  const handleEndSelectToggle = useCallback((member: MemberDto) => {
    setEndCheckoutSelection((prev) => {
      const next = new Set(prev);
      if (next.has(member.id)) next.delete(member.id);
      else next.add(member.id);
      return next;
    });
  }, []);

  const renderRow = useCallback(({ item }: { item: SessionRow }) =>
    item.kind === 'header'
      ? <HeaderRow title={item.title} />
      : <MemberRow
          item={item}
          onToggle={handleToggle}
          onSelectToggle={toggleSelect}
          selected={selection.has(item.key)}
          sessionOpen={sessionOpen}
          sessionEnded={sessionEnded}
          endSelectMode={endSelectMode}
          endSelected={endCheckoutSelection.has(item.key)}
          onEndSelectToggle={handleEndSelectToggle}
        />, [handleToggle, toggleSelect, selection, sessionOpen, sessionEnded,
             endSelectMode, endCheckoutSelection, handleEndSelectToggle]);

  const keyExtractor = useCallback((item: SessionRow) => item.key, []);

  const graceDisplay = clock.graceSecsLeft !== null
    ? `${Math.floor(clock.graceSecsLeft / 60)}m ${clock.graceSecsLeft % 60}s`
    : null;

  const elapsedDisplay = clock.elapsedSecs !== null ? fmtDuration(clock.elapsedSecs) : null;
  const remainingDisplay = clock.remainingSecs !== null ? fmtClockCountdown(clock.remainingSecs) : null;
  const schedLine = batch ? scheduleLabel(batch) : null;
  const clockHint = Math.abs(clockOffsetMinutes()) >= 1
    ? ` · device clock off by ${clockOffsetMinutes()}m`
    : '';

  const bannerBg =
    sessionEnded || clock.phase === 'overrunning' ? colors.dangerSoft :
    clock.phase === 'remaining'                    ? colors.primarySoft :
    graceOpen                                      ? colors.successSoft :
    sessionOpen                                    ? colors.dangerSoft : colors.warningSoft;

  const bannerAccent =
    sessionEnded || clock.phase === 'overrunning' ? colors.danger :
    clock.phase === 'remaining'                    ? colors.primary :
    graceOpen                                      ? colors.success :
    sessionOpen                                    ? colors.danger : colors.warning;

  function bannerTitle() {
    if (sessionEnded)
      return `Session ended · ${elapsedDisplay ?? ''}`;
    if (clock.phase === 'overrunning')
      return `Overrunning · 00:00 remaining`;
    if (clock.phase === 'remaining')
      return `Remaining ${remainingDisplay}`;
    if (graceOpen)
      return `Grace window — ${graceDisplay} left`;
    if (sessionOpen)
      return clock.noTimetable
        ? `${elapsedDisplay ?? ''} elapsed · no end time set`
        : `Elapsed ${elapsedDisplay ?? ''}`;
    return schedLine ? `Scheduled ${schedLine} IST` : 'Not started — tap Start Session';
  }

  function bannerSub() {
    if (sessionEnded)
      return `Started ${fmtTime(sessionStart)}  ·  Ended ${fmtTime(sessionEnd)}`;
    if (sessionOpen)
      return schedLine
        ? `Started ${fmtTime(sessionStart)}  ·  Ends ${batch?.scheduledEndTime ?? '--:--'} IST${clockHint}`
        : `Started ${fmtTime(sessionStart)}  ·  Check a student to record late arrival`;
    if (graceOpen)
      return `Started ${fmtTime(sessionStart)}  ·  Arrivals within grace get full attendance`;
    return schedLine
      ? `Ends ${batch?.scheduledEndTime ?? '--:--'} IST — tap Start Session when the class begins`
      : 'Tap Start Session to choose how to mark attendance';
  }

  const toastType = notice?.type === 'ok' ? 'ok' : notice?.type === 'warn' ? 'warn' : 'info';

  // ── Determine start-button label and action ───────────────────────────────
  // After session start, "Check N Absent" scrolls/filters to the absent list
  // instead of re-running bulk punch-in (which was wrongly re-marking everyone
  // and firing the "grace window open" toast on an already-started session).

  function handleStartBtn() {
    if (!sessionOpen) {
      // No session yet — show the start-choice sheet (C10)
      void startSession();
      return;
    }
    if (presentTotal === activeMembers.length && activeMembers.length > 0) {
      // All active present — no-op, button is cosmetic
      return;
    }
    if (absentCount === 0) return; // nothing to review
    // Session running with absents — toggle absent filter to show only absent students
    setFilterAbsent((v) => !v);
  }

  function startBtnLabel(): string {
    if (!sessionOpen) return 'Start Session';
    if (presentTotal === activeMembers.length && activeMembers.length > 0) return 'All Present ✓';
    if (filterAbsent) return 'Show All Students';
    if (absentCount > 0) return `Review absentees (${absentCount})`;
    return 'All Present ✓';
  }

  return (
    <View style={styles.root}>

      {/* Top bar — paddingTop clears the status bar only when SyncBar is hidden (E18).
           When SyncBar is visible it already occupies insets.top; adding it again
           would create a double gap. */}
      <View style={[styles.topBar, { paddingTop: (syncBarVisible ? 0 : insets.top) + ms(12) }]}>
        <AnimatedPressable
          onPress={() => router.back()}
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          scaleTo={0.94}
          style={styles.backBtn}
        >
          <View style={styles.backRow}>
            <Ionicons name="chevron-back" size={ms(18)} color={colors.primary} />
            <Text style={styles.backTxt}>Back</Text>
          </View>
        </AnimatedPressable>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.heading} numberOfLines={1}>{batch?.name ?? 'Loading…'}</Text>
          <Text style={styles.subheading} numberOfLines={1}>
            {batch?.code ?? ''}{schedLine ? `  ·  ${schedLine} IST` : ''}
          </Text>
        </View>
      </View>

      {/* Session banner */}
      <Animated.View
        style={[styles.banner, { backgroundColor: bannerBg, opacity: bannerOpacity }]}
      >
        <View style={[styles.bannerAccentBar, { backgroundColor: bannerAccent }]}>
          {graceOpen && <PulseDot color={colors.success} />}
        </View>
        <View style={styles.bannerTextWrap}>
          <Text style={[styles.bannerTitle, { color: bannerAccent }]} numberOfLines={2}>
            {bannerTitle()}
          </Text>
          <Text style={styles.bannerSub} numberOfLines={2}>{bannerSub()}</Text>
        </View>
      </Animated.View>

      {/* Search */}
      <View style={styles.searchWrap}>
        <SearchBar
          value={query}
          onChange={(t) => { setQuery(t); if (t) setFilterAbsent(false); if (t) clearSelection(); }}
          placeholder={filterAbsent ? `${absentCount} absent students…` : `Search ${visibleMembers.length} students…`}
        />
      </View>
      {/* Absent-filter chip */}
      {filterAbsent && sessionOpen && !sessionEnded && (
        <View style={styles.filterChip}>
          <Ionicons name="filter" size={ms(13)} color={colors.primary} />
          <Text style={styles.filterChipTxt}>Showing absent students only</Text>
          <TouchableOpacity onPress={() => setFilterAbsent(false)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Ionicons name="close-circle" size={ms(16)} color={colors.textMuted} />
          </TouchableOpacity>
        </View>
      )}

      {/* Stats bar */}
      <View style={styles.statsBar}>
        <View style={[styles.statCell, styles.statCellBorder]}>
          <Text style={[styles.statNum, { color: colors.text }]} numberOfLines={1} adjustsFontSizeToFit>
            {activeMembers.length}
          </Text>
          <Text style={styles.statLbl}>Enrolled</Text>
        </View>
        <View style={[styles.statCell, styles.statCellBorder]}>
          <Text style={{ fontSize: fs(19), fontWeight: '700', color: '#059669' }} numberOfLines={1} adjustsFontSizeToFit>
            {presentTotal}
            {dropoutPresentCount > 0 && (
              <Text style={{ fontSize: fs(11), fontWeight: '500' }}> +{dropoutPresentCount} dropout</Text>
            )}
          </Text>
          <Text style={styles.statLbl}>Present</Text>
        </View>
        <View style={styles.statCell}>
          <Text style={[styles.statNum, { color: sessionEnded ? colors.danger : colors.textSoft }]} numberOfLines={1} adjustsFontSizeToFit>
            {absentCount}
          </Text>
          <Text style={styles.statLbl}>{sessionEnded ? 'Absent' : 'Unmarked'}</Text>
        </View>
      </View>

      {/* Action buttons */}
      <View style={styles.actionRow}>
        {!sessionEnded ? (
          <AnimatedPressable
            style={[
              styles.primaryBtn,
              presentTotal === members.length && members.length > 0 && styles.primaryBtnDone,
              activeMembers.length === 0 && styles.primaryBtnLocked,
            ]}
            onPress={activeMembers.length === 0 ? undefined : handleStartBtn}
            disabled={busy || activeMembers.length === 0}
            scaleTo={0.97}
          >
            <View style={styles.btnInner}>
              <Ionicons
                name={activeMembers.length === 0
                  ? 'people-outline'
                  : !sessionOpen
                    ? 'play'
                    : presentTotal === activeMembers.length && activeMembers.length > 0
                      ? 'checkmark'
                      : filterAbsent ? 'list-outline' : 'checkbox-outline'}
                size={ms(16)}
                color={activeMembers.length === 0 ? colors.textMuted : '#ffffff'}
              />
              <Text
                style={[
                  styles.primaryBtnTxt,
                  activeMembers.length === 0 && { color: colors.textMuted },
                ]}
                numberOfLines={1}
              >
                {activeMembers.length === 0 ? 'No students enrolled' : startBtnLabel()}
              </Text>
            </View>
          </AnimatedPressable>
        ) : (
          /* Session ended for today — show locked state, no re-open */
          <View style={[styles.primaryBtn, styles.primaryBtnLocked]}>
            <View style={styles.btnInner}>
              <Ionicons name="lock-closed" size={ms(16)} color={colors.textMuted} />
              <Text style={[styles.primaryBtnTxt, { color: colors.textMuted }]} numberOfLines={1}>
                Session complete for today
              </Text>
            </View>
          </View>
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
          <View style={styles.btnInner}>
            <Ionicons
              name={sessionEnded ? 'checkmark-circle' : 'stop'}
              size={ms(15)}
              color={sessionEnded ? colors.success : colors.danger}
            />
            <Text
              style={[styles.endBtnTxt, sessionEnded && { color: colors.success }]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.75}
            >
              {sessionEnded ? 'Ended' : 'End Session'}
            </Text>
          </View>
        </AnimatedPressable>
      </View>

      {/* Selection bar — appears when any absent student is selected */}
      {selectionMode && (
        <SelectionBar
          count={selection.size}
          totalAbsent={absentCount}
          onCancel={clearSelection}
          onSelectAll={selectAllAbsent}
          onMarkPresent={handleMarkSelectionPresent}
          busy={multiBusy}
          disabled={!sessionOpen || sessionEnded}
        />
      )}

      {/* Tab bar — only during an active (not-yet-ended) session (C11) */}
      {sessionOpen && !sessionEnded && (
        <View style={styles.tabBar}>
          <TouchableOpacity
            style={[styles.tab, activeTab === 'unmarked' && styles.tabActive]}
            onPress={() => { setActiveTab('unmarked'); setFilterAbsent(false); }}
            activeOpacity={0.75}
          >
            <Text style={[styles.tabTxt, activeTab === 'unmarked' && styles.tabTxtActive]}>
              Unmarked ({absentCount})
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.tab, activeTab === 'present' && styles.tabActive]}
            onPress={() => setActiveTab('present')}
            activeOpacity={0.75}
          >
            <Text style={[styles.tabTxt, activeTab === 'present' && styles.tabTxtActive]}>
              Present ({presentVisible.length})
            </Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Student list */}
      <View style={styles.listWrapper}>
        <FlashList
          data={rows}
          renderItem={renderRow}
          keyExtractor={keyExtractor}
          getItemType={(item) => item.kind}
          stickyHeaderIndices={stickyHeaderIndices}
          ListEmptyComponent={
            busy
              ? <SkeletonLoader rows={7} />
              : (
                <Text style={styles.empty}>
                  {sessionEnded && absentCount === 0
                    ? 'No absentees — everyone attended!'
                    : query
                      ? `No students match "${query}".`
                      : sessionOpen && !sessionEnded && activeTab === 'unmarked' && absentCount === 0
                        ? 'All students marked present ✓'
                        : 'No students in this batch.'}
                </Text>
              )
          }
          onRefresh={reload}
          refreshing={busy}
          contentContainerStyle={{ paddingBottom: ms(24) }}
        />
      </View>

      <Toast message={notice?.text ?? null} type={toastType} />

      <ConfirmDialog
        config={dialog}
        visible={dialog !== null}
        busy={busy}
        onCancel={() => setDialog(null)}
      />

      {/* Start-choice sheet (C10) */}
      <Modal
        visible={startChoiceVisible}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setStartChoiceVisible(false)}
      >
        <TouchableWithoutFeedback onPress={() => setStartChoiceVisible(false)}>
          <View style={dlg.backdrop}>
            <TouchableWithoutFeedback>
              <View style={dlg.card}>
                <View style={[dlg.iconWrap, { backgroundColor: colors.primarySoft }]}>
                  <Ionicons name="play-circle-outline" size={ms(28)} color={colors.primary} />
                </View>
                <Text style={dlg.title}>Start Session</Text>
                <Text style={dlg.body}>How would you like to mark attendance for today?</Text>
                <View style={dlg.divider} />

                <TouchableOpacity
                  style={[dlg.btn, dlg.btnPrimary]}
                  onPress={() => { void startWithMarkAll(); }}
                  activeOpacity={0.82}
                >
                  <Text style={dlg.btnTxtLight}>Mark all present</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[dlg.btn, { backgroundColor: colors.warningSoft, marginBottom: ms(8) }]}
                  onPress={() => { void startWithLastClass(); }}
                  activeOpacity={0.82}
                >
                  <Text style={[dlg.btnTxtLight, { color: '#92400e' }]}>Same as last class</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={dlg.btnCancel}
                  onPress={() => { void startOneByOne(); }}
                  activeOpacity={0.7}
                >
                  <Text style={dlg.btnTxtCancel}>Mark one by one</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[dlg.btnCancel, { marginTop: ms(4) }]}
                  onPress={() => setStartChoiceVisible(false)}
                  activeOpacity={0.7}
                >
                  <Text style={[dlg.btnTxtCancel, { color: colors.textFaint }]}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* End-session individual checkout bar — appears when endSelectMode is active */}
      {endSelectMode && (
        <View style={sel.bar}>
          <TouchableOpacity
            onPress={() => { setEndSelectMode(false); setEndCheckoutSelection(new Set()); }}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            style={sel.cancelBtn}
          >
            <Ionicons name="close" size={ms(20)} color={colors.textSoft} />
          </TouchableOpacity>
          <View style={sel.mid}>
            <Text style={sel.countTxt}>
              {endCheckoutSelection.size > 0
                ? `${endCheckoutSelection.size} selected to check out`
                : 'Tap present students to select for check-out'}
            </Text>
          </View>
          <TouchableOpacity
            style={[sel.markBtn, { backgroundColor: colors.danger }, endCheckoutSelection.size === 0 && sel.markBtnDisabled]}
            onPress={() => { void commitCheckoutSelection(); }}
            disabled={endCheckoutSelection.size === 0}
            activeOpacity={0.8}
          >
            <Ionicons name="stop" size={ms(16)} color="#ffffff" />
            <Text style={sel.markTxt}>Check Out &amp; End</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* End Session choice sheet (B) */}
      <Modal
        visible={endChoiceVisible}
        transparent
        animationType="slide"
        statusBarTranslucent
        onRequestClose={() => setEndChoiceVisible(false)}
      >
        <TouchableWithoutFeedback onPress={() => setEndChoiceVisible(false)}>
          <View style={dlg.backdrop}>
            <TouchableWithoutFeedback>
              <View style={dlg.card}>
                <View style={[dlg.iconWrap, { backgroundColor: colors.dangerSoft }]}>
                  <Ionicons name="stop-circle-outline" size={ms(28)} color={colors.danger} />
                </View>
                <Text style={dlg.title}>End Session</Text>
                <Text style={dlg.body}>
                  {`${endPresentMembersRef.current.length} student${endPresentMembersRef.current.length !== 1 ? 's' : ''} present. How would you like to record check-outs?`}
                </Text>
                <View style={dlg.divider} />
                <TouchableOpacity
                  style={[dlg.btn, dlg.btnDanger]}
                  onPress={() => { void endWithMarkAll(); }}
                  activeOpacity={0.82}
                >
                  <Text style={dlg.btnTxtLight}>Check out all</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[dlg.btn, { backgroundColor: colors.warningSoft, marginBottom: ms(8) }]}
                  onPress={() => { void endWithSelectIndividual(); }}
                  activeOpacity={0.82}
                >
                  <Text style={[dlg.btnTxtLight, { color: '#92400e' }]}>Select individual</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={dlg.btnCancel}
                  onPress={() => setEndChoiceVisible(false)}
                  activeOpacity={0.7}
                >
                  <Text style={dlg.btnTxtCancel}>Cancel</Text>
                </TouchableOpacity>
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>

      {/* Photo confirm modal */}
      {previewPhotoUri && (
        <Modal visible transparent animationType="slide" statusBarTranslucent onRequestClose={() => setPreviewPhotoUri(null)}>
          <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' }}>
            <View style={{ backgroundColor: colors.card, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: ms(20), gap: ms(12) }}>
              <Text style={{ fontSize: fs(16), fontWeight: weight.heading, color: colors.text, marginBottom: ms(4) }}>
                {previewKind === 'in' ? 'Confirm mark present' : 'Confirm check out'} · {previewNames.length} student{previewNames.length !== 1 ? 's' : ''}
              </Text>
              <Image source={{ uri: previewPhotoUri }} style={{ width: '100%', height: ms(200), borderRadius: ms(10) }} resizeMode="cover" />
              <View style={{ maxHeight: ms(120), overflow: 'hidden' }}>
                {previewNames.map((n, i) => (
                  <Text key={i} style={{ fontSize: fs(13), color: colors.textSoft, paddingVertical: ms(2) }}>• {n}</Text>
                ))}
              </View>
              <View style={{ flexDirection: 'row', gap: ms(10), paddingTop: ms(4) }}>
                <TouchableOpacity
                  style={{ flex: 1, borderWidth: 1.5, borderColor: colors.border, borderRadius: radius.button, paddingVertical: ms(13), alignItems: 'center' }}
                  onPress={async () => {
                    try {
                      const result = await ImagePicker.launchCameraAsync({ mediaTypes: 'images', quality: 0.85, allowsEditing: false, exif: false });
                      if (!result.canceled && result.assets?.[0]?.uri) setPreviewPhotoUri(result.assets[0].uri);
                    } catch { /* ignore */ }
                  }}
                  disabled={multiBusy}
                >
                  <Text style={{ color: colors.textMuted, fontWeight: weight.heading, fontSize: fs(14) }}>Retake</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{ flex: 2, backgroundColor: previewKind === 'in' ? colors.primary : colors.danger, borderRadius: radius.button, paddingVertical: ms(13), alignItems: 'center' }}
                  onPress={() => { if (previewOnConfirm && previewPhotoUri) void previewOnConfirm(previewPhotoUri); }}
                  disabled={multiBusy}
                >
                  <Text style={{ color: '#fff', fontWeight: weight.heading, fontSize: fs(14) }}>
                    {multiBusy ? 'Saving…' : 'Confirm'}
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </View>
  );
}

// ─── Styles ───────────────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  root:        { flex: 1, backgroundColor: colors.card },
  listWrapper: { flex: 1 },

  topBar: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing.h,
    paddingBottom: ms(12),
    borderBottomWidth: 1, borderBottomColor: colors.border,
    gap: ms(12),
  },
  backBtn:    { flexShrink: 0, paddingRight: ms(4) },
  backRow:    { flexDirection: 'row', alignItems: 'center', gap: ms(2) },
  backTxt:    { color: colors.primary, fontWeight: weight.heading, fontSize: fs(15) },
  heading:    { fontWeight: weight.heading, fontSize: fs(15), color: colors.text },
  subheading: { fontSize: fs(11), color: colors.textMuted, marginTop: ms(2) },

  banner:          {
    flexDirection: 'row', alignItems: 'stretch',
    borderRadius: radius.card,
    marginHorizontal: spacing.h,
    marginTop: spacing.v,
    overflow: 'hidden',
    ...shadow.pill,
  },
  bannerAccentBar: { width: ms(5), alignItems: 'center', justifyContent: 'center', borderTopLeftRadius: radius.card, borderBottomLeftRadius: radius.card },
  bannerTitle:     { fontWeight: weight.heading, fontSize: fs(13) },
  bannerSub:       { fontSize: fs(12), color: colors.textSoft, marginTop: ms(3) },
  bannerTextWrap:  { paddingHorizontal: spacing.v, paddingVertical: ms(10), flex: 1, minWidth: 0 },
  pulseDot:        { width: ms(8), height: ms(8), borderRadius: ms(4) },

  searchWrap: { paddingHorizontal: spacing.h, paddingVertical: spacing.v - ms(2) },
  filterChip: {
    flexDirection: 'row', alignItems: 'center', gap: ms(6),
    marginHorizontal: spacing.h, marginBottom: ms(4),
    backgroundColor: colors.primarySoft,
    borderRadius: radius.pill,
    paddingHorizontal: ms(12), paddingVertical: ms(6),
  },
  filterChipTxt: { flex: 1, fontSize: fs(12), color: colors.primary, fontWeight: weight.label },

  statsBar:       {
    flexDirection: 'row',
    backgroundColor: colors.bg,
    borderBottomWidth: 1, borderBottomColor: colors.border,
    paddingVertical: ms(10),
  },
  statCell:       { flex: 1, alignItems: 'center' },
  statCellBorder: { borderRightWidth: 1, borderRightColor: colors.border },
  statNum:        { fontSize: fs(19), fontWeight: weight.number },
  statLbl:        { fontSize: fs(10), color: colors.textMuted, marginTop: ms(1), fontWeight: weight.label },

  actionRow:      {
    flexDirection: 'row',
    gap: ms(8),
    paddingHorizontal: spacing.h,
    paddingVertical: ms(10),
  },
  primaryBtn:     {
    flex: 3,
    backgroundColor: colors.primary,
    borderRadius: radius.button,
    paddingVertical: ms(13),
    alignItems: 'center',
    justifyContent: 'center',
    // Minimum touch target height
    minHeight: ms(48),
  },
  primaryBtnDone:   { backgroundColor: colors.success },
  primaryBtnLocked: { backgroundColor: colors.neutralSoft, borderWidth: 1, borderColor: colors.border },
  primaryBtnTxt:  { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(13), flexShrink: 1 },
  btnInner:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: ms(6), paddingHorizontal: ms(4), flexShrink: 1 },
  endBtn:         {
    flex: 2,
    borderWidth: 2, borderColor: colors.danger,
    borderRadius: radius.button,
    paddingVertical: ms(13),
    paddingHorizontal: ms(8),
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: ms(48),
    overflow: 'hidden',
  },
  endBtnOff:      { borderColor: '#d1d5db', opacity: 0.45 },
  endBtnTxt:      { color: colors.danger, fontWeight: weight.heading, fontSize: fs(13), flexShrink: 1, textAlign: 'center' },

  sectionHeader: {
    backgroundColor: colors.bg,
    paddingHorizontal: spacing.h,
    paddingVertical: ms(6),
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  sectionTitle:  { fontSize: fs(12), fontWeight: weight.heading, color: colors.textSoft },

  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: ms(8), paddingHorizontal: spacing.h,
    borderBottomWidth: 1, borderBottomColor: colors.bg,
    gap: ms(10),
    backgroundColor: colors.card,
  },
  rowInactive:  { opacity: 0.55 },
  rowSelected:  { backgroundColor: colors.primarySoft },
  rowPresent:   { backgroundColor: '#f0fdf4' }, // very light green tint

  nameRow:     { flexDirection: 'row', alignItems: 'center', gap: ms(5), flexWrap: 'wrap' },
  name:        { fontWeight: weight.heading, fontSize: fs(14), color: colors.text, flexShrink: 1 },
  namePresent: { color: colors.success },
  nameDropout: { color: colors.danger },
  nameLeft:    { color: colors.neutral },
  metaRow:     { flexDirection: 'row', alignItems: 'center', gap: ms(10), marginTop: ms(2) },
  code:        { color: colors.textMuted, fontSize: fs(12) },
  histPct:     { fontSize: fs(12), fontWeight: weight.heading },
  timeNote:    { color: colors.textMuted, fontSize: fs(12), marginTop: ms(3) },
  doneHint:    { fontSize: fs(11), color: colors.textFaint, marginLeft: ms(4), flexShrink: 0 },

  syncChip:       {
    flexDirection: 'row', alignItems: 'center', gap: ms(3),
    borderRadius: ms(4), paddingHorizontal: ms(6), paddingVertical: ms(2),
    flexShrink: 0, marginLeft: ms(4),
  },
  syncChipTxt:   { fontSize: fs(10), fontWeight: weight.label },

  selectionCircle:       {
    width: ms(26), height: ms(26), borderRadius: ms(13),
    borderWidth: 2, borderColor: colors.border,
    alignItems: 'center', justifyContent: 'center',
    flexShrink: 0,
  },
  selectionCircleActive: { backgroundColor: colors.primary, borderColor: colors.primary },

  badge:     { borderRadius: ms(4), paddingHorizontal: ms(6), paddingVertical: ms(2) },
  badgeTxt:  { color: '#ffffff', fontSize: fs(10), fontWeight: weight.heading },
  lateBadge: { backgroundColor: colors.warningSoft, borderRadius: ms(4), paddingHorizontal: ms(6), paddingVertical: ms(2) },
  lateTxt:   { color: '#b45309', fontSize: fs(10), fontWeight: weight.heading },
  leftBadge: { backgroundColor: colors.neutralSoft, borderRadius: ms(4), paddingHorizontal: ms(6), paddingVertical: ms(2) },
  leftTxt:   { color: colors.neutral, fontSize: fs(10), fontWeight: weight.label },

  empty:    { color: colors.textFaint, textAlign: 'center', marginTop: ms(32), fontSize: fs(14), paddingHorizontal: spacing.h },

  // Tab bar — Unmarked / Present tabs during active session (C11)
  tabBar:    {
    flexDirection: 'row',
    backgroundColor: colors.bg,
    borderBottomWidth: 1, borderBottomColor: colors.border,
  },
  tab:       { flex: 1, paddingVertical: ms(10), alignItems: 'center' },
  tabActive: { borderBottomWidth: 2, borderBottomColor: colors.primary },
  tabTxt:    { fontSize: fs(13), color: colors.textMuted, fontWeight: weight.label },
  tabTxtActive: { color: colors.primary, fontWeight: weight.heading },
});

// ─── Dialog styles (separate sheet — referenced by ConfirmDialog only) ────────
const dlg = StyleSheet.create({
  backdrop:  {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: ms(24),
  },
  card: {
    width: '100%',
    backgroundColor: colors.card,
    borderRadius: ms(20),
    paddingTop: ms(28),
    paddingBottom: ms(16),
    paddingHorizontal: ms(20),
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.18,
    shadowRadius: 24,
    elevation: 12,
  },
  iconWrap: {
    width: ms(56), height: ms(56), borderRadius: ms(28),
    alignSelf: 'center',
    alignItems: 'center', justifyContent: 'center',
    marginBottom: ms(16),
  },
  title: {
    fontSize: fs(18), fontWeight: weight.heading,
    color: colors.text, textAlign: 'center',
    marginBottom: ms(8),
  },
  body: {
    fontSize: fs(14), color: colors.textMuted,
    textAlign: 'center', lineHeight: fs(22),
    marginBottom: ms(20),
  },
  divider: {
    height: 1, backgroundColor: colors.border, marginBottom: ms(12),
  },
  btn: {
    borderRadius: radius.button + 2,
    paddingVertical: ms(14),
    alignItems: 'center', justifyContent: 'center',
    minHeight: ms(50),
    marginBottom: ms(8),
  },
  btnPrimary: { backgroundColor: colors.primary },
  btnDanger:  { backgroundColor: colors.danger },
  btnTxtLight:{ color: '#ffffff', fontWeight: weight.heading, fontSize: fs(15) },
  btnCancel:  {
    borderRadius: radius.button + 2,
    paddingVertical: ms(13),
    alignItems: 'center', justifyContent: 'center',
    backgroundColor: colors.neutralSoft,
    minHeight: ms(48),
  },
  btnTxtCancel: { color: colors.textMuted, fontWeight: weight.label, fontSize: fs(15) },
});

// ─── Selection bar + row styles ───────────────────────────────────────────────
const sel = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: ms(10),
    paddingHorizontal: spacing.h,
    paddingVertical: ms(10),
    backgroundColor: colors.card,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  cancelBtn:       { padding: ms(4) },
  mid:             { flex: 1, gap: ms(2) },
  countTxt:        { fontSize: fs(14), fontWeight: weight.heading, color: colors.text },
  selectAllTxt:    { fontSize: fs(12), color: colors.primary, fontWeight: weight.label },
  markBtn:         {
    flexDirection: 'row',
    alignItems: 'center',
    gap: ms(6),
    backgroundColor: colors.primary,
    borderRadius: radius.button,
    paddingVertical: ms(10),
    paddingHorizontal: ms(16),
    minHeight: ms(42),
  },
  markBtnDisabled: { opacity: 0.45 },
  markTxt:         { color: '#ffffff', fontWeight: weight.heading, fontSize: fs(13) },
});
