import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Package, CheckCircle2, Clock, AlertTriangle,
  Users, BookOpen, Building2, CheckSquare,
  type LucideIcon,
} from 'lucide-react';
import { api } from '../api/client';
import type { SyncStats } from '../api/types';
import Spinner from '../components/Spinner';
import styles from './DashboardPage.module.css';

function StatCard({ label, value, color, Icon }: { label: string; value: number; color: string; Icon: LucideIcon }) {
  return (
    <div className={styles.statCard}>
      <div className={styles.statIcon} style={{ background: color + '22', color }}>
        <Icon size={20} color={color} />
      </div>
      <div>
        <div className={styles.statValue}>{(value ?? 0).toLocaleString()}</div>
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

const QUICK_NAV: { to: string; label: string; Icon: LucideIcon; color: string }[] = [
  { to: '/trainers',   label: 'Manage Trainers', Icon: Users,       color: 'var(--primary)' },
  { to: '/batches',    label: 'View Batches',    Icon: BookOpen,    color: 'var(--success)' },
  { to: '/centers',    label: 'Centers',         Icon: Building2,   color: 'var(--warning)' },
  { to: '/attendance', label: 'Attendance',      Icon: CheckSquare, color: '#7c3aed'        },
];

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
        <StatCard label="Total events" value={stats.total      ?? 0} color="var(--primary)" Icon={Package}       />
        <StatCard label="Synced"       value={stats.synced     ?? 0} color="var(--success)" Icon={CheckCircle2}  />
        <StatCard label="Pending"      value={stats.pending    ?? 0} color="var(--warning)" Icon={Clock}         />
        <StatCard label="Failed"       value={stats.failed     ?? 0} color="var(--danger)"  Icon={AlertTriangle} />
      </div>

      {/* Distribution bar */}
      <div className={styles.card}>
        <h2 className={styles.cardTitle}>Event distribution</h2>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Synced</span>
          <MiniBar value={stats.synced  ?? 0} max={total} color="var(--success)" />
          <span className={styles.distPct}>{Math.round((stats.synced  ?? 0) / total * 100)}%</span>
        </div>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Pending</span>
          <MiniBar value={stats.pending ?? 0} max={total} color="var(--warning)" />
          <span className={styles.distPct}>{Math.round((stats.pending ?? 0) / total * 100)}%</span>
        </div>
        <div className={styles.distRow}>
          <span className={styles.distLabel}>Failed</span>
          <MiniBar value={stats.failed  ?? 0} max={total} color="var(--danger)"  />
          <span className={styles.distPct}>{Math.round((stats.failed  ?? 0) / total * 100)}%</span>
        </div>
        {(stats.quarantined ?? 0) > 0 && (
          <div className={styles.distRow}>
            <span className={styles.distLabel}>Quarantined</span>
            <MiniBar value={stats.quarantined ?? 0} max={total} color="#7c3aed" />
            <span className={styles.distPct}>{Math.round((stats.quarantined ?? 0) / total * 100)}%</span>
          </div>
        )}
      </div>

      {(stats.quarantined ?? 0) > 0 && (
        <div className={styles.alertBox}>
          <AlertTriangle size={16} />
          <span>{stats.quarantined} event{stats.quarantined !== 1 ? 's' : ''} quarantined — these were rejected by the server. Go to <strong>Sync</strong> to review.</span>
        </div>
      )}

      {/* Quick navigation */}
      <h2 className={styles.cardTitle} style={{ marginTop: '1.5rem' }}>Quick access</h2>
      <div className={styles.quickGrid}>
        {QUICK_NAV.map(({ to, label, Icon, color }) => (
          <Link key={to} to={to} className={styles.quickCard}>
            <div className={styles.quickIcon} style={{ background: color + '22', color }}>
              <Icon size={22} color={color} />
            </div>
            <span className={styles.quickLabel}>{label}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}
