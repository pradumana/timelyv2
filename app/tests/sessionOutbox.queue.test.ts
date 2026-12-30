/**
 * Change 4 follow-up — app-side queue tests.
 * These run the REAL production modules (src/db/db.ts migrations, src/db/outbox.ts
 * helpers, src/sync/engine.ts drain) against a better-sqlite3-backed expo-sqlite
 * double, with the API client swapped for an in-memory recorder.
 */
import { openDb } from '../src/db/db';
import {
  enqueueSessionStart, dueSessionStartRows, markSessionStartFailed, markSessionStartTransientRetry,
  enqueueSessionEnd, dueSessionEndRows,
  markSessionEndFailed, isTransientSyncError, isAuthSyncError,
  recordSessionStart,
} from '../src/db/outbox';
import { drainOutbox } from '../src/sync/engine';
import { recorder } from './mocks/api-client';

const DAY = '2026-12-16';
const BATCH = 'batch-1';

async function sessionEndRow() {
  const rows = await dueSessionEndRows();
  return rows.find((r) => r.batch_id === BATCH) ?? null;
}
async function sessionStartRow() {
  const rows = await dueSessionStartRows();
  return rows.find((r) => r.batch_id === BATCH) ?? null;
}
async function rawEnd(): Promise<{ attempts: number; state: string; next_retry_at: number } | undefined> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ attempts: number; state: string; next_retry_at: number }>(
    `SELECT attempts, state, next_retry_at FROM session_end_outbox WHERE batch_id = ? AND ist_day = ?`,
    [BATCH, DAY],
  );
  return rows[0];
}
async function rawStart(): Promise<{ attempts: number; state: string } | undefined> {
  const db = await openDb();
  const rows = await db.getAllAsync<{ attempts: number; state: string }>(
    `SELECT attempts, state FROM session_start_outbox WHERE batch_id = ? AND ist_day = ?`,
    [BATCH, DAY],
  );
  return rows[0];
}

beforeEach(async () => {
  recorder.reset();
  // Fresh queue state per test: earlier tests mark rows 'synced', which makes
  // later ON CONFLICT DO NOTHING enqueues silently keep the synced row.
  const db = await openDb();
  await db.runAsync(`DELETE FROM session_start_outbox`, []);
  await db.runAsync(`DELETE FROM session_end_outbox`, []);
  await db.runAsync(`DELETE FROM attendance_outbox`, []);
  await db.runAsync(`DELETE FROM photo_queue`, []);
});

/** Force a queued session row's retry window open (simulates elapsed backoff). */
async function forceRetryDue(kind: 'start' | 'end') {
  const db = await openDb();
  const table = kind === 'start' ? 'session_start_outbox' : 'session_end_outbox';
  await db.runAsync(`UPDATE ${table} SET next_retry_at = 0`, []);
}

describe('session start outbox', () => {
  it('enqueueSessionStart is idempotent per batch/day', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T09:00:00.000Z'); // second tap same day
    const rows = await dueSessionStartRows();
    const mine = rows.filter((r) => r.batch_id === BATCH && r.ist_day === DAY);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.client_started_at).toBe('2026-12-16T03:28:00.000Z'); // first write wins
  });

  it('recordSessionStart also enqueues for offline delivery', async () => {
    await recordSessionStart(BATCH, DAY);
    const row = await sessionStartRow();
    expect(row).not.toBeNull();
    expect(row!.state).toBe('queued');
  });

  it('queued start drains with the stored device start time', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    const report = await drainOutbox();
    expect(recorder.startCalls).toHaveLength(1);
    expect(recorder.startCalls[0]!.clientStartedAt).toBe('2026-12-16T03:28:00.000Z');
    expect(report.sessionStartsUploaded).toBe(1);
    expect((await rawStart())!.state).toBe('synced');
  });

  it('transient (network) failures never increment attempts', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    const row = (await sessionStartRow())!;
    // Simulate 25 consecutive network failures.
    for (let i = 0; i < 25; i++) await markSessionStartTransientRetry(row);
    const after = await rawStart();
    expect(after!.state).toBe('failed');
    expect(after!.attempts).toBe(0); // never counted → can never quarantine
    expect(after!.state).not.toBe('quarantined');
  });

  it('non-transient failures do count and quarantine at 10', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    // Re-read the persisted attempts value each iteration — dueSessionStartRows()
    // stops returning a row once its retry window is in the future or it is
    // quarantined, so refresh a synthetic row from raw storage instead.
    for (let i = 1; i <= 10; i++) {
      const raw = (await rawStart())!;
      await markSessionStartFailed({
        batch_id: BATCH, ist_day: DAY, client_started_at: '',
        attempts: raw.attempts, next_retry_at: 0, state: raw.state,
      } as never);
    }
    expect((await rawStart())!.state).toBe('quarantined');
    expect((await rawStart())!.attempts).toBe(10);
  });
});

