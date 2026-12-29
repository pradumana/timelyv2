import { AppState, type AppStateStatus } from 'react-native';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import BackgroundTask from 'expo-background-task';
import * as TaskManager from 'expo-task-manager';
import { drainOutbox } from './engine';
import { fullSync } from './reference';

// Throttle background reference refresh to once per 5 minutes so
// foreground transitions don't hammer the server.
const FOREGROUND_REFRESH_INTERVAL_MS = 5 * 60_000;
let lastForegroundRefresh = 0;

export const SYNC_TASK_NAME = 'timely-outbox-drain-v2';

let registered = false;
let listenerAdded = false;

// ── Within-session retry ─────────────────────────────────────────────────────
// When a drain reports failures (network blip), we schedule a retry in this
// same JS session. The delay ladder: 5 s → 15 s → 60 s, then stop (the
// foreground/connectivity listeners will pick it up after that).
const RETRY_DELAYS_MS = [5_000, 15_000, 60_000];
let retryHandle: ReturnType<typeof setTimeout> | null = null;
let retryStep = 0;

function scheduleRetry(): void {
  if (retryHandle !== null) return; // already scheduled
  if (retryStep >= RETRY_DELAYS_MS.length) return; // give up — listeners will handle it
  const delay = RETRY_DELAYS_MS[retryStep++]!;
  retryHandle = setTimeout(() => {
    retryHandle = null;
    void drainOutbox('app_foreground').then((r) => {
      if (r.failed > 0) scheduleRetry(); // keep retrying while failures persist
      else retryStep = 0;               // success — reset ladder for next time
    }).catch(() => scheduleRetry());
  }, delay);
}

function cancelRetry(): void {
  if (retryHandle !== null) { clearTimeout(retryHandle); retryHandle = null; }
  retryStep = 0;
}

// ── Listeners ────────────────────────────────────────────────────────────────

function addListeners(): void {
  if (listenerAdded) return;
  listenerAdded = true;

  // 1. Drain immediately on every foreground transition.
  AppState.addEventListener('change', onAppState);

  // 2. Drain immediately when connectivity is restored.
  //    This is the critical path: trainer offline all morning, walks to
  //    reception area with wifi → events upload within seconds, not hours.
  NetInfo.addEventListener(onNetInfo);

  // 3. Foreground hourly safety net for OEMs that throttle background tasks.
  setInterval(() => {
    void drainOutbox('app_foreground').catch(() => undefined);
  }, 60 * 60_000);
}

function onAppState(status: AppStateStatus): void {
  if (status === 'active') {
    cancelRetry();
    void drainWithRetry('app_foreground');

    // Also run a background reference refresh (members + attendance + session state)
    // so Device B sees Phone A's data when it resumes, without manual pull-to-refresh.
    // Throttled to once per 5 minutes so rapid app switches don't pile up requests.
    const now = Date.now();
    if (now - lastForegroundRefresh > FOREGROUND_REFRESH_INTERVAL_MS) {
      lastForegroundRefresh = now;
      void fullSync().catch(() => undefined);
    }
  }
}

function onNetInfo(state: NetInfoState): void {
  // isInternetReachable is null when the status is unknown — don't trigger.
  if (state.isConnected && state.isInternetReachable === true) {
    cancelRetry();
    void drainWithRetry('app_foreground');
  }
}

async function drainWithRetry(source: Parameters<typeof drainOutbox>[0]): Promise<void> {
  try {
    const r = await drainOutbox(source);
    if (r.failed > 0) scheduleRetry();
    else retryStep = 0;
  } catch {
    scheduleRetry();
  }
}

// ── Registration ─────────────────────────────────────────────────────────────

export async function ensureSchedulerRegistered(): Promise<void> {
  if (registered) return;

  // Headless drain — runs under Android WorkManager / iOS BGTaskScheduler.
  // Correctness never depends on it; the foreground + connectivity listeners
  // are the reliable path. The background task just covers the case where the
  // trainer leaves the app open but the phone sits idle overnight.
  if (!TaskManager.isTaskDefined(SYNC_TASK_NAME)) {
    TaskManager.defineTask(SYNC_TASK_NAME, async () => {
      try {
        await drainOutbox('background_fetch');
        return BackgroundTask.BackgroundTaskResult.Success;
      } catch {
        return BackgroundTask.BackgroundTaskResult.Failed;
      }
    });
  }

  try {
    await BackgroundTask.registerTaskAsync(SYNC_TASK_NAME, {
      minimumInterval: 60 * 60, // 1 hour — OS floor is 15 min; we request hourly
    });
    registered = true;
  } catch {
    // Some OEMs deny background task registration — never crash the app.
  }

  addListeners();
}

export async function unregisterScheduler(): Promise<void> {
  try { await BackgroundTask.unregisterTaskAsync(SYNC_TASK_NAME); } catch { /* ignore */ }
  registered = false;
}
