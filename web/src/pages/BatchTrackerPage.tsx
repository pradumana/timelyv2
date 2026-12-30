/**
 * Batch Tracker — spreadsheet-style attendance tracker.
 *
 * Tabs (matching screenshot):
 *   Status Tracker     — per-student × per-day grid (P / A / — cells)
 *   Performance Tracker— per-student summary with attendance %, trend
 *   Attendance Summary — per-day totals (present / absent counts)
 *
 * Features:
 *   • Works for both admins (all batches) and trainers (assigned batches only)
 *   • Auto-refreshes every 60 s
 *   • Download CSV for any tab at any time
 *   • Date range picker (default: last 30 days)
 *   • Frozen first column (student name) on horizontal scroll
 */

import { useState, useMemo, useEffect, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api } from '../api/client';
import { useAuth } from '../auth/AuthContext';
import type { BatchRow, AttendanceReport, AttendanceSummary, MemberPage } from '../api/types';
import Spinner from '../components/Spinner';
import fStyles from '../components/FormField.module.css';
import styles from './BatchTrackerPage.module.css';

// ─── Date helpers ─────────────────────────────────────────────────────────────
function isoDate(d: Date) { return d.toISOString().slice(0, 10); }
function today() { return isoDate(new Date()); }
function daysAgo(n: number) { return isoDate(new Date(Date.now() - n * 86_400_000)); }

function dateRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const cur = new Date(from);
  const end = new Date(to);
  while (cur <= end) { dates.push(isoDate(cur)); cur.setDate(cur.getDate() + 1); }
  return dates;
}

function fmtDate(iso: string) {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

function fmtDay(iso: string) {
  const d = new Date(iso + 'T00:00:00');
  return d.toLocaleDateString('en-IN', { weekday: 'short' });
}

function fmtTime(iso?: string | null) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata',
  }).format(new Date(iso));
}

// ─── Types built client-side from AttendanceReport ───────────────────────────
interface StudentRow {
  memberId: string;
  code: string;
  name: string;
  memberStatus: string | null;
  byDay: Map<string, AttendanceSummary>;  // day → record
  presentCount: number;
  partialCount: number;
  absentCount: number;
  pct: number;
}

function buildStudentRows(
  members: MemberPage | undefined,
  report: AttendanceReport | undefined,
  dates: string[],
): StudentRow[] {
  if (!members) return [];
  const byMember = new Map<string, Map<string, AttendanceSummary>>();
  for (const r of report?.rows ?? []) {
    if (!byMember.has(r.memberId)) byMember.set(r.memberId, new Map());
    byMember.get(r.memberId)!.set(r.day, r);
  }
  return members.items.map(m => {
    const dayMap = byMember.get(m.id) ?? new Map<string, AttendanceSummary>();
    let present = 0, partial = 0, absent = 0;
    // Attendance % comes from the server-computed daily percentages — the same
    // numbers the app and the attendance report show. Days with no record
    // (absent) contribute 0.
    let pctSum = 0;
    for (const d of dates) {
      const rec = dayMap.get(d);
      if (!rec) { absent++; continue; }
      if (rec.status === 'present') present++;
      else if (rec.status === 'partial') partial++;
      else absent++;
      pctSum += rec.percentage ?? 0;
    }
    const total = dates.length;
    const pct   = total > 0 ? Math.round(pctSum / total) : 0;
    return {
      memberId: m.id,
      code: m.code,
      name: `${m.firstName} ${m.lastName ?? ''}`.trim(),
      memberStatus: m.status ?? null,
      byDay: dayMap,
      presentCount: present,
      partialCount: partial,
      absentCount: absent,
      pct,
    };
  });
}

// ─── Cell rendering ───────────────────────────────────────────────────────────
function statusSymbol(status?: string) {
  if (status === 'present') return 'P';
  if (status === 'partial') return '½';
  return 'A';
}
function statusClass(status?: string) {
  if (status === 'present') return styles.cellP;
  if (status === 'partial') return styles.cellH;
  return styles.cellA;
}
function pctClass(pct: number) {
  if (pct >= 75) return styles.pctGood;
  if (pct >= 50) return styles.pctWarn;
  return styles.pctBad;
}

