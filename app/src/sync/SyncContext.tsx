/**
 * SyncContext — single, app-wide sync state.
 *
 * One provider mounted in the root layout owns everything sync-related:
 * pending count, drain state, and the one status message the user sees.
 * Screens no longer each ship their own "Sync now" button and toast; they
 * subscribe to this context and re-read local SQLite whenever `syncEpoch`
 * changes (any drain — manual tap, punch-triggered, foreground or
 * connectivity-triggered — bumps the epoch after the pending count moves).
 */
import {
  createContext, useCallback, useContext, useEffect, useRef, useState,
  type ReactNode,
} from 'react';
import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { pendingCount, quarantinedCount, resetBackoff, requeueRecoverableQuarantined } from '../db/outbox';
import { drainOutbox, type DrainReport } from './engine';

export type SyncState = 'idle' | 'syncing' | 'ok' | 'failed' | 'auth_error';

export interface SyncStatusValue {
  pending: number;
  /** Server-rejected (quarantined) events kept on device — never deleted. */
  quarantined: number;
  syncState: SyncState;
  lastMessage: string | null;
  online: boolean;
  /** True when the SyncBar is visible at the top of the screen (consuming insets.top). */
  syncBarVisible: boolean;
  /** Increments whenever the outbox pending count changes — screens re-read local data on change. */
  syncEpoch: number;
  triggerSync(): Promise<void>;
  refreshPending(): Promise<void>;
  /** Force a syncEpoch bump even when the pending count hasn't changed. Use after any local mark. */
  bumpEpoch(): void;
}

const SyncContext = createContext<SyncStatusValue | null>(null);

const MESSAGE_TTL_MS = 4_500;

function messageFor(report: DrainReport, pendingAfter: number): { text: string; state: SyncState } {
  if (report.authError) {
    return {
      text: pendingAfter > 0
        ? `${pendingAfter} mark${pendingAfter !== 1 ? 's' : ''} pending — sign-in issue, will retry`
        : 'Sign-in issue — will retry',
      state: 'auth_error',
    };
  }
  if (report.uploaded > 0 && report.failed === 0 && report.quarantined === 0) {
    return {
      text: pendingAfter > 0
        ? `Synced ${report.uploaded} · ${pendingAfter} mark${pendingAfter !== 1 ? 's' : ''} pending`
        : `Synced`,
      state: 'ok',
    };
  }
  if (report.uploaded > 0 && report.failed > 0) {
    return {
      text: `Synced ${report.uploaded}, ${report.failed} mark${report.failed !== 1 ? 's' : ''} failed — will retry`,
      state: 'failed',
    };
  }
  if (report.failed > 0) {
    return {
      text: `${report.failed} mark${report.failed !== 1 ? 's' : ''} failed — will retry automatically`,
      state: 'failed',
    };
  }
  if (pendingAfter > 0) {
    return {
      text: `${pendingAfter} mark${pendingAfter !== 1 ? 's' : ''} pending — will sync automatically`,
      state: 'idle',
    };
  }
  return { text: 'Synced', state: 'ok' };
}

export function SyncProvider({ children }: { children: ReactNode }) {
  const [pending,    setPending]    = useState(0);
  const [quarantined, setQuarantined] = useState(0);
  const [syncState,  setSyncState]  = useState<SyncState>('idle');
  const [lastMessage, setLastMessage] = useState<string | null>(null);
  const [online,     setOnline]     = useState(true);
  const [syncEpoch,  setSyncEpoch]  = useState(0);

  const pendingRef    = useRef(0);
  const drainingRef   = useRef(false);
  const messageTimer  = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashMessage = useCallback((text: string) => {
    setLastMessage(text);
    if (messageTimer.current) clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setLastMessage(null), MESSAGE_TTL_MS);
  }, []);

  const refreshPending = useCallback(async () => {
    const [n, q] = await Promise.all([pendingCount(), quarantinedCount()]);
    if (n !== pendingRef.current) {
      pendingRef.current = n;
      setPending(n);
      // Any change in the outbox — manual drain, punch enqueue, background
      // drain — signals screens to rebuild their local-data views.
      setSyncEpoch((e) => e + 1);
    }
    setQuarantined(q);
  }, []);

  /** Force a syncEpoch bump even if the pending count hasn't changed.
   *  Used by the session screen immediately after enqueuing a punch so the
   *  home tab rebuilds its present-count without waiting for the drain to
   *  change the pending count. */
  const bumpEpoch = useCallback(() => {
    setSyncEpoch((e) => e + 1);
  }, []);

  const triggerSync = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    setSyncState('syncing');
    try {
      // A4 recovery: requeue quarantined rows whose rejection was transient
      // (stale batch assignment) so this drain retries them with a fresh token.
      await requeueRecoverableQuarantined();
      // On manual tap, reset backoff on all failed rows so they are due immediately.
      // This makes "tap to sync" actually work even when rows are in exponential backoff.
      await resetBackoff();
      const report = await drainOutbox();
      await refreshPending();
      const { text, state } = messageFor(report, pendingRef.current);
      setSyncState(state);
      flashMessage(text);
    } catch {
      setSyncState('failed');
      flashMessage('Sync error — will retry automatically');
    } finally {
      drainingRef.current = false;
    }
  }, [flashMessage, refreshPending]);

  // Initial count + light polling — only while the app is foregrounded.
  useEffect(() => { void refreshPending(); }, [refreshPending]);
  useEffect(() => {
    let id: ReturnType<typeof setInterval> | null = null;

    const start = () => { id = setInterval(() => { void refreshPending(); }, 15_000); };
    const stop  = () => { if (id !== null) { clearInterval(id); id = null; } };

    start();
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'active') { start(); void refreshPending(); }
      else stop();
    });
    return () => { stop(); sub.remove(); };
  }, [refreshPending]);

  useEffect(() => {
    const onNet = NetInfo.addEventListener((s) => {
      const reachable = s.isConnected === true && s.isInternetReachable !== false;
      setOnline((prev) => {
        if (prev && !reachable) return false;
        return reachable;
      });
      // When connectivity is restored, refresh the pending count so the SyncBar
      // and home tab update immediately (the scheduler's drain will bump syncEpoch).
      if (reachable) void refreshPending();
    });
    return () => { onNet(); };
  }, [refreshPending]);

  return (
    <SyncContext.Provider
      value={{ pending, quarantined, syncState, lastMessage, online,
               syncBarVisible: !online || syncState === 'syncing' || pending > 0 || quarantined > 0 || !!lastMessage,
               syncEpoch, triggerSync, refreshPending, bumpEpoch }}
    >
      {children}
    </SyncContext.Provider>
  );
}

export function useSyncStatus(): SyncStatusValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSyncStatus must be used inside <SyncProvider>');
  return ctx;
}