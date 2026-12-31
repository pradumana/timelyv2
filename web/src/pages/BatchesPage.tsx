import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Pencil, Upload, Users, X } from 'lucide-react';
import { api } from '../api/client';
import type { BatchRow, MemberPage, MemberRow, CenterDto } from '../api/types';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './BatchesPage.module.css';
import UploadWizard from '../uploads/UploadWizard';
import { batchUpload, configWithBatchScope } from '../uploads/config';

function extractError(e: unknown): string {
  return (e as { response?: { data?: { error?: string } }; message?: string })
    ?.response?.data?.error ?? (e as Error)?.message ?? 'An error occurred';
}

export default function BatchesPage() {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<BatchRow | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showAddMember, setShowAddMember] = useState(false);
  const [uploadMode, setUploadMode] = useState<'none' | 'batches' | 'students-global' | 'students-batch'>('none');
  const [editingBatch, setEditingBatch] = useState<BatchRow | null>(null);
  const [editingMember, setEditingMember] = useState<MemberRow | null>(null);
  const [form, setForm] = useState({ code: '', name: '', centerId: '', startsOn: '', endsOn: '', scheduledStartTime: '', scheduledEndTime: '' });
  const [editBatchForm, setEditBatchForm] = useState({ name: '', centerId: '', startsOn: '', endsOn: '', scheduledStartTime: '', scheduledEndTime: '' });
  const [memberForm, setMemberForm] = useState({ code: '', firstName: '', lastName: '', status: 'active' });
  const [editMemberForm, setEditMemberForm] = useState({ firstName: '', lastName: '', status: 'active' });
  const [formErr, setFormErr] = useState('');
  const [editBatchErr, setEditBatchErr] = useState('');
  const [editMemberErr, setEditMemberErr] = useState('');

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

  function validateCreateForm() {
    if (!form.code.trim()) return 'Batch code is required.';
    if (!form.name.trim()) return 'Name is required.';
    if (!form.centerId) return 'Center is required.';
    if (!form.startsOn) return 'Start date is required.';
    return '';
  }

  const createBatch = useMutation({
    mutationFn: () => {
      const err = validateCreateForm();
      if (err) return Promise.reject(new Error(err));
      return api.batches.create({ ...form, centerId: form.centerId });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['batches'] });
      setShowCreate(false);
      setForm({ code: '', name: '', centerId: '', startsOn: '', endsOn: '', scheduledStartTime: '', scheduledEndTime: '' });
      setFormErr('');
    },
    onError: (e: unknown) => setFormErr(extractError(e)),
  });

  const updateBatch = useMutation({
    mutationFn: () => {
      if (!editBatchForm.name.trim()) return Promise.reject(new Error('Name is required.'));
      return api.batches.update(editingBatch!.id, {
        name: editBatchForm.name.trim() || undefined,
        centerId: editBatchForm.centerId || undefined,
        startsOn: editBatchForm.startsOn || undefined,
        endsOn: editBatchForm.endsOn || undefined,
        scheduledStartTime: editBatchForm.scheduledStartTime || undefined,
        scheduledEndTime: editBatchForm.scheduledEndTime || undefined,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['batches'] });
      setEditingBatch(null);
      setEditBatchErr('');
    },
    onError: (e: unknown) => setEditBatchErr(extractError(e)),
  });

  const addMember = useMutation({
    mutationFn: () => api.batches.addMember(selected!.id, memberForm),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['batch-members', selected?.id] });
      qc.invalidateQueries({ queryKey: ['batches'] });
      setShowAddMember(false);
      setMemberForm({ code: '', firstName: '', lastName: '', status: 'active' });
      setFormErr('');
    },
    onError: (e: unknown) => setFormErr(extractError(e)),
  });

  const updateMember = useMutation({
    mutationFn: () => {
      if (!editMemberForm.firstName.trim()) return Promise.reject(new Error('First name is required.'));
      return api.members.update(editingMember!.id, {
        firstName: editMemberForm.firstName.trim() || undefined,
        lastName: editMemberForm.lastName || undefined,
        status: editMemberForm.status || undefined,
      });
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['batch-members', selected?.id] });
      setEditingMember(null);
      setEditMemberErr('');
    },
    onError: (e: unknown) => setEditMemberErr(extractError(e)),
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
          <div style={{ display: 'flex', gap: '.5rem' }}>
            <button
              className={`${fStyles.btn} ${fStyles.btnCancel}`}
              style={{ display: 'flex', alignItems: 'center', gap: '.3rem' }}
              onClick={() => setUploadMode('students-global')}
            >
              <Upload size={14} /> Upload students
            </button>
            <button
              className={`${fStyles.btn} ${fStyles.btnCancel}`}
              style={{ display: 'flex', alignItems: 'center', gap: '.3rem' }}
              onClick={() => setUploadMode('batches')}
            >
              <Upload size={14} /> Upload batches
            </button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => { setShowCreate(true); setFormErr(''); }}>+ New batch</button>
          </div>
        </div>

        {batches.length === 0 && (
          <p className={styles.empty}>No batches yet. Create your first batch.</p>
        )}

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
                {(b.scheduledStartTime || b.scheduledEndTime) && (
                  <span className={styles.chip}>
                    ⏱ {b.scheduledStartTime ?? '--:--'} – {b.scheduledEndTime ?? '--:--'}
                  </span>
                )}
                <span className={styles.chip}>{b.memberCount} members</span>
                <span className={styles.chip}>{b.trainerCount} trainers</span>
                <button
                  className={styles.editRowBtn}
                  title="Edit batch"
                  onClick={e => {
                    e.stopPropagation();
                    setEditingBatch(b);
                    setEditBatchForm({ name: b.name, centerId: b.centerId, startsOn: b.startsOn, endsOn: b.endsOn ?? '', scheduledStartTime: b.scheduledStartTime ?? '', scheduledEndTime: b.scheduledEndTime ?? '' });
                    setEditBatchErr('');
                  }}
                >
                  <Pencil size={13} />
                </button>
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
              <div className={styles.panelSub}>
                {selected.code} · {selected.centerName} · {members?.total ?? 0} members
              </div>
            </div>
            <div style={{ display: 'flex', gap: '.5rem' }}>
              <button
                className={`${fStyles.btn} ${fStyles.btnCancel}`}
                style={{ display: 'flex', alignItems: 'center', gap: '.3rem', fontSize: '.8rem' }}
                onClick={() => setUploadMode('students-batch')}
              >
                <Users size={13} /> Upload students
              </button>
              <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => { setShowAddMember(true); setFormErr(''); }}>+ Add member</button>
              <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setSelected(null)}>
                <X size={16} />
              </button>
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
                    <button
                      className={styles.memberEditBtn}
                      title="Edit member"
                      onClick={() => {
                        setEditingMember(m);
                        setEditMemberForm({ firstName: m.firstName, lastName: m.lastName ?? '', status: m.status ?? 'active' });
                        setEditMemberErr('');
                      }}
                    >
                      <Pencil size={13} />
                    </button>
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
            { key: 'scheduledStartTime', label: 'Daily session start (IST, HH:MM)', type: 'time' },
            { key: 'scheduledEndTime',   label: 'Daily session end (IST, HH:MM)', type: 'time' },
          ].map(({ key, label, type = 'text' }) => (
            <div key={key} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input
                className={fStyles.input}
                type={type}
                value={(form as Record<string, string>)[key]}
                onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
              />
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

      {/* Edit batch modal */}
      {editingBatch && (
        <Modal title={`Edit — ${editingBatch.name}`} onClose={() => setEditingBatch(null)}>
          {[
            { key: 'name',     label: 'Name' },
            { key: 'startsOn', label: 'Start date', type: 'date' },
            { key: 'endsOn',   label: 'End date (optional)', type: 'date' },
            { key: 'scheduledStartTime', label: 'Daily session start (IST, e.g. 09:00)', type: 'time' },
            { key: 'scheduledEndTime',   label: 'Daily session end (IST, e.g. 17:00)', type: 'time' },
          ].map(({ key, label, type = 'text' }) => (
            <div key={key} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input
                className={fStyles.input}
                type={type}
                value={(editBatchForm as Record<string, string>)[key]}
                onChange={e => setEditBatchForm(f => ({ ...f, [key]: e.target.value }))}
              />
            </div>
          ))}
          <div className={fStyles.field}>
            <label className={fStyles.label}>Center</label>
            <select className={fStyles.select} value={editBatchForm.centerId} onChange={e => setEditBatchForm(f => ({ ...f, centerId: e.target.value }))}>
              <option value="">Keep current…</option>
              {centers.map(c => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
            </select>
          </div>
          {editBatchErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{editBatchErr}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setEditingBatch(null)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={updateBatch.isPending} onClick={() => updateBatch.mutate()}>
              {updateBatch.isPending ? 'Saving…' : 'Save changes'}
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
              <input
                className={fStyles.input}
                value={(memberForm as Record<string, string>)[key]}
                onChange={e => setMemberForm(f => ({ ...f, [key]: e.target.value }))}
              />
            </div>
          ))}
          <div className={fStyles.field}>
            <label className={fStyles.label}>Status</label>
            <select className={fStyles.select} value={memberForm.status} onChange={e => setMemberForm(f => ({ ...f, status: e.target.value }))}>
              {['active', 'dropout', 'transferred', 'completed'].map(s => <option key={s} value={s}>{s}</option>)}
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

      {/* Edit member modal */}
      {editingMember && (
        <Modal title={`Edit — ${editingMember.firstName} ${editingMember.lastName ?? ''}`} onClose={() => setEditingMember(null)}>
          {[
            { key: 'firstName', label: 'First name' },
            { key: 'lastName',  label: 'Last name (optional)' },
          ].map(({ key, label }) => (
            <div key={key} className={fStyles.field}>
              <label className={fStyles.label}>{label}</label>
              <input
                className={fStyles.input}
                value={(editMemberForm as Record<string, string>)[key]}
                onChange={e => setEditMemberForm(f => ({ ...f, [key]: e.target.value }))}
              />
            </div>
          ))}
          <div className={fStyles.field}>
            <label className={fStyles.label}>Status</label>
            <select className={fStyles.select} value={editMemberForm.status} onChange={e => setEditMemberForm(f => ({ ...f, status: e.target.value }))}>
              {['active', 'dropout', 'transferred', 'completed'].map(s => <option key={s} value={s}>{s}</option>)}
            </select>
          </div>
          {editMemberErr && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{editMemberErr}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setEditingMember(null)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={updateMember.isPending} onClick={() => updateMember.mutate()}>
              {updateMember.isPending ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </Modal>
      )}

      {/* Excel upload wizard — batches or students (global or batch-scoped) */}
      {uploadMode === 'batches' && (
        <UploadWizard cfg={batchUpload} onClose={() => setUploadMode('none')} />
      )}
      {uploadMode === 'students-global' && (
        <UploadWizard cfg={configWithBatchScope('students', '')} onClose={() => setUploadMode('none')} />
      )}
      {uploadMode === 'students-batch' && selected && (
        <UploadWizard
          cfg={configWithBatchScope('students', selected.code)}
          scopeLabel={selected.name}
          onClose={() => setUploadMode('none')}
        />
      )}
    </div>
  );
}
