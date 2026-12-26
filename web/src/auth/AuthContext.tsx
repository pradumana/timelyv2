import { createContext, useContext, useState, useEffect, type ReactNode } from 'react';
import { api } from '../api/client';

export interface AuthUser {
  id: string;
  employeeCode: string;
  fullName: string;
  role: string;
  /** null = admin (no restriction); string[] = trainer's assigned batch IDs */
  assignedBatchIds: string[] | null;
}

interface AuthCtx {
  user: AuthUser | null;
  ready: boolean;
  login(code: string, password: string): Promise<void>;
  logout(): Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

function decodeUser(token: string): AuthUser | null {
  try {
    const part = token.split('.')[1];
    if (!part) return null;
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const json = atob(b64.padEnd(b64.length + (4 - b64.length % 4) % 4, '='));
    const c = JSON.parse(json) as Record<string, unknown>;
    return {
      id:               String(c.sub ?? c.userId ?? ''),
      employeeCode:     String(c.emp ?? ''),
      fullName:         String(c.name ?? c.emp ?? ''),
      role:             String(c.role ?? ''),
      assignedBatchIds: Array.isArray(c.batches) ? (c.batches as string[]) : null,
    };
  } catch { return null; }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user,  setUser]  = useState<AuthUser | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const token = localStorage.getItem('timely.admin.access');
    if (token) setUser(decodeUser(token));
    setReady(true);
  }, []);

  async function login(employeeCode: string, password: string) {
    const data = await api.auth.login({ employeeCode, password });
    localStorage.setItem('timely.admin.access',  data.accessToken);
    localStorage.setItem('timely.admin.refresh', data.refreshToken);
    const decoded = decodeUser(data.accessToken);
    if (!decoded) throw new Error('Server returned an invalid token. Contact support.');
    setUser(decoded);
  }

  async function logout() {
    const refresh = localStorage.getItem('timely.admin.refresh');
    if (refresh) await api.auth.logout(refresh).catch(() => {});
    localStorage.removeItem('timely.admin.access');
    localStorage.removeItem('timely.admin.refresh');
    setUser(null);
  }

  return <Ctx.Provider value={{ user, ready, login, logout }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth must be inside AuthProvider');
  return ctx;
}