describe('session end outbox', () => {
  it('enqueueSessionEnd upserts and refreshes the device end time', async () => {
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:01:00.000Z');
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:05:00.000Z'); // re-tap after restart
    const rows = await dueSessionEndRows();
    const mine = rows.filter((r) => r.batch_id === BATCH && r.ist_day === DAY);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.ended_at_iso).toBe('2026-12-16T07:05:00.000Z'); // latest device time
    expect(mine[0]!.state).toBe('queued');
  });

  it('drain sends the stored device end time to endSession', async () => {
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:05:00.000Z');
    const report = await drainOutbox();
    expect(recorder.endCalls).toHaveLength(1);
    expect(recorder.endCalls[0]!.batchId).toBe(BATCH);
    expect(recorder.endCalls[0]!.istDay).toBe(DAY);
    expect(recorder.endCalls[0]!.clientEndedAt).toBe('2026-12-16T07:05:00.000Z');
    expect(report.sessionEndsUploaded).toBe(1);
    const after = await rawEnd();
    expect(after!.state).toBe('synced');
  });

  it('network failure during end drain never quarantines the row', async () => {
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:05:00.000Z');
    recorder.failEndWith = new Error('Network request failed'); // axios network error: no status
    const report = await drainOutbox();
    expect(report.sessionEndsUploaded).toBe(0);
    const after = await rawEnd();
    expect(after!.state).toBe('failed');
    expect(after!.attempts).toBe(0);
    expect(after!.state).not.toBe('quarantined');
    // Retry window opens again once the transient backoff has elapsed.
    recorder.failEndWith = null;
    await forceRetryDue('end');
    const report2 = await drainOutbox();
    expect(report2.sessionEndsUploaded).toBe(1);
    expect((await rawEnd())!.state).toBe('synced');
  });

  it('HTTP 4xx (non-auth) during end drain counts attempts', async () => {
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:05:00.000Z');
    recorder.failEndWith = Object.assign(new Error('Request failed with status code 404'), {
      response: { status: 404 },
    });
    await drainOutbox();
    const after = await rawEnd();
    expect(after!.attempts).toBe(1);
    expect(after!.state).toBe('failed');
  });

  it('start drain also delivers offline starts end-to-end', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    const report = await drainOutbox();
    expect(recorder.startCalls).toHaveLength(1);
    expect(recorder.startCalls[0]!.clientStartedAt).toBe('2026-12-16T03:28:00.000Z');
    expect(report.sessionStartsUploaded).toBe(1);
    expect((await rawStart())!.state).toBe('synced');
  });
  it('auth (401/403) failures never count toward quarantine and later succeed', async () => {
    await enqueueSessionEnd(BATCH, DAY, '2026-12-16T07:05:00.000Z');
    recorder.failEndWith = Object.assign(new Error('Request failed with status code 401'), {
      response: { status: 401 },
    });
    // Twelve consecutive auth failures — far beyond the 10-attempt quarantine
    // threshold — must leave the row retryable with attempts still at zero.
    for (let i = 0; i < 12; i++) await drainOutbox();
    let after = await rawEnd();
    expect(after!.state).toBe('failed');
    expect(after!.attempts).toBe(0);
    expect(after!.state).not.toBe('quarantined');
    // Token refresh succeeded (mock cleared) and retry window elapsed → delivered.
    recorder.failEndWith = null;
    await forceRetryDue('end');
    const report = await drainOutbox();
    expect(report.sessionEndsUploaded).toBe(1);
    after = await rawEnd();
    expect(after!.state).toBe('synced');
  });

  it('auth failures on queued starts never count toward quarantine either', async () => {
    await enqueueSessionStart(BATCH, DAY, '2026-12-16T03:28:00.000Z');
    recorder.failStartWith = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403 },
    });
    for (let i = 0; i < 12; i++) await drainOutbox();
    const after = await rawStart();
    expect(after!.state).toBe('failed');
    expect(after!.attempts).toBe(0);
    expect(after!.state).not.toBe('quarantined');
    recorder.failStartWith = null;
    await forceRetryDue('start');
    const report = await drainOutbox();
    expect(report.sessionStartsUploaded).toBe(1);
    expect((await rawStart())!.state).toBe('synced');
  });
});

describe('isTransientSyncError classification', () => {
  it('treats auth 401/403 as auth (not transient, never quarantining)', () => {
    expect(isAuthSyncError({ response: { status: 401 } })).toBe(true);
    expect(isAuthSyncError({ response: { status: 403 } })).toBe(true);
    expect(isAuthSyncError({ response: { status: 502 } })).toBe(false);
    expect(isAuthSyncError(new Error('net'))).toBe(false);
  });
  it('treats network-style errors, 5xx, 408 and 429 as transient', () => {
    expect(isTransientSyncError(new Error('timeout'))).toBe(true);
    expect(isTransientSyncError({ response: { status: 502 } })).toBe(true);
    expect(isTransientSyncError({ response: { status: 503 } })).toBe(true);
    expect(isTransientSyncError({ response: { status: 408 } })).toBe(true);
    expect(isTransientSyncError({ response: { status: 429 } })).toBe(true);
  });
  it('treats 4xx client errors as non-transient', () => {
    expect(isTransientSyncError({ response: { status: 403 } })).toBe(false);
    expect(isTransientSyncError({ response: { status: 404 } })).toBe(false);
  });
});
