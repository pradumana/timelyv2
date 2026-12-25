import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { SyncStats } from '../api/types';
import Badge from '../components/Badge';
import Spinner from '../components/Spinner';
import styles from './SyncPage.module.css';

export default function SyncPage() {
  const { data: stats, isLoading: statsLoading } = useQuery<SyncStats>({
    queryKey: ['sync-stats'],
    queryFn: api.sync.stats,
    refetchInterval: 15_000,
  });
  const { data: quarantined = [], isLoading: qLoading } = useQuery<unknown[]>({
    queryKey: ['sync-quarantined'],
    queryFn: api.sync.quarantined,
  });

  return (
    <div className={styles.root}>
      <h1 className={styles.heading}>Sync Status</h1>
      <p className={styles.sub}>Live outbox health across all trainers</p>

      {statsLoading
        ? <Spinner size={28} />
        : stats && (
          <div className={styles.statGrid}>
            {[
              { label: 'Total events',  value: stats.total,       color: 'var(--primary)' },
              { label: 'Synced',        value: stats.synced,      color: 'var(--success)' },
              { label: 'Pending',       value: stats.pending,     color: 'var(--warning)' },
              { label: 'Failed',        value: stats.failed,      color: 'var(--danger)'  },
              { label: 'Quarantined',   value: stats.quarantined, color: '#7c3aed'        },
            ].map(({ label, value, color }) => (
              <div key={label} className={styles.statCard}>
                <div className={styles.statVal} style={{ color }}>{value.toLocaleString()}</div>
                <div className={styles.statLbl}>{label}</div>
              </div>
            ))}
          </div>
        )}

      <h2 className={styles.sectionTitle}>Quarantined events</h2>
      <p className={styles.sectionSub}>These events were permanently rejected by the server and require manual review.</p>

      {qLoading
        ? <Spinner />
        : quarantined.length === 0
          ? <div className={styles.empty}>✅ No quarantined events — everything is healthy.</div>
          : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr><th>Event ID</th><th>Member</th><th>Kind</th><th>Outcome</th><th>At</th></tr>
                </thead>
                <tbody>
                  {(quarantined as Record<string,string>[]).map((r, i) => (
                    <tr key={i}>
                      <td className={styles.mono}>{(r.id ?? r.eventId ?? '').slice(0, 8)}…</td>
                      <td>{r.memberId ? (r.memberId as string).slice(0, 8) + '…' : '—'}</td>
                      <td><Badge label={r.kind ?? 'unknown'} /></td>
                      <td><Badge label="rejected" /></td>
                      <td className={styles.mono}>{r.serverTimestamp ? new Date(r.serverTimestamp).toLocaleString('en-IN') : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
    </div>
  );
}
