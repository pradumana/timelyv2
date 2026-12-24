import { useCallback, useEffect, useMemo, useState } from 'react';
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

// ─── Per-batch summary card data ──────────────────────────────────────────────
interface BatchCard {
  batch: BatchDto;
  totalActive: number;
  presentCount: number;
  leftCount: number;
  sessionStart: string | null;
  graceOpen: boolean;         // true while within 15-min grace window
  graceSecsLeft: number | null;
}

// ─── Component ────────────────────────────────────────────────────────────────
export default function DashboardScreen() {
  const router = useRouter();
  const { state } = useSession();

  const [cards, setCards] = useState<BatchCard[]>([]);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const [online, setOnline] = useState(true);
  const [notice, setNotice] = useState<string | null>(null);
  // tick every second to update live grace countdowns
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const unsub = NetInfo.addEventListener((s) => {
      setOnline(s.isConnected === true && s.isInternetReachable !== false);
    });
    return unsub;
  }, []);

  const assignedBatchIds: Set<string> | null = useMemo(() => {
    const ids = state.user?.assignedBatchIds;
    return ids == null ? null : new Set(ids);
  }, [state.user]);

  function flash(msg: string) {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4_000);
  }

  const buildCards = useCallback(async () => {
    const cached = await loadCached();
    const today = istDayKey(utcNowIso());

    const visibleBatches = assignedBatchIds === null
      ? cached.batches
      : cached.batches.filter((b) => assignedBatchIds.has(b.id));

    const result: BatchCard[] = [];
    for (const batch of visibleBatches) {
      const activeMembers = cached.members.filter(
        (m) => m.batchId === batch.id && (!m.status || m.status === 'active'),
      );
      const memberIds = activeMembers.map((m) => m.id);
      const [states, sessionStart] = await Promise.all([
        memberIds.length ? todayPunchStates(memberIds, today) : Promise.resolve(new Map()),
        getSessionStart(batch.id, today),
      ]);

      let presentCount = 0;
      let leftCount = 0;
      for (const s of states.values()) {
        if (s.punchedIn)  presentCount++;
        if (s.punchedOut) leftCount++;
      }

      const graceMs = GRACE_MINUTES * 60_000;
      const elapsed = sessionStart ? Date.now() - new Date(sessionStart).getTime() : null;
      const graceOpen = elapsed !== null && elapsed < graceMs;
      const graceSecsLeft = graceOpen ? Math.ceil((graceMs - elapsed!) / 1_000) : null;

      result.push({
        batch,
        totalActive: activeMembers.length,
        presentCount,
        leftCount,
        sessionStart,
        graceOpen,
        graceSecsLeft,
      });
    }
    setCards(result);
    setPending(await pendingCount());
  }, [assignedBatchIds]);

  const reload = useCallback(async () => {
    setBusy(true);
    try {
      await buildCards();
      try {
        await refreshReference();
        await buildCards();
      } catch {
        flash('Showing cached data — could not reach server.');
      }
    } finally {
      setBusy(false);
    }
  }, [buildCards]);

  useEffect(() => { void reload(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Recompute grace countdown from live `now` tick without hitting SQLite
  const liveCards = useMemo(() => cards.map((c) => {
    if (!c.sessionStart) return c;
    const graceMs = GRACE_MINUTES * 60_000;
    const elapsed = now - new Date(c.sessionStart).getTime();
    const graceOpen = elapsed < graceMs;
    const graceSecsLeft = graceOpen ? Math.ceil((graceMs - elapsed) / 1_000) : null;
    return { ...c, graceOpen, graceSecsLeft };
  }), [cards, now]);

  // ── Render helpers ─────────────────────────────────────────────────────────
  function graceLabel(card: BatchCard): { text: string; color: string } | null {
    if (card.graceSecsLeft !== null) {
      const m = Math.floor(card.graceSecsLeft / 60);
      const s = card.graceSecsLeft % 60;
      return { text: `Grace ${m}m ${s}s`, color: '#059669' };
    }
    if (card.sessionStart && !card.graceOpen) {
      return { text: 'Grace closed', color: '#6b7280' };
    }
    return null;
  }

  function sessionStatus(card: BatchCard): string {
    if (!card.sessionStart) return 'Not started';
    return `Started ${formatIst(card.sessionStart)}`;
  }

  function attendancePct(card: BatchCard): number {
    if (card.totalActive === 0) return 0;
    return Math.round((card.presentCount / card.totalActive) * 100);
  }

  function pctColor(pct: number): string {
    if (pct >= 75) return '#059669';
    if (pct >= 50) return '#d97706';
    return '#dc2626';
  }

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <ScrollView
      style={styles.root}
      refreshControl={<RefreshControl refreshing={busy} onRefresh={reload} />}
    >
      {/* Top status bar */}
      <View style={styles.statusRow}>
        {!online && (
          <View style={styles.offlineDot} />
        )}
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

      {/* Today label */}
      <Text style={styles.sectionLabel}>
        Today's Sessions · {new Intl.DateTimeFormat('en-IN', {
          timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long',
        }).format(new Date())}
      </Text>

      {/* Batch cards */}
      {busy && liveCards.length === 0
        ? <ActivityIndicator style={{ marginTop: 32 }} />
        : liveCards.length === 0
          ? <Text style={styles.empty}>No batches assigned.</Text>
          : liveCards.map((card) => {
              const pct = attendancePct(card);
              const grace = graceLabel(card);
              return (
                <TouchableOpacity
                  key={card.batch.id}
                  style={styles.card}
                  onPress={() => router.push(`/session/${card.batch.id}` as never)}
                  activeOpacity={0.75}
                >
                  {/* Card header */}
                  <View style={styles.cardHeader}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardTitle}>{card.batch.name}</Text>
                      <Text style={styles.cardCode}>{card.batch.code}</Text>
                    </View>
                    {grace && (
                      <View style={[styles.gracePill, { backgroundColor: grace.color }]}>
                        <Text style={styles.gracePillText}>{grace.text}</Text>
                      </View>
                    )}
                  </View>

                  {/* Attendance progress bar */}
                  <View style={styles.progressTrack}>
                    <View style={[
                      styles.progressFill,
                      { width: `${pct}%` as any, backgroundColor: pctColor(pct) },
                    ]} />
                  </View>

                  {/* Stats row */}
                  <View style={styles.statsRow}>
                    <StatChip
                      label="Present"
                      value={card.presentCount}
                      total={card.totalActive}
                      color="#2563eb"
                    />
                    <StatChip
                      label="Absent"
                      value={card.totalActive - card.presentCount}
                      total={card.totalActive}
                      color="#dc2626"
                    />
                    <StatChip
                      label="Left"
                      value={card.leftCount}
                      total={card.presentCount}
                      color="#6b7280"
                    />
                  </View>

                  {/* Session start time + tap hint */}
                  <View style={styles.cardFooter}>
                    <Text style={styles.sessionStatus}>{sessionStatus(card)}</Text>
                    <Text style={styles.tapHint}>Tap to mark attendance →</Text>
                  </View>
                </TouchableOpacity>
              );
            })}

      {notice && (
        <View style={styles.toastBox}>
          <Text style={styles.toastText}>{notice}</Text>
        </View>
      )}

      <View style={{ height: 24 }} />
    </ScrollView>
  );
}

