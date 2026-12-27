import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api } from '../api/client';
import type { AttendanceReport, BatchRow } from '../api/types';
import Badge from '../components/Badge';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './AttendancePage.module.css';

function fmt(iso?: string | null) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' }).format(new Date(iso));
}

function today() { return new Date().toISOString().slice(0, 10); }
function daysAgo(n: number) { return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10); }

function exportCsv(report: AttendanceReport) {
  const rows = [
    ['Member code', 'Name', 'Date', 'Status', 'First in', 'Last out'],
    ...report.rows.map(r => [
      r.memberCode,
      `${r.firstName} ${r.lastName ?? ''}`.trim(),
      r.day,
      r.status,
      fmt(r.firstIn),
      fmt(r.lastOut),
    ]),
  ];
  const csv = rows.map(r => r.map(c => `"${c}"`).join(',')).join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `attendance-${today()}.csv`;
  a.click();
}

export default function AttendancePage() {
  const [batchId, setBatchId] = useState('');
  const [from,    setFrom]    = useState(daysAgo(7));
  const [to,      setTo]      = useState(today());
  const [page,    setPage]    = useState(1);
  const [dateErr, setDateErr] = useState('');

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
          <p className={styles.sub}>Filter and export attendance records</p>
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
                  <th>Member</th><th>Code</th><th>Date</th><th>Status</th><th>First in (IST)</th><th>Last out (IST)</th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.firstName} {r.lastName ?? ''}</td>
                    <td className={styles.mono}>{r.memberCode}</td>
                    <td className={styles.mono}>{r.day}</td>
                    <td><Badge label={r.status} /></td>
                    <td className={styles.mono}>{fmt(r.firstIn)}</td>
                    <td className={styles.mono}>{fmt(r.lastOut)}</td>
                  </tr>
                ))}
                {report.rows.length === 0 && (
                  <tr><td colSpan={6} className={styles.empty}>No records found for this filter</td></tr>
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
    </div>
  );
}
