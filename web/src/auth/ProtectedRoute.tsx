import { Navigate } from 'react-router-dom';
import { useAuth } from './AuthContext';

export default function ProtectedRoute({
  children,
  allowTrainer = false,
}: {
  children: React.ReactNode;
  allowTrainer?: boolean;
}) {
  const { user, ready } = useAuth();
  if (!ready) return null;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== 'admin' && !(allowTrainer && user.role === 'trainer')) {
    return <Navigate to="/login" replace />;
  }
  return <>{children}</>;
}
