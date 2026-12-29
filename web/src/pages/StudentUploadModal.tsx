import { useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Upload, Download, AlertCircle, CheckCircle, AlertTriangle, XCircle } from 'lucide-react';
import Modal from '../components/Modal';
import Spinner from '../components/Spinner';
import { http } from '../api/client';
import type { BatchRow, UploadRowResult } from '../api/types';
import fStyles from '../components/FormField.module.css';
import styles from './StudentUploadModal.module.css';

interface ParsedRow { rowNumber: number; name: string; afid: string; error?: string }

export function downloadTemplate() {
  const ws = XLSX.utils.aoa_to_sheet([['Student Name', 'AFID']]);
  ws['!cols'] = [{ wch: 30 }, { wch: 20 }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Students');
  XLSX.writeFile(wb, 'student-upload-template.xlsx');
}

function parseSheet(file: File): Promise<ParsedRow[]> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target!.result as ArrayBuffer);
        const wb = XLSX.read(data, { type: 'array' });
        const ws = wb.Sheets['Students'];
        if (!ws) { reject(new Error('Sheet "Students" not found. Use the template.')); return; }
        const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
        if (rows.length === 0) { resolve([]); return; }

        const first = rows[0];
        const hasName = 'Student Name' in first;
        const hasAfid = 'AFID' in first;
        if (!hasName || !hasAfid) {
          reject(new Error('Missing columns. Required: "Student Name" and "AFID".'));
          return;
        }

        const parsed: ParsedRow[] = rows.map((r, i) => {
          const name = String(r['Student Name'] ?? '').trim();
          const afid = String(r['AFID'] ?? '').trim();
          let error: string | undefined;
          if (!name) error = 'Name is blank';
          else if (!afid) error = 'AFID is blank';
          return { rowNumber: i + 2, name, afid, error };
        });
        resolve(parsed);
      } catch (err) {
        reject(err);
      }
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsArrayBuffer(file);
  });
}

