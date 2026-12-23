import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, View } from 'react-native';
import type { DayRow, MemberDto, MemberStatus } from '../../src/api/types';
import { loadDays } from '../../src/features/attendance/punch';
import { loadCached } from '../../src/sync/reference';
import { useSession } from '../../src/auth/useSession';
import { formatIst, formatIstDay, istDayKey } from '../../src/lib/time';

function istDaysAgo(n: number): string {
  return istDayKey(new Date(Date.now() - n * 86_400_000).toISOString());
}

function attendanceColor(status: string): string {
  switch (status) {
    case 'present': return '#059669';
    case 'partial': return '#d97706';
    default:        return '#9ca3af';
  }
}

function memberStatusLabel(s: MemberStatus): string | null {
  switch (s) {
    case 'dropout':     return 'Dropout';
    case 'transferred': return 'Transferred';
    case 'completed':   return 'Completed';
    default:            return null;
  }
}

function memberStatusColor(s: MemberStatus): string {
  switch (s) {
    case 'dropout':     return '#dc2626';
    case 'transferred': return '#d97706';
    case 'completed':   return '#059669';
    default:            return '#6b7280';
  }
}

export default function CalendarScreen() {
  const { state } = useSession();
  const [rows, setRows] = useState<DayRow[]>([]);
  const [memberMap, setMemberMap] = useState<Record<string, MemberDto>>({});
  const [batchId, setBatchId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cached = await loadCached().catch(() => null);
      if (cached) {
        const map: Record<string, MemberDto> = {};
        for (const m of cached.members) map[m.id] = m;
        setMemberMap(map);
      }
      // Use the first batch the trainer is assigned to, not just batches[0].
      const assignedIds = state.user?.assignedBatchIds;
      const bid = batchId ?? (
        assignedIds == null
          ? (cached?.batches[0]?.id ?? null)
          : (cached?.batches.find((b) => assignedIds.includes(b.id))?.id ?? null)
      );
      setBatchId(bid ?? null);
      if (!bid) { setRows([]); return; }
      setRows(await loadDays(bid, istDaysAgo(30), istDaysAgo(0)));
    } catch {
      setError('Could not load attendance history.');
    } finally {
      setLoading(false);
    }
  }, [batchId, state.user]);

  useEffect(() => { void load(); }, [load]);

  if (loading) return <View style={styles.center}><ActivityIndicator size="large" /></View>;

  return (
    <View style={styles.root}>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <FlatList
        data={rows}
        keyExtractor={(r) => `${r.memberId}-${r.day}`}
        onRefresh={load}
        refreshing={false}
        renderItem={({ item }) => {
          const member = memberMap[item.memberId];
          const memberLabel = memberStatusLabel(item.memberStatus ?? member?.status ?? null);
          return (
            <View style={[styles.row, !!memberLabel && styles.rowInactive]}>
              {/* date column */}
              <Text style={styles.day}>{formatIstDay(item.day)}</Text>

              {/* member name + lifecycle badge */}
              <View style={{ flex: 1 }}>
                <View style={styles.nameRow}>
                  <Text style={[styles.member, !!memberLabel && styles.memberInactive]}>
                    {member
                      ? `${member.firstName} ${member.lastName ?? ''}`.trim()
                      : item.memberId.slice(0, 8)}
                  </Text>
                  {memberLabel && (
                    <View style={[styles.badge, { backgroundColor: memberStatusColor(item.memberStatus ?? member?.status ?? null) }]}>
                      <Text style={styles.badgeText}>{memberLabel}</Text>
                    </View>
                  )}
                </View>
                <Text style={styles.times}>
                  {formatIst(item.firstIn ?? null)} → {formatIst(item.lastOut ?? null)}
                </Text>
              </View>

              {/* attendance status chip */}
              <Text style={[styles.status, { color: attendanceColor(item.attendanceStatus) }]}>
                {item.attendanceStatus}
              </Text>
            </View>
          );
        }}
        ListEmptyComponent={<Text style={styles.empty}>No attendance records yet.</Text>}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root:   { flex: 1, backgroundColor: '#fff', padding: 12 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  error:  { color: '#b91c1c', marginBottom: 8 },

  row: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#eee', gap: 10,
  },
  rowInactive: { opacity: 0.65 },

  day: { width: 84, color: '#555', fontSize: 12 },

  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  member: { fontWeight: '600' },
  memberInactive: { color: '#6b7280' },

  badge: { borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2 },
  badgeText: { color: '#fff', fontSize: 10, fontWeight: '700' },

  times:  { fontSize: 12, color: '#777' },
  status: { textTransform: 'capitalize', fontWeight: '600', fontSize: 13 },
  empty:  { color: '#999', textAlign: 'center', marginTop: 24 },
});
