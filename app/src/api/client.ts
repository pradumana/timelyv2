import axios, { AxiosError, type AxiosInstance } from 'axios';
import type {
  AuthResponse, BatchResponse, DayRow, LoginRequest, ReferenceResponse,
} from './types';
import { API_BASE_URL } from './config';
import { session } from '../auth/session';

export interface PresignResponse { uploadUrl: string; objectKey: string }

const http: AxiosInstance = axios.create({
  baseURL: API_BASE_URL,
  timeout: 20_000, // explicit client timeout — legacy app shipped without one
  headers: { 'Content-Type': 'application/json' },
});

// Single refresh queue: parallel 401s share one rotation round-trip.
let refreshing: Promise<void> | null = null;

http.interceptors.request.use((config) => {
  const token = session.accessToken;
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

http.interceptors.response.use(
  (res) => res,
  async (error: AxiosError) => {
    const original = error.config;
    if (error.response?.status === 401 && original && !(original as { _retried?: boolean })._retried) {
      (original as { _retried?: boolean })._retried = true;
      refreshing ??= session.rotateRefreshToken().finally(() => { refreshing = null; });
      await refreshing;
      return http.request(original);
    }
    throw error;
  },
);

export const api = {
  async login(req: LoginRequest): Promise<AuthResponse> {
    const { data } = await http.post<AuthResponse>('/v1/auth/login', req);
    return data;
  },
  async logout(refreshToken: string): Promise<void> {
    await http.post('/v1/auth/logout', null, { params: { refreshToken } });
  },
  async reference(since?: string, afterId?: string, batchId?: string): Promise<ReferenceResponse> {
    const params: Record<string, string> = {};
    if (since)   params.since   = since;
    if (afterId) params.afterId = afterId;
    if (batchId) params.batchId = batchId;
    const { data } = await http.get<ReferenceResponse>('/v1/sync/reference', {
      params: Object.keys(params).length ? params : undefined,
    });
    return data;
  },
  async attendanceBatch(events: unknown[]): Promise<BatchResponse> {
    const { data } = await http.post<BatchResponse>('/v1/attendance/events:batch', { events });
    return data;
  },
  async days(batchId: string, from: string, to: string): Promise<DayRow[]> {
    const { data } = await http.get<DayRow[]>('/v1/attendance/days', { params: { batchId, from, to } });
    return data;
  },
  async presignPhoto(eventId: string, contentType = 'image/jpeg'): Promise<PresignResponse> {
    const { data } = await http.post<PresignResponse>('/v1/photos/presign', { eventId, contentType });
    return data;
  },
  async confirmPhoto(eventId: string, objectKey: string): Promise<void> {
    await http.post('/v1/photos/confirm', { eventId, objectKey });
  },
  async registerDeviceToken(token: string, platform: 'ios' | 'android'): Promise<void> {
    await http.post('/v1/push/device-tokens', { token, platform });
  },
};
