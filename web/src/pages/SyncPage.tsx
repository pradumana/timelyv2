import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, AlertTriangle, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type { SyncStats } from '../api/types';
import Badge from '../components/Badge';
import Spinner from '../components/Spinner';
import styles from './SyncPage.module.css';

export default function SyncPage() {
  const {
    data: stats,
    isLoading: statsLoading,
    isError: statsError,
    error: statsErr,
    refetch: refetchStats,
    dataUpdatedAt,
  } = useQuery<SyncStats>({
    queryKey: ['sync-stats'],
    queryFn: api.sync.stats,
    refetchInterval: 15_000,
  });

  const {
    data: quarantined = [],
    isLoading: qLoading,
    isError: qError,
    error: qErr,
    refetch: refetchQ,
  } = useQuery<Record<string, unknown>[]>({
    queryKey: ['sync-quarantined'],
    queryFn: api.sync.quarantined,
    refetchInterval: 30_000,
  });

  const lastUpdated = dataUpdatedAt
    ? new Intl.DateTimeFormat('en-IN', {
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true,
      }).format(dataUpdatedAt)
    : null;

  return (
    <div className={styles.root}>
      <div className={styles.headerRow}>
        <div>
          <h1 className={styles.heading}>Sync Status</h1>
          <p className={styles.sub}>
            Live outbox health across all trainers
            {lastUpdated && <span className={styles.refreshNote}> · updated {lastUpdated}</span>}
          </p>
        </div>
      </div>

      {/* Stats section */}
      {statsLoading && <Spinner size={28} />}

      {statsError && (
        <div className={styles.alertBox}>
          <AlertTriangle size={16} />
          <span>Could not load sync stats — {String((statsErr as Error)?.message ?? statsErr)}</span>
          <button
            onClick={() => void refetchStats()}
            style={{ marginLeft: 'auto', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: 'var(--danger)', fontWeight: 600 }}
          >
            <RefreshCw size={14} /> Retry
          </button>
        </div>
      )}

      {!statsLoading && !statsError && stats && (
        <div className={styles.statGrid}>
          {[
            { label: 'Total events',  value: stats.total        ?? 0, color: 'var(--primary)' },
            { label: 'Synced',        value: stats.synced       ?? 0, color: 'var(--success)' },
            { label: 'Pending',       value: stats.pending      ?? 0, color: 'var(--warning)' },
            { label: 'Failed',        value: stats.failed       ?? 0, color: 'var(--danger)'  },
            { label: 'Quarantined',   value: stats.quarantined  ?? 0, color: '#7c3aed'        },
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

      {qLoading && <Spinner />}

      {qError && (
        <div className={styles.alertBox}>
          <AlertTriangle size={16} />
          <span>Could not load quarantined events — {String((qErr as Error)?.message ?? qErr)}</span>
          <button
            onClick={() => void refetchQ()}
            style={{ marginLeft: 'auto', cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 4, background: 'none', border: 'none', color: 'var(--danger)', fontWeight: 600 }}
          >
            <RefreshCw size={14} /> Retry
          </button>
        </div>
      )}

      {!qLoading && !qError && (
        quarantined.length === 0
          ? (
            <div className={styles.empty}>
              <CheckCircle2 size={32} color="var(--success)" />
              <span>No quarantined events — everything is healthy.</span>
            </div>
          )
          : (
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th>Event ID</th>
                    <th>Member</th>
                    <th>Kind</th>
                    <th>Outcome</th>
                    <th>Reason</th>
                    <th>At (IST)</th>
                  </tr>
                </thead>
                <tbody>
                  {quarantined.map((r, i) => {
                    // id is bigserial (number), eventId is the UUID string.
                    // Always coerce to string before calling .slice.
                    const str = (v: unknown) => (v == null ? '' : String(v));
                    const eventUuid = str(r.eventId);
                    const memberUuid = str(r.memberId);
                    const rowKey = eventUuid || str(r.id) || String(i);
                    return (
                      <tr key={rowKey}>
                        <td className={styles.mono}>
                          {eventUuid ? `${eventUuid.slice(0, 8)}…` : '—'}
                        </td>
                        <td className={styles.mono}>
                          {memberUuid ? `${memberUuid.slice(0, 8)}…` : '—'}
                        </td>
                        <td><Badge label={str(r.kind) || 'unknown'} /></td>
                        <td><Badge label="rejected" /></td>
                        <td style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>
                          {str(r.reason) || str(r.rejectReason) || '—'}
                        </td>
                        <td className={styles.mono}>
                          {r.serverTimestamp
                            ? new Date(str(r.serverTimestamp)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
                            : r.at
                              ? new Date(str(r.at)).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
                              : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
      )}

      {!statsLoading && !statsError && stats && (stats.failed ?? 0) > 0 && (
        <div className={styles.alertBox}>
          <AlertTriangle size={16} />
          <span>
            {stats.failed} event{stats.failed !== 1 ? 's' : ''} failed in the last 24 hours.
            These may retry automatically; check back in a few minutes.
          </span>
        </div>
      )}
    </div>
  );
}
