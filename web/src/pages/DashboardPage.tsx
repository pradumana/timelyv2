import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import type { SyncStats } from '../api/types';
import Spinner from '../components/Spinner';
import styles from './DashboardPage.module.css';

function StatCard({ label, value, color, icon }: { label: string; value: number; color: string; icon: string }) {
  return (
    <div className={styles.statCard}>
      <div className={styles.statIcon} style={{ background: color + '22', color }}>{icon}</div>
      <div>
        <div className={styles.statValue}>{value.toLocaleString()}</div>
        <div className={styles.statLabel}>{label}</div>
      </div>
    </div>
  );
}

function MiniBar({ value, max, color }: { value: number; max: number; color: string }) {
  const pct = max > 0 ? Math.round((value / max) * 100) : 0;
  return (
    <div className={styles.barTrack}>
      <div className={styles.barFill} style={{ width: `${pct}%`, background: color }} />
    </div>
  );
}

export default function DashboardPage() {
  const { data: stats, isLoading, error } = useQuery<SyncStats>({
    queryKey: ['sync-stats'],
    queryFn: api.sync.stats,
    refetchInterval: 30_000,
  });

  if (isLoading) return <div className={styles.center}><Spinner size={32} /></div>;
  if (error || !stats) return <div className={styles.center} style={{ color: 'var(--danger)' }}>Could not load stats</div>;

  const total = stats.total || 1;

  return (
    <div className={styles.root}>
      <h1 className={styles.heading}>Dashboard</h1>
      <p className={styles.sub}>Live sync and attendance overview</p>

      <div className={styles.statGrid}>
        <StatCard label="Total events" value={stats.total}      color="var(--primary)" icon="📦" />
        <StatCard label="Synced"       value={stats.synced}     color="var(--success)" icon="✅" />
        <StatCard label="Pending"      value={stats.pending}    color="var(--warning)" icon="⏳" />
        <StatCard label="Failed"       value={stats.failed}     color="var(--danger)"  icon="⚠️" />
      </div>

      {/* Mini distribution bar */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Event distribution</h2>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Synced</span>
          <MiniBar value={stats.synced}  max={total} color="var(--success)" />
          <span className={styles.distPct}>{Math.round(stats.synced / total * 100)}%</span>
        </div>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Pending</span>
          <MiniBar value={stats.pending} max={total} color="var(--warning)" />
          <span className={styles.distPct}>{Math.round(stats.pending / total * 100)}%</span>
        </div>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Failed</span>
          <MiniBar value={stats.failed}  max={total} color="var(--danger)"  />
          <span className={styles.distPct}>{Math.round(stats.failed / total * 100)}%</span>
        </div>
        {stats.quarantined > 0 && (
          <div className={styles.distRow}>
            <span className={styles.distLabel}>Quarantined</span>
            <MiniBar value={stats.quarantined} max={total} color="#7c3aed" />
            <span className={styles.distPct}>{Math.round(stats.quarantined / total * 100)}%</span>
          </div>
        )}
      </div>

      {stats.quarantined > 0 && (
        <div className={styles.alertBox}>
          <span>⚠️</span>
          <span>{stats.quarantined} event{stats.quarantined !== 1 ? 's' : ''} quarantined — these were rejected by the server. Go to <strong>Sync</strong> to review.</span>
        </div>
      )}
    </div>
  );
}