export default function StudentUploadModal({ batch, onClose }: { batch: BatchRow; onClose: () => void }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<'pick' | 'preview' | 'done'>('pick');
  const [parseErr, setParseErr] = useState('');
  const [rows, setRows] = useState<ParsedRow[]>([]);
  const [results, setResults] = useState<UploadRowResult[]>([]);

  const errorRows = rows.filter(r => r.error);
  const validRows = rows.filter(r => !r.error);

  async function handleFile(file: File) {
    setParseErr('');
    try {
      const parsed = await parseSheet(file);
      setRows(parsed);
      setStep('preview');
    } catch (e) {
      setParseErr((e as Error).message);
    }
  }

  const upload = useMutation({
    mutationFn: async () => {
      const payload = validRows.map(r => ({ name: r.name, afid: r.afid }));
      const { data } = await http.post<{ results: UploadRowResult[] }>(
        `/v1/admin/batches/${batch.id}/members:upload`,
        { rows: payload },
      );
      return data.results;
    },
    onSuccess: (data) => {
      setResults(data);
      setStep('done');
      qc.invalidateQueries({ queryKey: ['batch-members', batch.id] });
      qc.invalidateQueries({ queryKey: ['batches'] });
    },
  });

  function statusIcon(status: string) {
    if (status === 'added')   return <CheckCircle   size={14} style={{ color: 'var(--success)' }} />;
    if (status === 'skipped') return <XCircle       size={14} style={{ color: 'var(--text-muted)' }} />;
    if (status === 'warning') return <AlertTriangle size={14} style={{ color: 'var(--warning)' }} />;
    return                           <AlertCircle   size={14} style={{ color: 'var(--danger)' }} />;
  }

  return (
    <Modal title={`Upload students — ${batch.name}`} onClose={onClose} wide>
      {step === 'pick' && (
        <div className={styles.pickStep}>
          <button
            className={`${fStyles.btn} ${fStyles.btnCancel}`}
            onClick={downloadTemplate}
            style={{ display: 'flex', alignItems: 'center', gap: '.4rem' }}
          >
            <Download size={15} /> Download template
          </button>
          <div
            className={styles.dropZone}
            onClick={() => fileRef.current?.click()}
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) void handleFile(f); }}
          >
            <Upload size={28} style={{ color: 'var(--primary)', marginBottom: '.5rem' }} />
            <p className={styles.dropText}>Click or drag an Excel file (.xlsx) here</p>
            <p className={styles.dropHint}>Sheet must be named "Students" with columns: Student Name, AFID</p>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls"
            hidden
            onChange={e => { const f = e.target.files?.[0]; if (f) void handleFile(f); }}
          />
          {parseErr && <p style={{ color: 'var(--danger)', fontSize: '.85rem' }}>{parseErr}</p>}
        </div>
      )}

      {step === 'preview' && (
        <div className={styles.previewStep}>
          <div className={styles.summary}>
            <span className={styles.summaryChip} style={{ background: '#dcfce7', color: '#166534' }}>{validRows.length} valid</span>
            {errorRows.length > 0 && (
              <span className={styles.summaryChip} style={{ background: '#fee2e2', color: '#991b1b' }}>
                {errorRows.length} error{errorRows.length !== 1 ? 's' : ''}
              </span>
            )}
          </div>
          <div className={styles.table}>
            <div className={styles.tableHead}>
              <span>Row</span><span>Name</span><span>AFID</span><span>Status</span>
            </div>
            {rows.map(r => (
              <div key={r.rowNumber} className={`${styles.tableRow} ${r.error ? styles.tableRowError : ''}`}>
                <span className={styles.rowNum}>{r.rowNumber}</span>
                <span>{r.name || <em style={{ color: 'var(--text-faint)' }}>blank</em>}</span>
                <span className={styles.code}>{r.afid || <em style={{ color: 'var(--text-faint)' }}>blank</em>}</span>
                <span style={{ color: r.error ? 'var(--danger)' : 'var(--success)', fontSize: '.8rem' }}>
                  {r.error ?? '✓'}
                </span>
              </div>
            ))}
          </div>
          {upload.error && (
            <p style={{ color: 'var(--danger)', fontSize: '.85rem' }}>
              {(upload.error as Error).message}
            </p>
          )}
          <div className={fStyles.btnRow}>
            <button
              className={`${fStyles.btn} ${fStyles.btnCancel}`}
              onClick={() => { setStep('pick'); setRows([]); }}
            >
              Back
            </button>
            <button
              className={`${fStyles.btn} ${fStyles.btnPrimary}`}
              disabled={validRows.length === 0 || upload.isPending}
              onClick={() => upload.mutate()}
            >
              {upload.isPending
                ? <Spinner size={16} />
                : `Upload ${validRows.length} student${validRows.length !== 1 ? 's' : ''}`}
            </button>
          </div>
        </div>
      )}

      {step === 'done' && (
        <div className={styles.doneStep}>
          <div className={styles.summary}>
            {(['added', 'skipped', 'warning', 'error'] as const).map(s => {
              const n = results.filter(r => r.status === s).length;
              if (!n) return null;
              const colorMap: Record<string, { bg: string; fg: string }> = {
                added:   { bg: '#dcfce7', fg: '#166534' },
                skipped: { bg: '#f1f5f9', fg: '#475569' },
                warning: { bg: '#fef9c3', fg: '#854d0e' },
                error:   { bg: '#fee2e2', fg: '#991b1b' },
              };
              return (
                <span
                  key={s}
                  className={styles.summaryChip}
                  style={{ background: colorMap[s].bg, color: colorMap[s].fg }}
                >
                  {n} {s}
                </span>
              );
            })}
          </div>
          <div className={styles.table}>
            <div className={styles.tableHead}>
              <span>Row</span><span>Name</span><span>AFID</span><span>Result</span>
            </div>
            {results.map(r => (
              <div key={r.rowNumber} className={styles.tableRow}>
                <span className={styles.rowNum}>{r.rowNumber}</span>
                <span>{r.name}</span>
                <span className={styles.code}>{r.afid}</span>
                <span style={{ display: 'flex', alignItems: 'center', gap: '.3rem', fontSize: '.8rem' }}>
                  {statusIcon(r.status)}{r.status}{r.note ? ` — ${r.note}` : ''}
                </span>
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