function StatChip({ label, value, total, color }: {
  label: string; value: number; total: number; color: string;
}) {
  return (
    <View style={styles.chip}>
      <Text style={[styles.chipValue, { color }]}>{value}</Text>
      <Text style={styles.chipLabel}>{label}</Text>
      {total > 0 && (
        <Text style={styles.chipPct}>{Math.round((value / total) * 100)}%</Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#f3f4f6' },
  statusRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4,
  },
  offlineDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#dc2626' },
  pendingWarn: { flex: 1, color: '#b45309', fontWeight: '600', fontSize: 13 },
  pendingOk:   { flex: 1, color: '#059669', fontWeight: '600', fontSize: 13 },
  link: { color: '#2563eb', fontWeight: '600', fontSize: 13 },
  offlineBanner: {
    backgroundColor: '#1f2937', marginHorizontal: 16, borderRadius: 8,
    padding: 8, marginBottom: 4,
  },
  offlineText: { color: '#fff', fontSize: 12, textAlign: 'center' },
  warnBanner: {
    backgroundColor: '#fef3c7', marginHorizontal: 16, borderRadius: 8,
    padding: 10, marginBottom: 4,
  },
  warnText: { color: '#92400e', fontSize: 13, textAlign: 'center' },
  sectionLabel: {
    fontSize: 12, fontWeight: '700', color: '#6b7280', textTransform: 'uppercase',
    letterSpacing: 0.5, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8,
  },
  card: {
    backgroundColor: '#fff', marginHorizontal: 16, marginBottom: 12,
    borderRadius: 14, padding: 16,
    shadowColor: '#000', shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.08, shadowRadius: 4, elevation: 2,
  },
  cardHeader: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 10 },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#111', flexWrap: 'wrap' },
  cardCode:  { fontSize: 12, color: '#6b7280', marginTop: 2 },
  gracePill: {
    borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4, marginLeft: 8,
  },
  gracePillText: { color: '#fff', fontWeight: '700', fontSize: 11 },
  progressTrack: {
    height: 6, backgroundColor: '#e5e7eb', borderRadius: 3, marginBottom: 12, overflow: 'hidden',
  },
  progressFill: { height: 6, borderRadius: 3 },
  statsRow: { flexDirection: 'row', gap: 0, marginBottom: 10 },
  chip: { flex: 1, alignItems: 'center' },
  chipValue: { fontSize: 22, fontWeight: '800' },
  chipLabel: { fontSize: 11, color: '#6b7280', marginTop: 1 },
  chipPct:   { fontSize: 10, color: '#9ca3af' },
  cardFooter: {
    flexDirection: 'row', justifyContent: 'space-between',
    alignItems: 'center', borderTopWidth: 1, borderTopColor: '#f3f4f6', paddingTop: 8,
  },
  sessionStatus: { fontSize: 12, color: '#6b7280' },
  tapHint: { fontSize: 12, color: '#2563eb', fontWeight: '600' },
  empty: { color: '#9ca3af', textAlign: 'center', marginTop: 48, fontSize: 15 },
  toastBox: {
    position: 'absolute', bottom: 16, left: 16, right: 16,
    backgroundColor: '#1f2937', borderRadius: 10, padding: 12,
  },
  toastText: { color: '#fff', textAlign: 'center', fontSize: 13 },
});
