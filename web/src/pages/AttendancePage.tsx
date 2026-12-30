import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api } from '../api/client';
import type { AttendanceReport, AttendanceSummary, BatchRow, CorrectionHistoryRow } from '../api/types';
import Badge from '../components/Badge';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './AttendancePage.module.css';

function fmt(iso?: string | null) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(new Date(iso));
}
/** ISO (UTC) → value for a <input type="time"> shown in IST. */
function istTimeValue(iso?: string | null) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata',
  }).format(new Date(iso));
}
/** IST time-of-day on the row's date → UTC ISO instant. */
function istTimeToUtcIso(day: string, hhmm: string) {
  if (!hhmm) return null;
  return new Date(`${day}T${hhmm}:00+05:30`).toISOString();
}

function today() { return new Date().toISOString().slice(0, 10); }
function daysAgo(n: number) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }

function exportCsv(report: AttendanceReport) {
  const rows = [
    ['Member code', 'Name', 'Date', 'Status', 'First in', 'Last out', 'Attendance %', 'Late (min)', 'Early leave (min)', 'No check-out'],
    ...report.rows.map(r => [
      r.memberCode,
      `${r.firstName} ${r.lastName ?? ''}`.trim(),
      r.day,
      r.status,
      fmt(r.firstIn),
      fmt(r.lastOut),
      `${r.percentage ?? 0}%`,
      r.lateMinutes ?? 0,
      r.earlyLeaveMinutes ?? 0,
      r.missingCheckout ? 'yes' : 'no',
    ]),
  ];
  const csv = rows.map(r => r.map(c => `"${c}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `attendance-${today()}.csv`;
  a.click();
}

/** Admin time correction with edit history — server recomputes the percentage. */
function CorrectModal({ row, onClose }: { row: AttendanceSummary; onClose: () => void }) {
  const qc = useQueryClient();
  const [firstIn, setFirstIn] = useState(istTimeValue(row.firstIn));
  const [lastOut, setLastOut] = useState(istTimeValue(row.lastOut));
  const [reason, setReason]   = useState('');
  const [error, setError]     = useState('');

  const history = useQuery<CorrectionHistoryRow[]>({
    queryKey: ['corrections', row.memberId, row.day],
    queryFn: () => api.attendance.corrections({ memberId: row.memberId, day: row.day }),
  });

  const mutation = useMutation({
    mutationFn: () => api.attendance.correctTimes({
      memberId: row.memberId,
      day: row.day,
      firstIn: istTimeToUtcIso(row.day, firstIn),
      lastOut: istTimeToUtcIso(row.day, lastOut),
      reason: reason || null,
    }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['attendance'] });
      qc.invalidateQueries({ queryKey: ['corrections', row.memberId, row.day] });
      onClose();
    },
    onError: () => setError('Correction failed — check the values and retry.'),
  });

  return (
    <div className={styles.modalBackdrop} onClick={onClose}>
      <div className={styles.modalCard} onClick={e => e.stopPropagation()}>
        <h2 className={styles.modalTitle}>Correct times — {row.firstName} {row.lastName ?? ''}</h2>
        <p className={styles.modalSub}>
          {row.day} · server-computed {row.percentage ?? 0}%{row.missingCheckout ? ' · missing check-out' : ''}
        </p>

        <div className={styles.modalFields}>
          <div className={fStyles.field}>
            <label className={fStyles.label}>First in (IST)</label>
            <input className={fStyles.input} type="time" value={firstIn} onChange={e => setFirstIn(e.target.value)} />
          </div>
          <div className={fStyles.field}>
            <label className={fStyles.label}>Last out (IST)</label>
            <input className={fStyles.input} type="time" value={lastOut} onChange={e => setLastOut(e.target.value)} />
          </div>
        </div>
        <div className={fStyles.field}>
          <label className={fStyles.label}>Reason (kept in edit history)</label>
          <input className={fStyles.input} value={reason} onChange={e => setReason(e.target.value)} placeholder="e.g. phone clock was wrong" />
        </div>

        {error && <p style={{ color: 'var(--danger)', fontSize: '.875rem' }}>{error}</p>}

        <div className={styles.modalActions}>
          <button className={fStyles.btn} onClick={onClose}>Cancel</button>
          <button
            className={`${fStyles.btn} ${fStyles.btnPrimary}`}
            disabled={mutation.isPending}
            onClick={() => mutation.mutate()}
          >
            {mutation.isPending ? 'Saving…' : 'Save correction'}
          </button>
        </div>

        <div className={styles.historyBlock}>
          <h3 className={styles.historyTitle}>Edit history</h3>
          {history.isLoading && <Spinner size={16} />}
          {history.data && history.data.length === 0 && (
            <p className={styles.historyEmpty}>No corrections recorded for this day.</p>
          )}
          <ul className={styles.historyList}>
            {(history.data ?? []).map(h => (
              <li key={h.createdAt}>
                <span className={styles.mono}>{new Date(h.createdAt).toLocaleString('en-IN')}</span>
                {' — In '}
                <span className={styles.mono}>{fmt(h.oldFirstIn)}→{fmt(h.newFirstIn)}</span>
                {' · Out '}
                <span className={styles.mono}>{fmt(h.oldLastOut)}→{fmt(h.newLastOut)}</span>
                {' · '}
                <span className={styles.mono}>{h.oldPercentage}%→{h.newPercentage}%</span>
                {h.reason ? ` · ${h.reason}` : ''}
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>
  );
}

export default function AttendancePage() {
  const [batchId, setBatchId] = useState('');
  const [from,    setFrom]    = useState(daysAgo(7));
  const [to,      setTo]      = useState(today());
  const [page,    setPage]    = useState(1);
  const [dateErr, setDateErr] = useState('');
  const [editing, setEditing] = useState<AttendanceSummary | null>(null);

  const { data: batches = [], isLoading: batchesLoading } = useQuery<BatchRow[]>({
    queryKey: ['batches'],
    queryFn: api.batches.list,
  });

  function handleFromChange(val: string) {
    setFrom(val);
    setPage(1);
    if (val && to && val > to) {
      setDateErr('From date cannot be after To date.');
    } else {
      setDateErr('');
    }
  }

  function handleToChange(val: string) {
    setTo(val);
    setPage(1);
    if (from && val && from > val) {
      setDateErr('From date cannot be after To date.');
    } else {
      setDateErr('');
    }
  }

  const isDateValid = !dateErr && !!from && !!to;

  const { data: report, isLoading, error } = useQuery<AttendanceReport>({
    queryKey: ['attendance', batchId, from, to, page],
    queryFn: () => api.attendance.report({ batchId: batchId || undefined, from, to, page }),
    enabled: isDateValid,
  });

  const pageSize = report?.pageSize ?? 50;
  const totalPages = report ? Math.ceil(report.total / pageSize) : 1;

  return (
    <div className={styles.root}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.heading}>Attendance</h1>
          <p className={styles.sub}>Filter, correct, and export attendance records</p>
        </div>
        {report && report.rows.length > 0 && (
          <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={() => exportCsv(report)}>
            <Download size={15} style={{ marginRight: 6 }} />Export CSV
          </button>
        )}
      </div>

      {/* Filters */}
      <div className={styles.filters}>
        <div className={fStyles.field} style={{ flex: 2 }}>
          <label className={fStyles.label}>Batch</label>
          {batchesLoading
            ? <div style={{ height: 40, display: 'flex', alignItems: 'center' }}><Spinner size={18} /></div>
            : (
              <select className={fStyles.select} value={batchId} onChange={e => { setBatchId(e.target.value); setPage(1); }}>
                <option value="">All batches</option>
                {batches.map(b => <option key={b.id} value={b.id}>{b.name} ({b.code})</option>)}
              </select>
            )}
        </div>
        <div className={fStyles.field}>
          <label className={fStyles.label}>From</label>
          <input className={fStyles.input} type="date" value={from} onChange={e => handleFromChange(e.target.value)} />
        </div>
        <div className={fStyles.field}>
          <label className={fStyles.label}>To</label>
          <input className={fStyles.input} type="date" value={to} onChange={e => handleToChange(e.target.value)} />
        </div>
      </div>

      {dateErr && <p style={{ color: 'var(--danger)', fontSize: '.875rem', marginBottom: '.75rem' }}>{dateErr}</p>}

      {isLoading && <div className={styles.center}><Spinner size={28} /></div>}
      {error && <p style={{ color: 'var(--danger)' }}>Could not load attendance data.</p>}

      {report && (
        <>
          <p className={styles.count}>{report.total.toLocaleString()} record{report.total !== 1 ? 's' : ''}</p>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Member</th><th>Code</th><th>Date</th><th>Status</th>
                  <th>First in (IST)</th><th>Last out (IST)</th>
                  <th>Attendance %</th><th>Late</th><th>Early leave</th><th></th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.firstName} {r.lastName ?? ''}</td>
                    <td className={styles.mono}>{r.memberCode}</td>
                    <td className={styles.mono}>{r.day}</td>
                    <td>
                      <Badge label={r.status} />
                      {r.missingCheckout && <span className={styles.flagChip}>no check-out</span>}
                    </td>
                    <td className={styles.mono}>{fmt(r.firstIn)}</td>
                    <td className={styles.mono}>{fmt(r.lastOut)}</td>
                    <td className={styles.mono}>{r.percentage ?? 0}%</td>
                    <td className={styles.mono}>{r.lateMinutes ?? 0}m</td>
                    <td className={styles.mono}>{r.earlyLeaveMinutes ?? 0}m</td>
                    <td>
                      <button className={fStyles.btn} onClick={() => setEditing(r)}>Correct</button>
                    </td>
                  </tr>
                ))}
                {report.rows.length === 0 && (
                  <tr><td colSpan={10} className={styles.empty}>No records found for this filter</td></tr>
                )}
              </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className={styles.pagination}>
              <button disabled={page === 1} onClick={() => setPage(p => p - 1)}>‹ Prev</button>
              <span>Page {page} of {totalPages}</span>
              <button disabled={page >= totalPages} onClick={() => setPage(p => p + 1)}>Next ›</button>
            </div>
          )}
        </>
      )}

      {editing && <CorrectModal row={editing} onClose={() => setEditing(null)} />}
    </div>
  );
}
