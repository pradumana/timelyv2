import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator, FlatList, RefreshControl, SectionList,
  StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import type { BatchDto, MemberDto } from '../../src/api/types';
import { captureBulkPunch, capturePunch } from '../../src/features/attendance/punch';
import { loadCached, refreshReference } from '../../src/sync/reference';
import { pendingCount } from '../../src/db/outbox';
import { drainOutbox } from '../../src/sync/engine';
import { useSession } from '../../src/auth/useSession';
import { formatIst, utcNowIso } from '../../src/lib/time';

type Cache = { batches: BatchDto[]; members: MemberDto[] };

/** Members that can receive a new punch today. */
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
    case 'dropout':     return '#dc2626'; // red
    case 'transferred': return '#d97706'; // amber
    case 'completed':   return '#059669'; // green
    default:            return '#6b7280';
  }
}

export default function HomeScreen() {
  const { state } = useSession();
  const [cache, setCache] = useState<Cache>({ batches: [], members: [] });
  const [batchId, setBatchId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  // Batches the trainer token permits. null = admin (no restriction).
  const assignedBatchIds: Set<string> | null = useMemo(() => {
    const ids = state.user?.assignedBatchIds;
    return ids === null || ids === undefined ? null : new Set(ids);
  }, [state.user]);

  // Filter the cached batch list to only what this trainer is allowed to see.
  const visibleBatches = useMemo(() =>
    assignedBatchIds === null
      ? cache.batches
      : cache.batches.filter((b) => assignedBatchIds.has(b.id)),
  [cache.batches, assignedBatchIds]);

  const reload = useCallback(async () => {
    setBusy(true);
    try {
      const cached = await loadCached();
      setCache({ batches: cached.batches, members: cached.members });
      setPending(await pendingCount());

      // Pick a default batch from the assigned set only.
      const firstAssigned = assignedBatchIds === null
        ? (cached.batches[0]?.id ?? null)
        : (cached.batches.find((b) => assignedBatchIds.has(b.id))?.id ?? null);
      setBatchId((prev) => prev ?? firstAssigned);

      // Batch-scoped delta — only fetches members for the first assigned batch.
      // When the trainer switches batch via the pill, that batch's delta is
      // triggered by the pill press handler below (not here).
      await refreshReference(batchId ?? firstAssigned ?? undefined);
      const fresh = await loadCached();
      setCache({ batches: fresh.batches, members: fresh.members });
      setBatchId((prev) => {
        if (prev) return prev;
        return assignedBatchIds === null
          ? (fresh.batches[0]?.id ?? null)
          : (fresh.batches.find((b) => assignedBatchIds.has(b.id))?.id ?? null);
      });
    } catch {
      setNotice('Refresh failed — showing cached data.');
    } finally {
      setBusy(false);
    }
  }, [batchId, assignedBatchIds]);

  // When the trainer taps a batch pill, also fetch that batch's members.
  const selectBatch = useCallback(async (id: string) => {
    setBatchId(id);
    try {
      await refreshReference(id);
      const fresh = await loadCached();
      setCache({ batches: fresh.batches, members: fresh.members });
    } catch {
      setNotice('Could not refresh members for this batch.');
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  // Split members into active and non-active (dropout / transferred / completed).
  // Both groups are shown; only active members receive "In / Out" buttons.
  const { activeMembers, inactiveMembers } = useMemo(() => {
    const all = cache.members.filter((m) => m.batchId === batchId);
    return {
      activeMembers:   all.filter(isActive),
      inactiveMembers: all.filter((m) => !isActive(m)),
    };
  }, [cache.members, batchId]);

  async function markAll(kind: 'punch_in' | 'punch_out') {
    const batch = cache.batches.find((b) => b.id === batchId);
    // Only mark ACTIVE members — dropouts / transferred are intentionally excluded.
    if (!batch || activeMembers.length === 0) return;
    const ids = await captureBulkPunch(activeMembers, batch, kind);
    setPending(await pendingCount());
    setNotice(`Queued ${ids.length} ${kind === 'punch_in' ? 'punch-ins' : 'punch-outs'} (${inactiveMembers.length} inactive skipped).`);
  }

  async function selfPunch(kind: 'punch_in' | 'punch_out') {
    const outcome = await capturePunch({ kind });
    setPending(outcome.pendingAfter);
    setNotice(`${kind === 'punch_in' ? 'Punch-in' : 'Punch-out'} recorded — GPS/upload continue in background.`);
  }

  function punchRow(item: MemberDto) {
    const batch = cache.batches.find((b) => b.id === item.batchId);
    const active = isActive(item);
    return (
      <View style={[styles.row, !active && styles.rowInactive]}>
        <View style={{ flex: 1 }}>
          <View style={styles.nameRow}>
            <Text style={[styles.name, !active && styles.nameInactive]}>
              {item.firstName} {item.lastName ?? ''}
            </Text>
            {!active && (
              <View style={[styles.statusBadge, { backgroundColor: statusColor(item.status) }]}>
                <Text style={styles.statusBadgeText}>{statusLabel(item.status)}</Text>
              </View>
            )}
          </View>
          <Text style={styles.code}>{item.code}</Text>
        </View>
        {active ? (
          <>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => void capturePunch({ kind: 'punch_in', member: item, batch }).then((o) => setPending(o.pendingAfter))}
            >
              <Text style={styles.smallBtnText}>In</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => void capturePunch({ kind: 'punch_out', member: item, batch }).then((o) => setPending(o.pendingAfter))}
            >
              <Text style={styles.smallBtnText}>Out</Text>
            </TouchableOpacity>
          </>
        ) : (
          // Dropout / transferred row: no punch buttons, shows last-known status
          <Text style={[styles.inactiveNote, { color: statusColor(item.status) }]}>
            {statusLabel(item.status)}
          </Text>
        )}
      </View>
    );
  }

  // Combine into one list with a visual divider before the inactive section.
  const sections = useMemo(() => {
    const s: Array<{ title: string; data: MemberDto[] }> = [];
    if (activeMembers.length > 0)
      s.push({ title: `Active (${activeMembers.length})`, data: activeMembers });
    if (inactiveMembers.length > 0)
      s.push({ title: `Inactive (${inactiveMembers.length})`, data: inactiveMembers });
    return s;
  }, [activeMembers, inactiveMembers]);

  return (
    <View style={styles.root}>
      {/* No-assignment warning — trainer logged in but has no batches yet */}
      {assignedBatchIds !== null && assignedBatchIds.size === 0 && (
        <View style={styles.warnBanner}>
          <Text style={styles.warnText}>
            You have no batch assigned. Contact your admin to get assigned to a batch.
          </Text>
        </View>
      )}

      {/* sync status bar */}
      <View style={styles.statusRow}>
        <Text style={styles.pending}>
          {pending > 0 ? `${pending} pending sync` : 'All attendance synced'}
        </Text>
        <TouchableOpacity onPress={() => void drainOutbox().then((r) => setNotice(`Uploaded ${r.uploaded}, failed ${r.failed}`))}>
          <Text style={styles.link}>Sync now</Text>
        </TouchableOpacity>
      </View>

      {/* batch selector pills — only assigned batches shown */}
      <View style={styles.pillRow}>
        {visibleBatches.map((b) => (
          <TouchableOpacity
            key={b.id}
            style={[styles.pill, batchId === b.id && styles.pillActive]}
            onPress={() => void selectBatch(b.id)}
          >
            <Text style={[styles.pillText, batchId === b.id && styles.pillTextActive]}>{b.code}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* batch size info */}
      <Text style={styles.batchInfo}>
        {activeMembers.length} active · {inactiveMembers.length} inactive · {activeMembers.length + inactiveMembers.length} total
      </Text>

      {/* bulk action row — only affects active members */}
      <View style={styles.actionRow}>
        <TouchableOpacity style={styles.primary} onPress={() => void markAll('punch_in')} disabled={busy || !batchId}>
          <Text style={styles.primaryText}>Mark all in</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.secondary} onPress={() => void markAll('punch_out')} disabled={busy || !batchId}>
          <Text style={styles.secondaryText}>Mark all out</Text>
        </TouchableOpacity>
      </View>

      {/* member list with active / inactive sections */}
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
          busy ? (
            <ActivityIndicator style={{ marginTop: 24 }} />
          ) : batchId ? (
            <Text style={styles.empty}>No members cached.</Text>
          ) : (
            <Text style={styles.empty}>Select a batch above.</Text>
          )
        }
      />

      <TouchableOpacity style={styles.selfBtn} onPress={() => void selfPunch('punch_in')}>
        <Text style={styles.primaryText}>Punch myself in</Text>
      </TouchableOpacity>
      {notice ? <Text style={styles.notice}>{notice}</Text> : null}
      {state.user ? <Text style={styles.footer}>Signed in as {state.user.employeeCode}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#fff', padding: 12 },

  statusRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  pending: { color: '#b45309', fontWeight: '600' },
  link: { color: '#2563eb', fontWeight: '600' },

  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 6 },
  pill: { borderWidth: 1, borderColor: '#2563eb', borderRadius: 999, paddingHorizontal: 12, paddingVertical: 6 },
  pillActive: { backgroundColor: '#2563eb' },
  pillText: { color: '#2563eb' },
  pillTextActive: { color: '#fff' },

  batchInfo: { fontSize: 12, color: '#6b7280', marginBottom: 8 },

  actionRow: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  primary: { flex: 1, backgroundColor: '#2563eb', borderRadius: 10, padding: 14, alignItems: 'center' },
  primaryText: { color: '#fff', fontWeight: '700' },
  secondary: { flex: 1, borderWidth: 1, borderColor: '#2563eb', borderRadius: 10, padding: 14, alignItems: 'center' },
  secondaryText: { color: '#2563eb', fontWeight: '700' },

  sectionHeader: { backgroundColor: '#f3f4f6', paddingHorizontal: 4, paddingVertical: 4, marginTop: 4 },
  sectionTitle: { fontSize: 12, fontWeight: '600', color: '#374151' },

  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#eee', gap: 8 },
  rowInactive: { opacity: 0.65 },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  name: { fontWeight: '600' },
  nameInactive: { color: '#6b7280' },
  statusBadge: { borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2 },
  statusBadgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },
  code: { color: '#777', fontSize: 12 },
  inactiveNote: { fontSize: 12, fontWeight: '600' },

  smallBtn: { borderWidth: 1, borderColor: '#2563eb', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 4 },
  smallBtnText: { color: '#2563eb' },

  empty: { color: '#999', textAlign: 'center', marginTop: 24 },
  selfBtn: { backgroundColor: '#059669', borderRadius: 10, padding: 14, alignItems: 'center', marginTop: 8 },
  notice: { color: '#555', fontSize: 12, textAlign: 'center', marginTop: 6 },
  footer: { color: '#999', fontSize: 12, textAlign: 'center', marginTop: 6 },
  warnBanner: { backgroundColor: '#fef3c7', borderRadius: 8, padding: 10, marginBottom: 8 },
  warnText: { color: '#92400e', fontSize: 13, textAlign: 'center' },
});
