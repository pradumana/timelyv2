import styles from './Badge.module.css';

type Variant = 'primary' | 'success' | 'danger' | 'warning' | 'neutral';

const variantMap: Record<string, Variant> = {
  trainer: 'primary', admin: 'warning', member: 'neutral',
  active: 'success', dropout: 'danger', transferred: 'warning', completed: 'neutral',
  present: 'success', partial: 'warning', absent: 'danger', corrected: 'primary',
  accepted: 'success', duplicate: 'neutral', rejected: 'danger',
};

export default function Badge({ label, variant }: { label: string; variant?: Variant }) {
  const v = variant ?? variantMap[label.toLowerCase()] ?? 'neutral';
  return <span className={`${styles.badge} ${styles[v]}`}>{label}</span>;
}
