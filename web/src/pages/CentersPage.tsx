import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import type { CenterDto } from '../api/types';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './CentersPage.module.css';

type CenterForm = {
  code: string; name: string;
  latitude: string; longitude: string; geofenceRadiusMeters: string;
};

const EMPTY: CenterForm = { code: '', name: '', latitude: '', longitude: '', geofenceRadiusMeters: '' };

export default function CentersPage() {
  const qc = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [editing,    setEditing]    = useState<CenterDto | null>(null);
  const [form,       setForm]       = useState<CenterForm>(EMPTY);
  const [err,        setErr]        = useState('');

  const { data: centers = [], isLoading } = useQuery<CenterDto[]>({
    queryKey: ['centers'],
    queryFn: api.centers.list,
  });

  function openCreate() { setForm(EMPTY); setErr(''); setShowCreate(true); }
  function openEdit(c: CenterDto) {
    setForm({
      code: c.code, name: c.name,
      latitude:              c.latitude?.toString()              ?? '',
      longitude:             c.longitude?.toString()             ?? '',
      geofenceRadiusMeters:  c.geofenceRadiusMeters?.toString()  ?? '',
    });
    setErr('');
    setEditing(c);
  }

  function formPayload() {
    return {
      code: form.code.trim(),
      name: form.name.trim(),
      latitude:             form.latitude             ? parseFloat(form.latitude)             : undefined,
      longitude:            form.longitude            ? parseFloat(form.longitude)            : undefined,
      geofenceRadiusMeters: form.geofenceRadiusMeters ? parseFloat(form.geofenceRadiusMeters) : undefined,
    };
  }

  const create = useMutation({
    mutationFn: () => api.centers.create(formPayload()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['centers'] }); setShowCreate(false); },
    onError: (e: Error) => setErr(e.message),
  });

  const update = useMutation({
    mutationFn: () => api.centers.update(editing!.id, formPayload()),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['centers'] }); setEditing(null); },
    onError: (e: Error) => setErr(e.message),
  });

  if (isLoading) return <div className={styles.center}><Spinner size={32} /></div>;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.heading}>Centers</h1>
          <p className={styles.sub}>{centers.length} center{centers.length !== 1 ? 's' : ''}</p>
        </div>
        <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={openCreate}>+ New center</button>
      </div>

      <div className={styles.grid}>
        {centers.map(c => (
          <div key={c.id} className={styles.card}>
            <div className={styles.cardTop}>
              <div className={styles.codeChip}>{c.code}</div>
              <span className={styles.name}>{c.name}</span>
            </div>
            {(c.latitude != null && c.longitude != null) && (
              <div className={styles.gps}>
                📍 {c.latitude.toFixed(5)}, {c.longitude.toFixed(5)}
                {c.geofenceRadiusMeters != null && (
                  <span className={styles.geofence}> · {c.geofenceRadiusMeters}m fence</span>
                )}
              </div>
            )}
            <button className={styles.editBtn} onClick={() => openEdit(c)}>Edit</button>
          </div>
        ))}
        {centers.length === 0 && <p className={styles.empty}>No centers yet.</p>}
      </div>

      {/* Create */}
      {showCreate && (
        <Modal title="New center" onClose={() => setShowCreate(false)}>
          <CenterFormFields form={form} setForm={setForm} />
          {err && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{err}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setShowCreate(false)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={create.isPending} onClick={() => create.mutate()}>
              {create.isPending ? 'Creating…' : 'Create center'}
            </button>
          </div>
        </Modal>
      )}

      {/* Edit */}
      {editing && (
        <Modal title={`Edit — ${editing.name}`} onClose={() => setEditing(null)}>
          <CenterFormFields form={form} setForm={setForm} />
          {err && <p style={{ color: 'var(--danger)', fontSize: '.8125rem' }}>{err}</p>}
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => setEditing(null)}>Cancel</button>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} disabled={update.isPending} onClick={() => update.mutate()}>
              {update.isPending ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function CenterFormFields({ form, setForm }: { form: CenterForm; setForm: React.Dispatch<React.SetStateAction<CenterForm>> }) {
  const fields: { key: keyof CenterForm; label: string; placeholder?: string }[] = [
    { key: 'code',                 label: 'Center code',              placeholder: 'e.g. DEL01' },
    { key: 'name',                 label: 'Name',                     placeholder: 'e.g. Delhi North' },
    { key: 'latitude',             label: 'Latitude (optional)',       placeholder: '28.63576' },
    { key: 'longitude',            label: 'Longitude (optional)',      placeholder: '77.22446' },
    { key: 'geofenceRadiusMeters', label: 'Geofence radius m (opt.)', placeholder: '200' },
  ];
  return (
    <>
      {fields.map(({ key, label, placeholder }) => (
        <div key={key} className={fStyles.field}>
          <label className={fStyles.label}>{label}</label>
          <input
            className={fStyles.input}
            value={form[key]}
            placeholder={placeholder}
            onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))}
          />
        </div>
      ))}
    </>
  );
}
