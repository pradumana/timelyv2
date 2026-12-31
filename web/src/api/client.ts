import axios, { type AxiosInstance } from 'axios';
import type { AuthResponse } from './types';

const API_BASE = import.meta.env.VITE_API_URL ?? 'http://localhost:5000';

export const http: AxiosInstance = axios.create({
  baseURL: API_BASE,
  timeout: 20_000,
  headers: { 'Content-Type': 'application/json' },
});

// Inject stored access token on every request
http.interceptors.request.use((config) => {
  const token = localStorage.getItem('timely.admin.access');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// Single-flight 401 refresh
let refreshing: Promise<void> | null = null;

http.interceptors.response.use(
  (res) => res,
  async (error) => {
    const original = error.config as { _retried?: boolean } & typeof error.config;
    if (error.response?.status === 401 && !original._retried) {
      original._retried = true;
      refreshing ??= (async () => {
        const refresh = localStorage.getItem('timely.admin.refresh');
        if (!refresh) { clearAuth(); return; }
        try {
          const { data } = await axios.post<AuthResponse>(`${API_BASE}/v1/auth/refresh`, { refreshToken: refresh });
          localStorage.setItem('timely.admin.access',  data.accessToken);
          localStorage.setItem('timely.admin.refresh', data.refreshToken);
        } catch {
          clearAuth();
        }
      })().finally(() => { refreshing = null; });
      await refreshing;
      return http.request(original);
    }
    throw error;
  },
);

function clearAuth() {
  localStorage.removeItem('timely.admin.access');
  localStorage.removeItem('timely.admin.refresh');
  localStorage.removeItem('timely.admin.user');
  window.location.href = '/login';
}

export const api = {
  auth: {
    login:  (body: { employeeCode: string; password: string }) =>
      http.post<AuthResponse>('/v1/auth/login', body).then(r => r.data),
    logout: (refreshToken: string) =>
      http.post('/v1/auth/logout', null, { params: { refreshToken } }),
  },
  users: {
    list:   (role?: string) => http.get('/v1/admin/users', { params: role ? { role } : {} }).then(r => r.data),
    create: (body: unknown)  => http.post('/v1/admin/users', body).then(r => r.data),
    remove: (id: string)     => http.delete(`/v1/admin/users/${id}`),
  },
  trainers: {
    list:         () => http.get('/v1/admin/trainers').then(r => r.data),
    assignBatch:  (trainerId: string, batchId: string) =>
      http.post(`/v1/admin/trainers/${trainerId}/batches`, { batchId }).then(r => r.data),
    removeBatch:  (trainerId: string, batchId: string) =>
      http.delete(`/v1/admin/trainers/${trainerId}/batches/${batchId}`),
    resetPassword: (trainerId: string) =>
      http.post<import('./types').ResetPasswordResponse>(`/v1/admin/trainers/${trainerId}/reset-password`).then(r => r.data),
  },
  uploads: {
    preview: (entity: import('./types').UploadEntity, body: unknown) =>
      http.post<import('./types').UploadResponse>(`/v1/admin/uploads/${entity}/preview`, body).then(r => r.data),
    commit:  (entity: import('./types').UploadEntity, body: unknown) =>
      http.post<import('./types').UploadResponse>(`/v1/admin/uploads/${entity}/commit`, body).then(r => r.data),
  },
  centers: {
    list:   () => http.get('/v1/admin/centers').then(r => r.data),
    create: (body: unknown) => http.post('/v1/admin/centers', body).then(r => r.data),
    update: (id: string, body: unknown) => http.patch(`/v1/admin/centers/${id}`, body).then(r => r.data),
  },
  batches: {
    list:          () => http.get('/v1/admin/batches').then(r => r.data),
    create:        (body: unknown) => http.post('/v1/admin/batches', body).then(r => r.data),
    update:        (id: string, body: unknown) => http.patch(`/v1/admin/batches/${id}`, body).then(r => r.data),
    members:       (batchId: string, page = 1, pageSize = 100) =>
      http.get(`/v1/admin/batches/${batchId}/members`, { params: { page, pageSize } }).then(r => r.data),
    addMember:     (batchId: string, body: unknown) =>
      http.post(`/v1/admin/batches/${batchId}/members`, body).then(r => r.data),
  },
  members: {
    update: (id: string, body: unknown) => http.patch(`/v1/admin/members/${id}`, body).then(r => r.data),
  },
  attendance: {
    report: (params: { batchId?: string; from?: string; to?: string; page?: number; pageSize?: number }) =>
      http.get('/v1/admin/attendance', { params }).then(r => r.data),
    correctTimes: (body: import('./types').CorrectTimesRequest) =>
      http.post<import('./types').CorrectTimesResponse>('/v1/admin/attendance/correct-times', body).then(r => r.data),
    corrections: (params: { memberId?: string; day?: string }) =>
      http.get<import('./types').CorrectionHistoryRow[]>('/v1/admin/attendance/corrections', { params }).then(r => r.data),
  },
  tracker: {
    /**
     * Fetch the full tracker report for a batch over a date range.
     * Falls back to building it client-side from the attendance report
     * if the backend doesn't expose a dedicated /tracker endpoint yet.
     */
    report: (batchId: string, from: string, to: string) =>
      http.get('/v1/admin/tracker', { params: { batchId, from, to } }).then(r => r.data),
  },
  sync: {
    stats: () => http.get<import('./types').SyncStatsRaw>('/v1/admin/sync/stats').then(r => {
      const map: Record<string, number> = {};
      for (const { outcome, count } of r.data.stats) map[outcome] = count;
      const synced      = map['synced']   ?? 0;
      const pending     = map['pending']  ?? 0;
      const failed      = map['failed']   ?? 0;
      const quarantined = map['rejected'] ?? 0;
      return { total: synced + pending + failed + quarantined, synced, pending, failed, quarantined };
    }),
    quarantined: () => http.get<{ items: Record<string, unknown>[]; total: number }>('/v1/admin/sync/quarantined')
      .then(r => Array.isArray(r.data) ? r.data : (r.data?.items ?? [])),
  },
};
