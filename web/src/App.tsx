import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthContext';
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

const qc = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

export default function App() {
  return (
    <QueryClientProvider client={qc}>
      <AuthProvider>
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
  );
}