// ─── CSV export helpers ───────────────────────────────────────────────────────
function downloadCsv(filename: string, rows: string[][]) {
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
  const a   = document.createElement('a');
  a.href    = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function exportStatusTracker(batchName: string, studentRows: StudentRow[], dates: string[]) {
  const header = ['Code', 'Student', 'Status', ...dates.map(fmtDate), 'Present', 'Partial', 'Absent', 'Attendance %'];
  const rows   = studentRows.map(s => [
    s.code, s.name, s.memberStatus ?? 'active',
    ...dates.map(d => statusSymbol(s.byDay.get(d)?.status)),
    s.presentCount, s.partialCount, s.absentCount, `${s.pct}%`,
  ]);
  downloadCsv(`${batchName}-status-tracker-${today()}.csv`, [header, ...rows] as string[][]);
}

function exportPerformanceTracker(batchName: string, studentRows: StudentRow[], dates: string[]) {
  const header = ['Code', 'Student', 'Status', 'Total Days', 'Present', 'Partial', 'Absent', 'Attendance %', 'Grade'];
  const rows   = studentRows.map(s => [
    s.code, s.name, s.memberStatus ?? 'active',
    dates.length, s.presentCount, s.partialCount, s.absentCount, `${s.pct}%`,
    s.pct >= 75 ? 'Good' : s.pct >= 50 ? 'At Risk' : 'Critical',
  ]);
  downloadCsv(`${batchName}-performance-tracker-${today()}.csv`, [header, ...rows] as string[][]);
}

function exportSummary(batchName: string, studentRows: StudentRow[], dates: string[]) {
  const header = ['Date', 'Day', 'Present', 'Partial', 'Absent', 'Total', 'Attendance %'];
  const rows   = dates.map(d => {
    let p = 0, h = 0, a = 0;
    for (const s of studentRows) {
      const st = s.byDay.get(d)?.status;
      if (st === 'present') p++;
      else if (st === 'partial') h++;
      else a++;
    }
    const total = studentRows.length;
    const pct   = total > 0 ? Math.round(((p + h * 0.5) / total) * 100) : 0;
    return [d, fmtDay(d), p, h, a, total, `${pct}%`];
  });
  downloadCsv(`${batchName}-attendance-summary-${today()}.csv`, [header, ...rows] as string[][]);
}

// ─── Tabs ─────────────────────────────────────────────────────────────────────
type Tab = 'status' | 'performance' | 'summary';

const TABS: { id: Tab; label: string }[] = [
  { id: 'status',      label: 'Status Tracker'       },
  { id: 'performance', label: 'Performance Tracker'  },
  { id: 'summary',     label: 'Attendance Summary'   },
];

// ─── Main page ────────────────────────────────────────────────────────────────
export default function BatchTrackerPage() {
  const { user } = useAuth();
  const isAdmin  = user?.role === 'admin';

  const [batchId, setBatchId] = useState('');
  const [from,    setFrom]    = useState(daysAgo(30));
  const [to,      setTo]      = useState(today());
  const [tab,     setTab]     = useState<Tab>('status');
  const [tick,    setTick]    = useState(0);  // bump to force a refetch

  // Auto-refresh every 60 s
  useEffect(() => {
    const id = setInterval(() => setTick(t => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  // Batches — admins see all; trainers see only assigned
  const { data: allBatches = [] } = useQuery<BatchRow[]>({
    queryKey: ['batches'],
    queryFn: api.batches.list,
    enabled: isAdmin,
  });

  const visibleBatches = useMemo(() => {
    if (isAdmin) return allBatches;
    // Trainer: filter by their assignedBatchIds
    if (!user?.assignedBatchIds) return allBatches;
    return allBatches.filter(b => user.assignedBatchIds!.includes(b.id));
  }, [allBatches, isAdmin, user]);

  // If trainer and only one batch, auto-select it
  useEffect(() => {
    if (!batchId && visibleBatches.length === 1) setBatchId(visibleBatches[0].id);
  }, [visibleBatches, batchId]);

  const selectedBatch = visibleBatches.find(b => b.id === batchId) ?? null;

  // Members for the selected batch
  const { data: members, isLoading: membersLoading } = useQuery<MemberPage>({
    queryKey: ['batch-members', batchId],
    queryFn: () => api.batches.members(batchId, 1, 500),
    enabled: !!batchId,
  });

  // Attendance records — fetch ALL pages by using a large pageSize
  const { data: report, isLoading: reportLoading, dataUpdatedAt } = useQuery<AttendanceReport>({
    queryKey: ['attendance', batchId, from, to, tick],
    queryFn: () => api.attendance.report({ batchId, from, to, page: 1, pageSize: 2000 }),
    enabled: !!batchId,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });

  const dates       = useMemo(() => dateRange(from, to), [from, to]);
  const studentRows = useMemo(
    () => buildStudentRows(members, report, dates),
    [members, report, dates],
  );

  const isLoading = membersLoading || reportLoading;
  const lastRefresh = dataUpdatedAt
    ? new Intl.DateTimeFormat('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true }).format(dataUpdatedAt)
    : null;

  function handleDownload() {
    if (!selectedBatch) return;
    if (tab === 'status')      exportStatusTracker(selectedBatch.name, studentRows, dates);
    if (tab === 'performance') exportPerformanceTracker(selectedBatch.name, studentRows, dates);
    if (tab === 'summary')     exportSummary(selectedBatch.name, studentRows, dates);
  }

  return (
    <div className={styles.root}>
      {/* ── Header ─────────────────────────────────────────────────────── */}
      <div className={styles.header}>
        <div>
          <h1 className={styles.heading}>Batch Tracker</h1>
          <p className={styles.sub}>
            Live attendance spreadsheet
            {lastRefresh && <span className={styles.refreshNote}> · updated {lastRefresh}</span>}
          </p>
        </div>
        {selectedBatch && studentRows.length > 0 && (
          <button className={`${fStyles.btn} ${fStyles.btnPrimary}`} onClick={handleDownload}>
            <Download size={15} style={{ marginRight: 6 }} />Download CSV
          </button>
        )}
      </div>

      {/* ── Controls ───────────────────────────────────────────────────── */}
      <div className={styles.controls}>
        <div className={fStyles.field} style={{ minWidth: 220 }}>
          <label className={fStyles.label}>Batch</label>
          <select
            className={fStyles.select}
            value={batchId}
            onChange={e => setBatchId(e.target.value)}
          >
            <option value="">Select a batch…</option>
            {visibleBatches.map(b => (
              <option key={b.id} value={b.id}>{b.name} ({b.code})</option>
            ))}
          </select>
        </div>
        <div className={fStyles.field}>
          <label className={fStyles.label}>From</label>
          <input className={fStyles.input} type="date" value={from} onChange={e => setFrom(e.target.value)} />
        </div>
        <div className={fStyles.field}>
          <label className={fStyles.label}>To</label>
          <input className={fStyles.input} type="date" value={to} max={today()} onChange={e => setTo(e.target.value)} />
        </div>
        <div className={styles.quickBtns}>
          {[7, 15, 30, 60, 90].map(n => (
            <button
              key={n}
              className={`${styles.quickBtn} ${from === daysAgo(n) && to === today() ? styles.quickBtnActive : ''}`}
              onClick={() => { setFrom(daysAgo(n)); setTo(today()); }}
            >{n}d</button>
          ))}
        </div>
      </div>

      {!batchId && (
        <div className={styles.empty}>Select a batch to view the tracker.</div>
      )}

      {batchId && (
        <>
          {/* ── Tabs ──────────────────────────────────────────────────── */}
          <div className={styles.tabBar}>
            {TABS.map(t => (
              <button
                key={t.id}
                className={`${styles.tab} ${tab === t.id ? styles.tabActive : ''}`}
                onClick={() => setTab(t.id)}
              >{t.label}</button>
            ))}
            <div className={styles.tabSpacer} />
            {selectedBatch && (
              <span className={styles.batchChip}>
                {selectedBatch.name} · {selectedBatch.centerName}
              </span>
            )}
          </div>

          {isLoading ? (
            <div className={styles.loadingWrap}><Spinner size={28} /></div>
          ) : (
            <>
              {tab === 'status'      && <StatusTracker      rows={studentRows} dates={dates} />}
              {tab === 'performance' && <PerformanceTracker rows={studentRows} dates={dates} />}
              {tab === 'summary'     && <AttendanceSummary  rows={studentRows} dates={dates} />}
            </>
          )}
        </>
      )}
    </div>
  );
}

// ─── Status Tracker tab ───────────────────────────────────────────────────────
function StatusTracker({ rows, dates }: { rows: StudentRow[]; dates: string[] }) {
  const tableRef = useRef<HTMLDivElement>(null);

  if (rows.length === 0) return <div className={styles.empty}>No students found in this batch.</div>;

  return (
    <div className={styles.tableOuter} ref={tableRef}>
      <table className={styles.grid}>
        <thead>
          <tr>
            <th className={`${styles.th} ${styles.frozen}`}>#</th>
            <th className={`${styles.th} ${styles.frozenName}`}>Student</th>
            <th className={styles.th}>Code</th>
            {dates.map(d => (
              <th key={d} className={styles.thDate}>
                <div className={styles.dateDay}>{fmtDay(d)}</div>
                <div>{fmtDate(d)}</div>
              </th>
            ))}
            <th className={styles.th}>P</th>
            <th className={styles.th}>A</th>
            <th className={styles.th}>%</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((s, i) => (
            <tr key={s.memberId} className={s.memberStatus === 'dropout' ? styles.rowDropout : undefined}>
              <td className={`${styles.td} ${styles.frozen} ${styles.tdNum}`}>{i + 1}</td>
              <td className={`${styles.td} ${styles.frozenName}`}>
                <span className={styles.studentName}>{s.name}</span>
                {s.memberStatus && s.memberStatus !== 'active' && (
                  <span className={`${styles.statusChip} ${styles['chip_' + s.memberStatus]}`}>
                    {s.memberStatus}
                  </span>
                )}
              </td>
              <td className={`${styles.td} ${styles.mono}`}>{s.code}</td>
              {dates.map(d => {
                const rec = s.byDay.get(d);
                return (
                  <td
                    key={d}
                    className={`${styles.td} ${styles.cell} ${statusClass(rec?.status)}`}
                    title={rec ? `${fmtTime(rec.firstIn)} – ${fmtTime(rec.lastOut)} · ${rec.percentage ?? 0}%${rec.missingCheckout ? ' · no check-out' : ''}` : 'Absent / no record'}
                  >
                    {statusSymbol(rec?.status)}
                  </td>
                );
              })}
              <td className={`${styles.td} ${styles.tdCount}`}>{s.presentCount}</td>
              <td className={`${styles.td} ${styles.tdCount} ${styles.tdAbsent}`}>{s.absentCount}</td>
              <td className={`${styles.td} ${styles.tdPct} ${pctClass(s.pct)}`}>{s.pct}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ─── Performance Tracker tab ──────────────────────────────────────────────────
function PerformanceTracker({ rows, dates }: { rows: StudentRow[]; dates: string[] }) {
  const sorted = [...rows].sort((a, b) => b.pct - a.pct);

  if (sorted.length === 0) return <div className={styles.empty}>No students found in this batch.</div>;

  const avgPct = sorted.length > 0
    ? Math.round(sorted.reduce((s, r) => s + r.pct, 0) / sorted.length)
    : 0;

  return (
    <div>
      {/* Summary cards */}
      <div className={styles.perfCards}>
        <div className={styles.perfCard}>
          <div className={styles.perfCardVal}>{sorted.length}</div>
          <div className={styles.perfCardLbl}>Students</div>
        </div>
        <div className={styles.perfCard}>
          <div className={`${styles.perfCardVal} ${pctClass(avgPct)}`}>{avgPct}%</div>
          <div className={styles.perfCardLbl}>Avg attendance</div>
        </div>
        <div className={styles.perfCard}>
          <div className={`${styles.perfCardVal} ${styles.pctGood}`}>
            {sorted.filter(r => r.pct >= 75).length}
          </div>
          <div className={styles.perfCardLbl}>≥75% (good)</div>
        </div>
        <div className={styles.perfCard}>
          <div className={`${styles.perfCardVal} ${styles.pctWarn}`}>
            {sorted.filter(r => r.pct >= 50 && r.pct < 75).length}
          </div>
          <div className={styles.perfCardLbl}>50–74% (at risk)</div>
        </div>
        <div className={styles.perfCard}>
          <div className={`${styles.perfCardVal} ${styles.pctBad}`}>
            {sorted.filter(r => r.pct < 50).length}
          </div>
          <div className={styles.perfCardLbl}>&lt;50% (critical)</div>
        </div>
        <div className={styles.perfCard}>
          <div className={styles.perfCardVal}>{dates.length}</div>
          <div className={styles.perfCardLbl}>Days tracked</div>
        </div>
      </div>

      <div className={styles.tableOuter}>
        <table className={styles.perfTable}>
          <thead>
            <tr>
              <th className={styles.th}>#</th>
              <th className={styles.th}>Student</th>
              <th className={styles.th}>Code</th>
              <th className={styles.th}>Present</th>
              <th className={styles.th}>Partial</th>
              <th className={styles.th}>Absent</th>
              <th className={styles.th}>Total days</th>
              <th className={styles.th}>Attendance</th>
              <th className={styles.th}>Grade</th>
              <th className={styles.th}>Bar</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((s, i) => (
              <tr key={s.memberId}>
                <td className={styles.td}>{i + 1}</td>
                <td className={styles.td}>
                  <span className={styles.studentName}>{s.name}</span>
                  {s.memberStatus && s.memberStatus !== 'active' && (
                    <span className={`${styles.statusChip} ${styles['chip_' + s.memberStatus]}`}>
                      {s.memberStatus}
                    </span>
                  )}
                </td>
                <td className={`${styles.td} ${styles.mono}`}>{s.code}</td>
                <td className={`${styles.td} ${styles.tdCount}`}>{s.presentCount}</td>
                <td className={`${styles.td} ${styles.tdCount}`}>{s.partialCount}</td>
                <td className={`${styles.td} ${styles.tdCount} ${styles.tdAbsent}`}>{s.absentCount}</td>
                <td className={`${styles.td} ${styles.tdCount}`}>{dates.length}</td>
                <td className={`${styles.td} ${styles.tdPct} ${pctClass(s.pct)}`}>{s.pct}%</td>
                <td className={styles.td}>
                  <span className={`${styles.gradeChip} ${
                    s.pct >= 75 ? styles.gradeGood : s.pct >= 50 ? styles.gradeWarn : styles.gradeBad
                  }`}>
                    {s.pct >= 75 ? 'Good' : s.pct >= 50 ? 'At Risk' : 'Critical'}
                  </span>
                </td>
                <td className={styles.td}>
                  <div className={styles.barTrack}>
                    <div
                      className={styles.barFill}
                      style={{
                        width: `${s.pct}%`,
                        background: s.pct >= 75 ? 'var(--success)' : s.pct >= 50 ? 'var(--warning)' : 'var(--danger)',
                      }}
                    />
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ─── Attendance Summary tab ───────────────────────────────────────────────────
function AttendanceSummary({ rows, dates }: { rows: StudentRow[]; dates: string[] }) {
  if (rows.length === 0) return <div className={styles.empty}>No students found in this batch.</div>;

  const summaryRows = dates.map(d => {
    let p = 0, h = 0, a = 0, pctSum = 0;
    for (const s of rows) {
      const rec = s.byDay.get(d);
      if (!rec) { a++; continue; }
      if (rec.status === 'present') p++;
      else if (rec.status === 'partial') h++;
      else a++;
      pctSum += rec.percentage ?? 0;
    }
    const total = rows.length;
    // Per-day attendance % = average of the server-computed member percentages.
    const pct   = total > 0 ? Math.round(pctSum / total) : 0;
    return { d, p, h, a, total, pct };
  });

  return (
    <div className={styles.tableOuter}>
      <table className={styles.perfTable}>
        <thead>
          <tr>
            <th className={styles.th}>Date</th>
            <th className={styles.th}>Day</th>
            <th className={styles.th}>Present</th>
            <th className={styles.th}>Partial</th>
            <th className={styles.th}>Absent</th>
            <th className={styles.th}>Total</th>
            <th className={styles.th}>Attendance %</th>
            <th className={styles.th}>Bar</th>
          </tr>
        </thead>
        <tbody>
          {summaryRows.map(({ d, p, h, a, total, pct }) => (
            <tr key={d}>
              <td className={`${styles.td} ${styles.mono}`}>{d}</td>
              <td className={styles.td}>{fmtDay(d)}</td>
              <td className={`${styles.td} ${styles.tdCount}`}>{p}</td>
              <td className={`${styles.td} ${styles.tdCount}`}>{h}</td>
              <td className={`${styles.td} ${styles.tdCount} ${styles.tdAbsent}`}>{a}</td>
              <td className={`${styles.td} ${styles.tdCount}`}>{total}</td>
              <td className={`${styles.td} ${styles.tdPct} ${pctClass(pct)}`}>{pct}%</td>
              <td className={styles.td}>
                <div className={styles.barTrack}>
                  <div
                    className={styles.barFill}
                    style={{
                      width: `${pct}%`,
                      background: pct >= 75 ? 'var(--success)' : pct >= 50 ? 'var(--warning)' : 'var(--danger)',
                    }}
                  />
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
