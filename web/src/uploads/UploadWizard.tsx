import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, CheckCircle, Download, Upload, XCircle } from 'lucide-react';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './UploadWizard.module.css';
import { api } from '../api/client';
import type {
  UploadEntity, UploadResponse, UploadRequestBody, UploadResultRow, UploadStatus,
} from '../api/types';
import { downloadTemplate, parseUploadFile, UploadParseError } from './parse';
import type { UploadEntityConfig } from './config';

interface WizardRow {
  rowNumber: number;
  label: string;
  key: string;
  status: UploadStatus;
  note?: string | null;
  tempPassword?: string | null;
}

function extractError(e: unknown): string {
  return (e as { response?: { data?: { error?: string } }; message?: string })
    ?.response?.data?.error ?? (e as Error).message ?? 'An error occurred';
}

function rowsFromResponse(res: UploadResponse): WizardRow[] {
  return res.results.map(r => ({
    rowNumber: r.rowNumber,
    key: r.key || '—',
    label: r.label || '—',
    status: r.status,
    note: r.note ?? null,
    tempPassword: r.tempPassword ?? null,
  }));
}

function statusIcon(status: UploadStatus) {
  switch (status) {
    case 'new':     return <CheckCircle     size={14} style={{ color: 'var(--success)' }} />;
    case 'updated': return <CheckCircle     size={14} style={{ color: '#1e40af' }} />;
    case 'skipped': return <XCircle         size={14} style={{ color: 'var(--text-muted)' }} />;
    default:        return <AlertCircle     size={14} style={{ color: 'var(--danger)' }} />;
  }
}

function chipClass(status: UploadStatus): string {
  switch (status) {
    case 'new':     return styles.chipAdded;
    case 'updated': return styles.chipUpdated;
    case 'skipped': return styles.chipSkipped;
    default:        return styles.chipError;
  }
}

