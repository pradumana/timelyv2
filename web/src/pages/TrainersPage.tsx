import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Link2, Trash2, Upload, X } from 'lucide-react';
import { api } from '../api/client';
import type { TrainerSummary, BatchRow } from '../api/types';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './TrainersPage.module.css';
import UploadWizard from '../uploads/UploadWizard';
import { trainerUpload } from '../uploads/config';

function extractError(e: unknown): string {
  return (e as { response?: { data?: { error?: string } }; message?: string })
    ?.response?.data?.error ?? (e as Error)?.message ?? 'An error occurred';
}

export default function TrainersPage() {
  const qc = useQueryClient();
  const [assignTarget, setAssignTarget] = useState<TrainerSummary | null>(null);
  const [selectedBatch, setSelectedBatch] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [showUpload, setShowUpload] = useState(false);
  const [resetTarget, setResetTarget] = useState<TrainerSummary | null>(null);
  const [resetCreds, setResetCreds] = useState<{ employeeCode: string; fullName: string; tempPassword: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TrainerSummary | null>(null);
  const [form, setForm] = useState({ employeeCode: '', fullName: '', password: '' });
  const [err, setErr] = useState('');
  const [deleteErr, setDeleteErr] = useState('');
  const [formErrors, setFormErrors] = useState<Partial<Record<'employeeCode' | 'fullName' | 'password', string>>>({});
  const [resetErr, setResetErr] = useState('');

  const { data: trainers = [], isLoading } = useQuery<TrainerSummary[]>({
    queryKey: ['trainers'],
    queryFn: api.trainers.list,
  });
  const { data: batches = [] } = useQuery<BatchRow[]>({
    queryKey: ['batches'],
    queryFn: api.batches.list,
  });

  function validateCreateForm() {
    const errors: typeof formErrors = {};
    if (!form.employeeCode.trim()) errors.employeeCode = 'Employee code is required.';
    if (!form.fullName.trim()) errors.fullName = 'Full name is required.';
    if (!form.password) errors.password = 'Password is required.';
    else if (form.password.length < 8) errors.password = 'Password must be at least 8 characters.';
    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  }

  const assign = useMutation({
    mutationFn: () => api.trainers.assignBatch(assignTarget!.id, selectedBatch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['trainers'] });
      setAssignTarget(null);
      setSelectedBatch('');
      setErr('');
    },
    onError: (e: unknown) => setErr(extractError(e)),
  });

  const unassign = useMutation({
    mutationFn: ({ trainerId, batchId }: { trainerId: string; batchId: string }) =>
      api.trainers.removeBatch(trainerId, batchId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['trainers'] }),
  });

  const create = useMutation({
    mutationFn: () => {
      if (!validateCreateForm()) return Promise.reject(new Error('Validation failed'));
      return api.users.create({ ...form, role: 'trainer' });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['trainers'] });
      setShowCreate(false);
      setForm({ employeeCode: '', fullName: '', password: '' });
      setFormErrors({});
      setErr('');
    },
    onError: (e: unknown) => {
      const msg = extractError(e);
      if (msg !== 'Validation failed') setErr(msg);
    },
  });

  const deleteTrainer = useMutation({
    mutationFn: () => api.users.remove(deleteTarget!.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['trainers'] });
      setDeleteTarget(null);
      setDeleteErr('');
    },
    onError: (e: unknown) => setDeleteErr(extractError(e)),
  });

  const resetPassword = useMutation({
    mutationFn: () => api.trainers.resetPassword(resetTarget!.id),
    onSuccess: (data) => {
      qc.invalidateQueries({ queryKey: ['trainers'] });
      setResetCreds(data);
    },
    onError: (e: unknown) => setResetErr(extractError(e)),
  });

  if (isLoading) return <div className={styles.center}><Spinner size={32} /></div>;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.heading}>Trainers</h1>
          <p className={styles.sub}>{trainers.length} trainer{trainers.length !== 1 ? 's' : ''}</p>
        </div>
        <div style={{ display: 'flex', gap: '.5rem' }}>
          <button
            className={`${fStyles.btn} ${fStyles.btnCancel}`}
            style={{ display: 'flex', alignItems: 'center', gap: '.3rem' }}
            onClick={() => { setShowUpload(true); setErr(''); }}
          >
            <Upload size={14} /> Upload Excel
          </button>
          <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => { setShowCreate(true); setErr(''); setFormErrors({}); }}>+ Add Trainer</button>
        </div>
      </div>

      <div className={styles.grid}>
        {trainers.map(t => (
          <div key={t.id} className={styles.card}>
            <div className={styles.cardTop}>
              <div className={styles.avatar}>{t.fullName[0]}</div>
              <div style={{ flex: 1 }}>
                <div className={styles.name}>{t.fullName}</div>
                <div className={styles.code}>{t.employeeCode}</div>
              </div>
              <button
                className={styles.deleteBtn}
                title={`Delete ${t.fullName}`}
                onClick={() => { setDeleteTarget(t); setDeleteErr(''); }}
              >
                <Trash2 size={15} />
              </button>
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
                    ><X size={12} /></button>
                  </span>
                ))}
            </div>
            <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap' }}>
              <button className={styles.assignBtn} onClick={() => { setAssignTarget(t); setErr(''); }}>
                <Link2 size={14} style={{ marginRight: 4 }} />Assign batch
              </button>
              <button
                className={styles.assignBtn}
                title={`Reset password for ${t.fullName}`}
                onClick={() => { setResetTarget(t); setResetCreds(null); setResetErr(''); }}
              >
                <KeyRound size={14} style={{ marginRight: 4 }} />Reset password
              </button>
            </div>
          </div>
        ))}
        {trainers.length === 0 && (
          <p style={{ color: 'var(--text-faint)', fontSize: '.9375rem' }}>No trainers yet. Add your first trainer.</p>
        )}
      </div>

      {/* Assign modal */}
      {assignTarget && (
        <Modal title={`Assign batch to ${assignTarget.fullName}`} onClose={() => { setAssignTarget(null); setErr(''); }}>
          <div className={fStyles.field}>
            <label className={fStyles.label}>Batch</label>
            <select className={fStyles.select} value={selectedBatch} onChange={e => setSelectedBatch(e.target.value)}>
              <option value="">Select a batch…</option>
              {batches
                .filter(b => !assignTarget.assignedBatches.some(ab => ab.id === b.id))
                .map(b => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
            </select>
          </div>
          {err && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{err}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => { setAssignTarget(null); setErr(''); }}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={!selectedBatch || assign.isPending} onClick={() => assign.mutate()}>
              {assign.isPending ? 'Assigning…' : 'Assign'}
            </button>
          </div>
        </Modal>
      )}

      {/* Create trainer modal */}
      {showCreate && (
        <Modal title="Add trainer" onClose={() => { setShowCreate(false); setErr(''); setFormErrors({}); }}>
          {([
            { field: 'employeeCode' as const, label: 'Employee code', type: 'text' },
            { field: 'fullName'     as const, label: 'Full name',     type: 'text' },
            { field: 'password'     as const, label: 'Password',      type: 'password' },
          ]).map(({ field, label, type }) => (
            <div key={field} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input
                className={fStyles.input}
                type={type}
                value={form[field]}
                onChange={e => {
                  setForm(f => ({ ...f, [field]: e.target.value }));
                  if (formErrors[field]) setFormErrors(fe => ({ ...fe, [field]: undefined }));
                }}
              />
              {formErrors[field] && (
                <span style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{formErrors[field]}</span>
              )}
            </div>
          ))}
          {err && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{err}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => { setShowCreate(false); setErr(''); setFormErrors({}); }}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={create.isPending} onClick={() => create.mutate()}>
              {create.isPending ? 'Creating…' : 'Create trainer'}
            </button>
          </div>
        </Modal>
      )}

      {/* Upload wizard */}
      {showUpload && (
        <UploadWizard cfg={trainerUpload} onClose={() => setShowUpload(false)} />
      )}

      {/* Reset password modal */}
      {resetTarget && (
        <Modal
          title={resetCreds ? 'Temporary password' : `Reset password — ${resetTarget.fullName}`}
          onClose={() => { setResetTarget(null); setResetCreds(null); setResetErr(''); }}
        >
          {!resetCreds ? (
            <>
              <p style={{ fontSize: '.9375rem', marginBottom: '1rem', color: 'var(--text)' }}>
                Issue a new temporary password for <strong>{resetTarget.fullName}</strong> ({resetTarget.employeeCode})?
                They must set a new password at their next login; existing sessions are signed out.
              </p>
              {resetErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem', marginBottom: '.75rem' }}>{resetErr}</p>}
              <div className={fStyles.btnRow}>
                <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => { setResetTarget(null); setResetErr(''); }}>Cancel</button>
                <button
                  className={`${fStyles.btn} ${fStyles.btnPrimary}`}
                  disabled={resetPassword.isPending}
                  onClick={() => resetPassword.mutate()}
                >
                  {resetPassword.isPending ? 'Issuing…' : 'Issue temp password'}
                </button>
              </div>
            </>
          ) : (
            <>
              <p style={{ fontSize: '.8125rem', color: 'var(--warning)', marginBottom: '.9rem' }}>
                Shown once — copy it now. It is not stored in readable form anywhere.
              </p>
              <div style={{ display: 'flex', alignItems: 'center', gap: '.6rem', marginBottom: '1rem' }}>
                <code style={{ fontSize: '1.05rem', padding: '.5rem .8rem', background: 'var(--bg)', borderRadius: 8 }}>
                  {resetCreds.tempPassword}
                </code>
                <button
                  className={`${fStyles.btn} ${fStyles.btnCancel}`}
                  onClick={() => void navigator.clipboard.writeText(resetCreds.tempPassword)}
                >
                  Copy
                </button>
              </div>
              <div className={fStyles.btnRow}>
                <button
                  className={`${fStyles.btn} ${fStyles.btnPrimary}`}
                  onClick={() => { setResetTarget(null); setResetCreds(null); setResetErr(''); }}
                >
                  Done
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {/* Delete confirmation modal */}
      {deleteTarget && (
        <Modal title="Delete trainer" onClose={() => { setDeleteTarget(null); setDeleteErr(''); }}>
          <p style={{ fontSize: '.9375rem', marginBottom: '1rem', color: 'var(--text)' }}>
            Delete <strong>{deleteTarget.fullName}</strong>? This permanently removes their account and all batch assignments.
          </p>
          {deleteErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem', marginBottom: '.75rem' }}>{deleteErr}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => { setDeleteTarget(null); setDeleteErr(''); }}>Cancel</button>
            <button
              className={`${fStyles.btn} ${fStyles.btnDanger}`}
              disabled={deleteTrainer.isPending}
              onClick={() => deleteTrainer.mutate()}
            >
              {deleteTrainer.isPending ? 'Deleting…' : 'Delete trainer'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
