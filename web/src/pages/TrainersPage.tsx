import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { TrainerSummary, BatchRow } from '../api/types';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './TrainersPage.module.css';

export default function TrainersPage() {
  const qc = useQueryClient();
  const [assignTarget, setAssignTarget] = useState<TrainerSummary | null>(null);
  const [selectedBatch, setSelectedBatch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [form, setForm] = useState({ employeeCode: '', fullName: '', password: '' });
  const [err, setErr] = useState('');

  const { data: trainers = [], isLoading } = useQuery<TrainerSummary[]>({
    queryKey: ['trainers'],
    queryFn: api.trainers.list,
  });
  const { data: batches = [] } = useQuery<BatchRow[]>({
    queryKey: ['batches'],
    queryFn: api.batches.list,
  });

  const assign = useMutation({
    mutationFn: () => api.trainers.assignBatch(assignTarget!.id, selectedBatch),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['trainers'] }); setAssignTarget(null); setSelectedBatch(''); },
  });

  const unassign = useMutation({
    mutationFn: ({ trainerId, batchId }: { trainerId: string; batchId: string }) =>
      api.trainers.removeBatch(trainerId, batchId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['trainers'] }),
  });

  const create = useMutation({
    mutationFn: () => api.users.create({ ...form, role: 'trainer' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['trainers'] }); setShowCreate(false); setForm({ employeeCode: '', fullName: '', password: '' }); setErr(''); },
    onError: (e: Error) => setErr(e.message),
  });

  if (isLoading) return <div className={styles.center}><Spinner size={32} /></div>;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.heading}>Trainers</h1>
          <p className={styles.sub}>{trainers.length} trainer{trainers.length !== 1 ? 's' : ''}</p>
        </div>
        <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => setShowCreate(true)}>+ Add Trainer</button>
      </div>

      <div className={styles.grid}>
        {trainers.map(t => (
          <div key={t.id} className={styles.card}>
            <div className={styles.cardTop}>
              <div className={styles.avatar}>{t.fullName[0]}</div>
              <div>
                <div className={styles.name}>{t.fullName}</div>
                <div className={styles.code}>{t.employeeCode}</div>
              </div>
            </div>
            <div className={styles.batchesLabel}>Assigned batches</div>
            <div className={styles.chips}>
              {t.assignedBatches.length === 0
                ? <span className={styles.none}>None</span>
                : t.assignedBatches.map(b => (
                  <span key={b.id} className={styles.chip}>
                    {b.name}
                    <button
                      className={styles.chipX}
                      title="Unassign"
                      onClick={() => unassign.mutate({ trainerId: t.id, batchId: b.id })}
                    >✕</button>
                  </span>
                ))}
            </div>
            <button className={styles.assignBtn} onClick={() => setAssignTarget(t)}>Assign batch</button>
          </div>
        ))}
      </div>

      {/* Assign modal */}
      {assignTarget && (
        <Modal title={`Assign batch to ${assignTarget.fullName}`} onClose={() => setAssignTarget(null)}>
          <div className={fStyles.field}>
            <label className={fStyles.label}>Batch</label>
            <select className={fStyles.select} value={selectedBatch} onChange={e => setSelectedBatch(e.target.value)}>
              <option value="">Select a batch…</option>
              {batches
                .filter(b => !assignTarget.assignedBatches.some(ab => ab.id === b.id))
                .map(b => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
            </select>
          </div>
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setAssignTarget(null)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={!selectedBatch || assign.isPending} onClick={() => assign.mutate()}>
              {assign.isPending ? 'Assigning…' : 'Assign'}
            </button>
          </div>
        </Modal>
      )}

      {/* Create trainer modal */}
      {showCreate && (
        <Modal title="Add trainer" onClose={() => setShowCreate(false)}>
          {(['employeeCode', 'fullName', 'password'] as const).map(field => (
            <div key={field} className={fStyles.field}>
              <label className={fStyles.label}>{field === 'employeeCode' ? 'Employee code' : field === 'fullName' ? 'Full name' : 'Password'}</label>
              <input
                className={fStyles.input}
                type={field === 'password' ? 'password' : 'text'}
                value={form[field]}
                onChange={e => setForm(f => ({ ...f, [field]: e.target.value }))}
              />
            </div>
          ))}
          {err && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{err}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setShowCreate(false)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={create.isPending} onClick={() => create.mutate()}>
              {create.isPending ? 'Creating…' : 'Create trainer'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
