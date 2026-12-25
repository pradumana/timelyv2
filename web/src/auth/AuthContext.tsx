import { createContext, useContext, useState, useEffect, type ReactNode } from 'react';
import { api } from '../api/client';

interface AuthUser { employeeCode: string; fullName: string; role: string }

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
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/') + '==');
    const c = JSON.parse(json) as Record<string, string>;
    return { employeeCode: c.emp ?? '', fullName: c.name ?? c.emp ?? '', role: c.role ?? '' };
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
    setUser(decodeUser(data.accessToken));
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
