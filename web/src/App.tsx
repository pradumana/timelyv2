import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as Sentry from '@sentry/react';
import { AuthProvider, useAuth } from './auth/AuthContext';
import ProtectedRoute from './auth/ProtectedRoute';
import LoginPage from './auth/LoginPage';
import { AppShell } from './components/Layout';
import ErrorBoundary from './components/ErrorBoundary';
import DashboardPage    from './pages/DashboardPage';
import TrainersPage     from './pages/TrainersPage';
import BatchesPage      from './pages/BatchesPage';
import CentersPage      from './pages/CentersPage';
import AttendancePage   from './pages/AttendancePage';
import BatchTrackerPage from './pages/BatchTrackerPage';
import SyncPage         from './pages/SyncPage';
import { setSentryUser, clearSentryUser } from './lib/sentry';
import { useEffect } from 'react';

const qc = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

/** Sets Sentry user context whenever auth state changes. */
function SentryUserSync() {
  const { user } = useAuth();
  useEffect(() => {
    if (user) setSentryUser(user.id, user.role);
    else      clearSentryUser();
  }, [user]);
  return null;
}

export default function App() {
  return (
    <Sentry.ErrorBoundary
      fallback={({ error, resetError }) => (
        <div style={{ padding: 32, textAlign: 'center' }}>
          <h2>Something went wrong</h2>
          <p style={{ color: '#6b7280', marginBottom: 16 }}>{String((error as Error)?.message ?? '')}</p>
          <button onClick={resetError} style={{ padding: '8px 16px', cursor: 'pointer' }}>Try again</button>
        </div>
      )}
    >
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <SentryUserSync />
          <HashRouter>
            <Routes>
              <Route path="/login" element={<LoginPage />} />

              {/* Admin-only routes */}
              <Route path="/" element={
                <ProtectedRoute>
                  <AppShell />
                </ProtectedRoute>
              }>
                <Route index             element={<DashboardPage />}   />
                <Route path="trainers"   element={<TrainersPage />}    />
                <Route path="batches"    element={<BatchesPage />}     />
                <Route path="centers"    element={<CentersPage />}     />
                <Route path="attendance" element={<AttendancePage />}  />
                <Route path="sync"       element={<ErrorBoundary><SyncPage /></ErrorBoundary>}        />
                {/* Sentry test route — only rendered in dev builds */}
                {import.meta.env.DEV && (
                  <Route path="sentry-test" element={<SentryTestPage />} />
                )}
              </Route>

              {/* Tracker: accessible to both admin and trainer */}
              <Route path="/tracker" element={
                <ProtectedRoute allowTrainer>
                  <AppShell />
                </ProtectedRoute>
              }>
                <Route index element={<BatchTrackerPage />} />
              </Route>

              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </HashRouter>
        </AuthProvider>
      </QueryClientProvider>
    </Sentry.ErrorBoundary>
  );
}

/** Throws intentionally to verify Sentry DSN and ErrorBoundary. Dev only. */
function SentryTestPage(): never {
  throw new Error('Timely Dashboard: intentional Sentry test error — ignore in dev.');
}
