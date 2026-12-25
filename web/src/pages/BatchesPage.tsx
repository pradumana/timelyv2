import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { BatchRow, MemberPage, CenterDto } from '../api/types';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './BatchesPage.module.css';

export default function BatchesPage() {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<BatchRow | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showAddMember, setShowAddMember] = useState(false);
  const [form, setForm] = useState({ code: '', name: '', centerId: '', startsOn: '', endsOn: '' });
  const [memberForm, setMemberForm] = useState({ code: '', firstName: '', lastName: '', status: 'active' });
  const [formErr, setFormErr] = useState('');

  const { data: batches = [], isLoading } = useQuery<BatchRow[]>({
    queryKey: ['batches'],
    queryFn: api.batches.list,
  });
  const { data: centers = [] } = useQuery<CenterDto[]>({
    queryKey: ['centers'],
    queryFn: api.centers.list,
  });
  const { data: members, isLoading: membersLoading } = useQuery<MemberPage>({
    queryKey: ['batch-members', selected?.id],
    queryFn: () => api.batches.members(selected!.id),
    enabled: !!selected,
  });

  const createBatch = useMutation({
    mutationFn: () => api.batches.create({ ...form, centerId: form.centerId }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['batches'] }); setShowCreate(false); setForm({ code: '', name: '', centerId: '', startsOn: '', endsOn: '' }); },
    onError: (e: Error) => setFormErr(e.message),
  });

  const addMember = useMutation({
    mutationFn: () => api.batches.addMember(selected!.id, memberForm),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['batch-members', selected?.id] }); setShowAddMember(false); setMemberForm({ code: '', firstName: '', lastName: '', status: 'active' }); },
    onError: (e: Error) => setFormErr(e.message),
  });

  if (isLoading) return <div className={styles.center}><Spinner size={32} /></div>;

  return (
    <div className={styles.root}>
      <div className={styles.splitLeft}>
        <div className={styles.header}>
          <div>
            <h1 className={styles.heading}>Batches</h1>
            <p className={styles.sub}>{batches.length} batch{batches.length !== 1 ? 'es' : ''}</p>
          </div>
          <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => setShowCreate(true)}>+ New batch</button>
        </div>
        <div className={styles.list}>
          {batches.map(b => (
            <div
              key={b.id}
              className={`${styles.row} ${selected?.id === b.id ? styles.rowSelected : ''}`}
              onClick={() => setSelected(b)}
            >
              <div className={styles.rowMain}>
                <span className={styles.rowName}>{b.name}</span>
                <span className={styles.rowCode}>{b.code}</span>
              </div>
              <div className={styles.rowMeta}>
                <span>{b.centerName}</span>
                <span className={styles.chip}>{b.memberCount} members</span>
                <span className={styles.chip}>{b.trainerCount} trainers</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {selected && (
        <div className={styles.splitRight}>
          <div className={styles.panelHeader}>
            <div>
              <div className={styles.panelTitle}>{selected.name}</div>
              <div className={styles.panelSub}>{selected.code} · {selected.centerName}</div>
            </div>
            <div style={{ display: 'flex', gap: '.5rem' }}>
              <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => { setShowAddMember(true); setFormErr(''); }}>+ Add member</button>
              <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setSelected(null)}>✕</button>
            </div>
          </div>

          {membersLoading
            ? <div className={styles.center}><Spinner /></div>
            : (
              <div className={styles.memberList}>
                {(members?.items ?? []).map(m => (
                  <div key={m.id} className={styles.memberRow}>
                    <div className={styles.memberName}>{m.firstName} {m.lastName ?? ''}</div>
                    <div className={styles.memberCode}>{m.code}</div>
                    <Badge label={m.status ?? 'active'} />
                  </div>
                ))}
                {members?.items.length === 0 && <p className={styles.empty}>No members yet</p>}
              </div>
            )}
        </div>
      )}

      {/* Create batch modal */}
      {showCreate && (
        <Modal title="New batch" onClose={() => setShowCreate(false)}>
          {[
            { key: 'code',     label: 'Batch code' },
            { key: 'name',     label: 'Name' },
            { key: 'startsOn', label: 'Start date', type: 'date' },
            { key: 'endsOn',   label: 'End date (optional)', type: 'date' },
          ].map(({ key, label, type = 'text' }) => (
            <div key={key} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input className={fStyles.input} type={type} value={(form as Record<string,string>)[key]} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} />
            </div>
          ))}
          <div className={fStyles.field}>
            <label className={fStyles.label}>Center</label>
            <select className={fStyles.select} value={form.centerId} onChange={e => setForm(f => ({ ...f, centerId: e.target.value }))}>
              <option value="">Select center…</option>
              {centers.map(c => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
            </select>
          </div>
          {formErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{formErr}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setShowCreate(false)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={createBatch.isPending} onClick={() => createBatch.mutate()}>
              {createBatch.isPending ? 'Creating…' : 'Create batch'}
            </button>
          </div>
        </Modal>
      )}

      {/* Add member modal */}
      {showAddMember && (
        <Modal title={`Add member to ${selected?.name}`} onClose={() => setShowAddMember(false)}>
          {[
            { key: 'code',      label: 'Member code' },
            { key: 'firstName', label: 'First name' },
            { key: 'lastName',  label: 'Last name (optional)' },
          ].map(({ key, label }) => (
            <div key={key} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input className={fStyles.input} value={(memberForm as Record<string,string>)[key]} onChange={e => setMemberForm(f => ({ ...f, [key]: e.target.value }))} />
            </div>
          ))}
          <div className={fStyles.field}>
            <label className={fStyles.label}>Status</label>
            <select className={fStyles.select} value={memberForm.status} onChange={e => setMemberForm(f => ({ ...f, status: e.target.value }))}>
              {['active','dropout','transferred','completed'].map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          {formErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{formErr}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setShowAddMember(false)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={addMember.isPending} onClick={() => addMember.mutate()}>
              {addMember.isPending ? 'Adding…' : 'Add member'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