export default function UploadWizard({
  cfg, scopeLabel, onClose,
}: {
  cfg: UploadEntityConfig;
  scopeLabel?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<'pick' | 'preview' | 'done'>('pick');
  const [parseErr, setParseErr] = useState('');
  const [payload, setPayload] = useState<UploadRequestBody | null>(null);
  const [parsedCount, setParsedCount] = useState(0);
  const [results, setResults] = useState<WizardRow[]>([]);

  const title = `Upload ${cfg.entity}${scopeLabel ? ` — ${scopeLabel}` : ''}`;

  function invalidationsFor(entity: UploadEntity) {
    switch (entity) {
      case 'trainers': return [['trainers'], ['batches']];
      case 'batches':  return [['batches'], ['trainers']];
      case 'students': return [['batches']];
    }
  }

  async function handleFile(file: File) {
    setParseErr('');
    try {
      const parsed = await parseUploadFile(file, cfg);
      const rows = parsed.rows.map(r => cfg.buildRow(r.cells, r.rowNumber));
      // cfg.buildRow returns the entity row type; the request envelope is uniform.
      setPayload({ rows } as UploadRequestBody);
      setParsedCount(rows.length);
      setStep('preview');
    } catch (e) {
      setParseErr(e instanceof UploadParseError || e instanceof Error ? e.message : 'Failed to read file');
    }
  }

  const preview = useMutation({
    mutationFn: async () => {
      const res = await api.uploads.preview(cfg.entity, payload);
      return rowsFromResponse(res);
    },
    onSuccess: (rows) => {
      setResults(rows);
      // Stay on the preview step — the table now shows server classifications.
    },
  });

  const commit = useMutation({
    mutationFn: async () => api.uploads.commit(cfg.entity, payload),
    onSuccess: (res) => {
      setResults(rowsFromResponse(res));
      setStep('done');
      for (const key of invalidationsFor(cfg.entity)) qc.invalidateQueries({ queryKey: key });
    },
  });

  const serverRows = preview.data ?? null;
  const previewRows: WizardRow[] | null = serverRows ?? null;

  const shown = step === 'preview' && previewRows ? previewRows : results;
  const counts = (['new', 'updated', 'skipped', 'error'] as const).map(s => ({
    status: s, n: shown.filter(r => r.status === s).length,
  }));
  const savable = shown.filter(r => r.status === 'new' || r.status === 'updated').length;
  const errorCount = shown.filter(r => r.status === 'error').length;
  const credRows = results.filter(r => r.tempPassword);

  function copyAllCredentials() {
    const text = credRows
      .map(r => `${r.key}\t${r.label}\t${r.tempPassword}`)
      .join('\n');
    void navigator.clipboard.writeText(`Employee Code\tName\tTemp Password\n${text}`);
  }

  function downloadCredentialsCsv() {
    const lines = ['Employee Code,Name,Temp Password'];
    for (const r of credRows) {
      const name = r.label.includes(',') ? `"${r.label}"` : r.label;
      lines.push(`${r.key},${name},${r.tempPassword}`);
    }
    const blob = new Blob([`${lines.join('\n')}\n`], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `trainer-credentials-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <Modal title={title} onClose={onClose} wide>
      {step === 'pick' && (
        <div className={styles.step}>
          <button
            className={`${fStyles.btn} ${fStyles.btnCancel}`}
            style={{ display: 'flex', alignItems: 'center', gap: '.4rem', alignSelf: 'flex-start' }}
            onClick={() => downloadTemplate(cfg)}
          >
            <Download size={15} /> Download template
          </button>
          <div
            className={styles.dropZone}
            onClick={() => fileRef.current?.click()}
            onDragOver={e => e.preventDefault()}
            onDrop={e => {
              e.preventDefault();
              const f = e.dataTransfer.files[0];
              if (f) void handleFile(f);
            }}
          >
            <Upload size={28} style={{ color: 'var(--primary)', marginBottom: '.5rem' }} />
            <p className={styles.dropText}>Click or drag an Excel file (.xlsx) here</p>
            <p className={styles.dropHint}>
              Columns: {cfg.columns.map(c => c.label).join(' · ')}
            </p>
            <p className={styles.dropHint}>
              Paste values only — cells containing live formulas without cached values read as blank.
            </p>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            hidden
            onChange={e => { const f = e.target.files?.[0]; if (f) void handleFile(f); }}
          />
          {parseErr && <p className={styles.errText}>{parseErr}</p>}
        </div>
      )}

      {step === 'preview' && (
        <div className={styles.step}>
          <p className={styles.hintRow}>
            {parsedCount} rows read · nothing is saved until you press Save.
          </p>
          <div className={styles.summary}>
            {counts.map(({ status, n }) => n > 0 && (
              <span key={status} className={`${styles.chip} ${chipClass(status)}`} style={{ cursor: 'default' }}>
                {n} {status === 'new' ? 'new' : status}
              </span>
            ))}
          </div>
          {preview.error && <p className={styles.errText}>{extractError(preview.error)}</p>}
          <div className={styles.table}>
            <div className={styles.head}>
              <span>Row</span><span>Code</span><span>Name</span><span>Preview</span><span>Password</span>
            </div>
            {(previewRows ?? []).map(r => (
              <div key={r.rowNumber} className={`${styles.row} ${r.status === 'error' ? styles.rowError : ''}`}>
                <span className={styles.rowNum}>{r.rowNumber}</span>
                <span className={styles.code}>{r.key || '—'}</span>
                <span>{r.label || '—'}</span>
                <span className={r.status === 'error' ? styles.statusError
                  : r.status === 'skipped' ? styles.statusSkipped
                  : r.status === 'updated' ? styles.statusUpdated
                  : styles.statusNew}>
                  {r.status}{r.note ? ` — ${r.note}` : ''}
                </span>
                <span>{r.status === 'new' && cfg.entity === 'trainers' ? 'issued on save' : ''}</span>
              </div>
            ))}
            {!previewRows && !preview.isPending && (
              <div className={styles.row}>
                <span className={styles.note}>Press “Check against database” to classify rows.</span>
              </div>
            )}
            {preview.isPending && (
              <div className={styles.row}><span className={styles.note}>Checking rows…</span></div>
            )}
          </div>
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={() => { setStep('pick'); setPayload(null); }}>
              Back
            </button>
            <button
              className={`${fStyles.btn} ${fStyles.btnCancel}`}
              disabled={!payload || preview.isPending || !!previewRows}
              onClick={() => preview.mutate()}
            >
              {preview.isPending ? <Spinner size={14} /> : 'Check against database'}
            </button>
            <button
              className={`${fStyles.btn} ${fStyles.btnPrimary}`}
              disabled={!payload || !previewRows || savable === 0 || commit.isPending}
              onClick={() => commit.mutate()}
            >
              {commit.isPending ? <Spinner size={14} /> : `Save ${savable} row${savable !== 1 ? 's' : ''}`}
            </button>
          </div>
          {errorCount > 0 && (
            <p className={styles.hintRow}>
              {errorCount} error row{errorCount !== 1 ? 's are' : ' is'} excluded — fix them in the file and re-upload, or continue without them.
            </p>
          )}
          {commit.error && <p className={styles.errText}>
            Not saved — {extractError(commit.error)}. Retry with the Save button; nothing was partially written.
          </p>}
        </div>
      )}

      {step === 'done' && (
        <div className={styles.step}>
          <div className={styles.summary}>
            {counts.map(({ status, n }) => n > 0 && (
              <span key={status} className={`${styles.chip} ${chipClass(status)}`} style={{ cursor: 'default' }}>
                {n} {status === 'new' ? 'added' : status}
              </span>
            ))}
          </div>

          {cfg.entity === 'trainers' && credRows.length > 0 && (
            <>
              <div className={styles.credBanner}>
                <AlertTriangle size={13} style={{ verticalAlign: '-2px', marginRight: 4 }} />
                Temporary passwords are shown once and never again. Copy or download them now.
              </div>
              <div className={styles.credActions}>
                <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={copyAllCredentials}>Copy all</button>
                <button className={`${fStyles.btn} ${fStyles.btnCancel}`} onClick={downloadCredentialsCsv}>Download credentials CSV</button>
              </div>
            </>
          )}

          <div className={styles.table}>
            <div className={styles.head}>
              <span>Row</span><span>Code</span><span>Name</span><span>Result</span><span>Password</span>
            </div>
            {results.map(r => (
              <div key={r.rowNumber} className={`${styles.row} ${r.status === 'error' ? styles.rowError : ''}`}>
                <span className={styles.rowNum}>{r.rowNumber}</span>
                <span className={styles.code}>{r.key || '—'}</span>
                <span>{r.label || '—'}</span>
                <span style={{ display: 'flex', alignItems: 'center', gap: '.3rem', fontSize: '.8rem' }}>
                  {statusIcon(r.status)}{r.status}{r.note ? ` — ${r.note}` : ''}
                </span>
                {r.tempPassword ? (
                  <span className={styles.credRow}>
                    {r.tempPassword}
                    <button
                      className={styles.copyBtn}
                      onClick={() => void navigator.clipboard.writeText(r.tempPassword!)}
                    >
                      Copy
                    </button>
                  </span>
                ) : <span />}
              </div>
            ))}
          </div>
          <div className={fStyles.btnRow}>
            <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={onClose}>Done</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
