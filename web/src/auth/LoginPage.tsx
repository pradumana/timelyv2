import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from './AuthContext';
import styles from './LoginPage.module.css';

export default function LoginPage() {
  const { login } = useAuth();
  const nav = useNavigate();
  const [code,     setCode]     = useState('');
  const [password, setPassword] = useState('');
  const [error,    setError]    = useState('');
  const [busy,     setBusy]     = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await login(code.trim(), password);
      // Read role from the token that was just stored
      const token = localStorage.getItem('timely.admin.access');
      let role = 'admin';
      if (token) {
        try {
          const payload = token.split('.')[1];
          // Proper base64url → base64 conversion
          const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
          const padded  = base64.padEnd(base64.length + (4 - base64.length % 4) % 4, '=');
          role = JSON.parse(atob(padded)).role ?? 'admin';
        } catch { /* keep default */ }
      }
      nav(role === 'trainer' ? '/tracker' : '/', { replace: true });
    } catch (err: unknown) {
      let msg = 'Sign-in failed — could not reach the server. Check your connection.';

      if (err instanceof Error) {
        const axiosErr = err as { response?: { status?: number; data?: { message?: string; title?: string } }; message?: string; code?: string };

        if (axiosErr.response?.status === 401) {
          msg = 'Incorrect employee code or password.';
        } else if (axiosErr.response?.status === 429) {
          msg = 'Too many failed attempts. Wait 15 minutes and try again.';
        } else if (axiosErr.response?.data?.message) {
          msg = axiosErr.response.data.message;
        } else if (axiosErr.code === 'ERR_NETWORK' || axiosErr.code === 'ECONNABORTED') {
          msg = 'Cannot reach the server — check your connection or try again.';
        } else if (axiosErr.response?.status && axiosErr.response.status >= 500) {
          msg = `Server error (${axiosErr.response.status}). Try again shortly.`;
        } else if (err.message && err.message.trim() !== '') {
          msg = err.message;
        }
      }

      setError(msg);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={styles.root}>
      <div className={styles.card}>
        <div className={styles.logo}>T</div>
        <h1 className={styles.title}>Timely Admin</h1>
        <p className={styles.subtitle}>Sign in to manage your organisation</p>
        <form onSubmit={submit} className={styles.form}>
          <label className={styles.label}>
            Employee code
            <input
              className={styles.input}
              value={code}
              onChange={e => setCode(e.target.value)}
              autoCapitalize="characters"
              autoComplete="username"
              required
              disabled={busy}
            />
          </label>
          <label className={styles.label}>
            Password
            <input
              className={styles.input}
              type="password"
              value={password}
              onChange={e => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              disabled={busy}
            />
          </label>
          {error && <p className={styles.error}>{error}</p>}
          <button className={styles.btn} disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>

        <div className={styles.hint}>
          <p><strong>Admin:</strong> ADMIN01 / Admin#12345</p>
          <p><strong>Trainer:</strong> TRAINER01 / Praduman@94</p>
        </div>
      </div>
    </div>
  );
}
