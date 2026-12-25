import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthContext';
import ProtectedRoute from './auth/ProtectedRoute';
import LoginPage from './auth/LoginPage';
import { AppShell } from './components/Layout';
import DashboardPage  from './pages/DashboardPage';
import TrainersPage   from './pages/TrainersPage';
import BatchesPage    from './pages/BatchesPage';
import AttendancePage from './pages/AttendancePage';
import SyncPage       from './pages/SyncPage';

const qc = new QueryClient({
  defaultOptions: { queries: { staleTime: 30_000, retry: 1 } },
});

export default function App() {
  return (
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <BrowserRouter>
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/" element={
              <ProtectedRoute>
                <AppShell />
              </ProtectedRoute>
            }>
              <Route index         element={<DashboardPage />}  />
              <Route path="trainers"   element={<TrainersPage />}   />
              <Route path="batches"    element={<BatchesPage />}    />
              <Route path="attendance" element={<AttendancePage />} />
              <Route path="sync"       element={<SyncPage />}       />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </BrowserRouter>
      </AuthProvider>
    </QueryClientProvider>
  );
}
