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

  const isAdmin   = user.role === 'admin';
  const isTrainer = user.role === 'trainer';

  // Admin: access everything
  if (isAdmin) return <>{children}</>;

  // Trainer: access trainer-flagged routes only; redirect admin-only routes to /tracker
  if (isTrainer) {
    if (allowTrainer) return <>{children}</>;
    // Trainer hit an admin-only route — send them to the tracker
    return <Navigate to="/tracker" replace />;
  }

  // Unknown role — back to login
  return <Navigate to="/login" replace />;
}
