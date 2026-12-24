import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, RefreshControl, ScrollView,
  StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useRouter } from 'expo-router';
import NetInfo from '@react-native-community/netinfo';
import type { BatchDto } from '../../src/api/types';
import { loadCached, refreshReference } from '../../src/sync/reference';
import { pendingCount, todayPunchStates, getSessionStart } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { useSession } from '../../src/auth/useSession';
import { istDayKey, utcNowIso, formatIst } from '../../src/lib/time';
import { GRACE_MINUTES } from '../../src/features/attendance/punch';

interface BatchCard {
  batch: BatchDto;
  totalEnrolled: number; // ALL members (active + inactive + dropout)
  presentCount: number;
  leftCount: number;
  sessionStart: string | null;
  graceOpen: boolean;
  graceSecsLeft: number | null;
}

export default function DashboardScreen() {
  const router  = useRouter();
  const { state } = useSession();

  const [cards,   setCards]   = useState<BatchCard[]>([]);
  const [busy,    setBusy]    = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [pending, setPending] = useState(0);
  const [online,  setOnline]  = useState(true);
  const [notice,  setNotice]  = useState<{ text: string; ok: boolean } | null>(null);
  const [nowMs,   setNowMs]   = useState(Date.now());
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { const id = setInterval(() => setNowMs(Date.now()), 1_000); return () => clearInterval(id); }, []);
  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) =>
      setOnline(s.isConnected === true && s.isInternetReachable !== false));
    return unsub;
  }, []);

  const assignedBatchIds = useMemo((): Set<string> | null => {
    const ids = state.user?.assignedBatchIds;
    return ids == null ? null : new Set(ids);
  }, [state.user]);

  function flash(text: string, ok = true) {
    setNotice({ text, ok });
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(null), 4_000);
  }

  const buildCards = useCallback(async () => {
    const cached = await loadCached();
    const today  = istDayKey(utcNowIso());
    const visible = assignedBatchIds === null
      ? cached.batches
      : cached.batches.filter((b) => assignedBatchIds.has(b.id));

    const result: BatchCard[] = [];
    for (const batch of visible) {
      // Count ALL members (including dropout/transferred) — they can be marked
      const allMembers = cached.members.filter((m) => m.batchId === batch.id);
      const memberIds  = allMembers.map((m) => m.id);
      const [states, sessionStart] = await Promise.all([
        memberIds.length ? todayPunchStates(memberIds, today) : Promise.resolve(new Map()),
        getSessionStart(batch.id, today),
      ]);
      let presentCount = 0, leftCount = 0;
      for (const s of states.values()) {
        if (s.punchedIn && !s.anyPunchOut) presentCount++;  // checked in, not left
        if (s.punchedOut) leftCount++;                       // genuinely left
      }
      const graceMs      = GRACE_MINUTES * 60_000;
      const elapsed      = sessionStart ? Date.now() - new Date(sessionStart).getTime() : null;
      const graceOpen    = elapsed !== null && elapsed < graceMs;
      const graceSecsLeft = graceOpen ? Math.ceil((graceMs - elapsed!) / 1_000) : null;
      result.push({ batch, totalEnrolled: allMembers.length, presentCount, leftCount, sessionStart, graceOpen, graceSecsLeft });
    }
    setCards(result);
    setPending(await pendingCount());
  }, [assignedBatchIds]);

  const reload = useCallback(async () => {
    setBusy(true);
    try {
      await buildCards();
      try { await refreshReference(); await buildCards(); }
      catch { flash('Showing cached data — could not reach server.', false); }
    } finally { setBusy(false); }
  }, [buildCards]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Live grace countdown without SQLite reads
  const liveCards = useMemo(() => cards.map((c) => {
    if (!c.sessionStart) return c;
    const elapsed      = nowMs - new Date(c.sessionStart).getTime();
    const graceOpen    = elapsed < GRACE_MINUTES * 60_000;
    const graceSecsLeft = graceOpen ? Math.ceil((GRACE_MINUTES * 60_000 - elapsed) / 1_000) : null;
    return { ...c, graceOpen, graceSecsLeft };
  }), [cards, nowMs]);

  async function syncNow() {
    if (syncing) return;
    setSyncing(true);
    try {
      const r = await drainOutbox();
      setPending(await pendingCount());
      await buildCards(); // refresh present counts
      flash(
        r.uploaded > 0
          ? `✓ Synced ${r.uploaded} event${r.uploaded !== 1 ? 's' : ''}`
          : r.failed > 0
            ? `${r.failed} events failed — will retry`
            : '✓ Already up to date',
        r.failed === 0,
      );
    } catch {
      flash('Sync error — will retry automatically', false);
    } finally {
      setSyncing(false);
    }
  }

  // ── Render helpers ─────────────────────────────────────────────────────────
  function graceLabel(c: BatchCard): { text: string; color: string } | null {
    if (c.graceSecsLeft !== null) {
      const m = Math.floor(c.graceSecsLeft / 60), s = c.graceSecsLeft % 60;
      return { text: `Grace ${m}m ${s}s`, color: '#059669' };
    }
    if (c.sessionStart && !c.graceOpen) return { text: 'Grace closed', color: '#6b7280' };
    return null;
  }

  return (
    <ScrollView style={styles.root} refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} />}>

      {/* Status bar */}
      <View style={styles.statusRow}>
        {!online && <View style={styles.offlineDot} />}
        <Text style={[styles.pendingTxt, pending > 0 && styles.pendingWarn]}>
          {pending > 0 ? `${pending} pending sync` : '✓ All synced'}
        </Text>
        <TouchableOpacity
          onPress={() => void syncNow()}
          disabled={syncing}
          style={styles.syncTouch}
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          {syncing
            ? <ActivityIndicator size="small" color="#2563eb" />
            : <Text style={styles.syncTxt}>Sync now</Text>}
        </TouchableOpacity>
      </View>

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

      <Text style={styles.sectionLabel}>
        Today's Sessions · {new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
        }).format(new Date())}
      </Text>

      {busy && liveCards.length === 0
        ? <ActivityIndicator style={{ marginTop: 32 }} />
        : liveCards.length === 0
          ? <Text style={styles.empty}>No batches assigned.</Text>
          : liveCards.map((card) => {
              const pct    = card.totalEnrolled > 0 ? Math.round((card.presentCount / card.totalEnrolled) * 100) : 0;
              const pctClr = pct >= 75 ? '#059669' : pct >= 50 ? '#d97706' : '#dc2626';
              const grace  = graceLabel(card);
              return (
                <TouchableOpacity
                  key={card.batch.id}
                  style={styles.card}
                  onPress={() => router.push(`/session/${card.batch.id}` as never)}
                  activeOpacity={0.75}
                >
                  <View style={styles.cardHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardTitle}>{card.batch.name}</Text>
                      <Text style={styles.cardCode}>{card.batch.code}</Text>
                    </View>
                    {grace && (
                      <View style={[styles.gracePill, { backgroundColor: grace.color }]}>
                        <Text style={styles.gracePillTxt}>{grace.text}</Text>
                      </View>
                    )}
                  </View>

                  <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${pct}%` as any, backgroundColor: pctClr }]} />
                  </View>

                  <View style={styles.statsRow}>
                    {[
                      { label: 'Enrolled', value: card.totalEnrolled,                       color: '#374151' },
                      { label: 'Present',  value: card.presentCount,                        color: '#2563eb' },
                      { label: 'Absent',   value: card.totalEnrolled - card.presentCount,   color: '#dc2626' },
                      { label: 'Left',     value: card.leftCount,                           color: '#6b7280' },
                    ].map(({ label, value, color }) => (
                      <View key={label} style={styles.chip}>
                        <Text style={[styles.chipVal, { color }]}>{value}</Text>
                        <Text style={styles.chipLbl}>{label}</Text>
                      </View>
                    ))}
                  </View>

                  <View style={styles.cardFooter}>
                    <Text style={styles.sessionStatus}>
                      {card.sessionStart ? `Started ${formatIst(card.sessionStart)}` : 'Not started'}
                    </Text>
                    <Text style={styles.tapHint}>Tap to mark →</Text>
                  </View>
                </TouchableOpacity>
              );
            })
      }

      {notice && (
        <View style={[styles.toast, { backgroundColor: notice.ok ? '#059669' : '#b45309' }]}>
          <Text style={styles.toastTxt}>{notice.text}</Text>
        </View>
      )}

      <View style={{ height: 24 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root:        { flex: 1, backgroundColor: '#f3f4f6' },
  statusRow:   { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  offlineDot:  { width: 8, height: 8, borderRadius: 4, backgroundColor: '#dc2626' },
  pendingTxt:  { flex: 1, color: '#059669', fontWeight: '600', fontSize: 13 },
  pendingWarn: { color: '#b45309' },
  syncTouch:   { minWidth: 70, alignItems: 'flex-end' },
  syncTxt:     { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  offlineBanner: { backgroundColor: '#1f2937', marginHorizontal: 16, borderRadius: 8, padding: 8, marginBottom: 4 },
  offlineText: { color: '#fff', fontSize: 12, textAlign: 'center' },
  warnBanner:  { backgroundColor: '#fef3c7', marginHorizontal: 16, borderRadius: 8, padding: 10, marginBottom: 4 },
  warnText:    { color: '#92400e', fontSize: 13, textAlign: 'center' },
  sectionLabel:{ fontSize: 12, fontWeight: '700', color: '#6b7280', textTransform: 'uppercase', letterSpacing: 0.5, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
  card:        { backgroundColor: '#fff', marginHorizontal: 16, marginBottom: 12, borderRadius: 14, padding: 16, shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.08, shadowRadius: 4, elevation: 2 },
  cardHeader:  { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 10 },
  cardTitle:   { fontSize: 16, fontWeight: '700', color: '#111', flexWrap: 'wrap' },
  cardCode:    { fontSize: 12, color: '#6b7280', marginTop: 2 },
  gracePill:   { borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, marginLeft: 8 },
  gracePillTxt:{ color: '#fff', fontWeight: '700', fontSize: 11 },
  progressTrack: { height: 6, backgroundColor: '#e5e7eb', borderRadius: 3, marginBottom: 12, overflow: 'hidden' },
  progressFill:  { height: 6, borderRadius: 3 },
  statsRow:    { flexDirection: 'row', marginBottom: 10 },
  chip:        { flex: 1, alignItems: 'center' },
  chipVal:     { fontSize: 20, fontWeight: '800' },
  chipLbl:     { fontSize: 11, color: '#6b7280', marginTop: 1 },
  cardFooter:  { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', borderTopWidth: 1, borderTopColor: '#f3f4f6', paddingTop: 8 },
  sessionStatus: { fontSize: 12, color: '#6b7280' },
  tapHint:     { fontSize: 12, color: '#2563eb', fontWeight: '600' },
  empty:       { color: '#9ca3af', textAlign: 'center', marginTop: 48, fontSize: 15 },
  toast:       { position: 'absolute', bottom: 16, left: 16, right: 16, borderRadius: 10, padding: 12 },
  toastTxt:    { color: '#fff', textAlign: 'center', fontSize: 13 },
});
