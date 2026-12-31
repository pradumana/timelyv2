// DTOs mirroring backend/src/Timely.Api/Admin/AdminEndpoints.cs

export interface LoginRequest { employeeCode: string; password: string }
export interface AuthResponse { accessToken: string; refreshToken: string; accessTokenExpiresAt: string }

export interface UserSummary { id: string; employeeCode: string; fullName: string; role: string; createdAt: string }
export interface CreateUserRequest { employeeCode: string; fullName: string; role: string; password: string }

export interface BatchRef { id: string; code: string; name: string }
export interface TrainerSummary { id: string; employeeCode: string; fullName: string; createdAt: string; assignedBatches: BatchRef[] }

export interface CenterDto { id: string; code: string; name: string; latitude?: number; longitude?: number; geofenceRadiusMeters?: number }
export interface CreateCenterRequest { code: string; name: string; latitude?: number; longitude?: number; geofenceRadiusMeters?: number }

export interface BatchRow {
  id: string; code: string; name: string; centerId: string;
  centerCode: string; centerName: string;
  startsOn: string; endsOn?: string | null;
  memberCount: number; trainerCount: number; updatedAt: string;
  scheduledStartTime?: string | null;
  scheduledEndTime?: string | null;
}
export interface CreateBatchRequest { code: string; name: string; centerId: string; startsOn: string; endsOn?: string; scheduledStartTime?: string; scheduledEndTime?: string }

export interface MemberRow { id: string; code: string; firstName: string; lastName?: string | null; status?: string | null; batchId: string; updatedAt: string }
export interface MemberPage { items: MemberRow[]; page: number; pageSize: number; total: number }
export interface CreateMemberRequest { code: string; firstName: string; lastName?: string; status?: string }

export interface AttendanceSummary {
  memberId: string; memberCode: string; firstName: string; lastName?: string | null;
  day: string; status: string; firstIn?: string | null; lastOut?: string | null;
  /** Server-computed attendance percentage for the day (0–100). Absent days report 0. */
  percentage?: number;
  lateMinutes?: number;
  earlyLeaveMinutes?: number;
  countedMinutes?: number;
  missingCheckout?: boolean;
  scheduledStartUtc?: string | null;
  scheduledEndUtc?: string | null;
}
export interface AttendanceReport { rows: AttendanceSummary[]; page: number; pageSize: number; total: number }

export interface CorrectTimesRequest {
  memberId: string; day: string;
  firstIn?: string | null; lastOut?: string | null; reason?: string | null;
}
export interface CorrectTimesResponse {
  memberId: string; day: string; status: string;
  percentage: number; lateMinutes: number; earlyLeaveMinutes: number;
  countedMinutes: number; missingCheckout: boolean;
}
export interface CorrectionHistoryRow {
  memberId: string; day: string; actorUserId: string;
  oldFirstIn?: string | null; newFirstIn?: string | null;
  oldLastOut?: string | null; newLastOut?: string | null;
  oldPercentage: number; newPercentage: number; reason?: string | null; createdAt: string;
}

// Raw shape returned by the backend
export interface SyncStatsRaw { period: string; stats: { outcome: string; count: number }[] }
// Derived shape used in the dashboard
export interface SyncStats { total: number; synced: number; pending: number; failed: number; quarantined: number }

// ── Batch Tracker ─────────────────────────────────────────────────────────────
export interface TrackerCell {
  day: string;
  status: 'present' | 'absent' | 'partial' | 'holiday' | 'future';
  firstIn?: string | null;
  lastOut?: string | null;
}
export interface TrackerMemberRow {
  memberId: string;
  memberCode: string;
  firstName: string;
  lastName?: string | null;
  memberStatus: string | null;
  totalDays: number;
  presentDays: number;
  attendancePct: number;
  cells: TrackerCell[];  // one per date in the range, ordered ascending
}
export interface BatchTrackerReport {
  batchId: string;
  batchCode: string;
  batchName: string;
  centerName: string;
  from: string;
  to: string;
  dates: string[];         // ISO date strings for the columns
  members: TrackerMemberRow[];
  generatedAt: string;
}

// ── Excel upload ──────────────────────────────────────────────────────────────
export type UploadEntity = 'trainers' | 'batches' | 'students';
export type UploadStatus = 'new' | 'updated' | 'skipped' | 'error';

export interface UploadResultRow {
  rowNumber: number;
  key: string;
  label: string;
  status: UploadStatus;
  note?: string | null;
  /** Present only on trainer commits, only for created rows, only once. */
  tempPassword?: string | null;
}
export interface UploadResponse { results: UploadResultRow[] }

export interface UploadTrainerRow { rowNumber: number; employeeCode: string; fullName: string; batchCodes?: string[] | null }
export interface UploadBatchRow {
  rowNumber: number; batchCode: string; batchName: string; centerCode: string;
  startsOn?: string | null; endsOn?: string | null;
  scheduledStartTime?: string | null; scheduledEndTime?: string | null;
  trainerCodes?: string[] | null;
}
export interface UploadStudentRow { rowNumber: number; name: string; afid: string; batchCode: string }
export type UploadRequestBody =
  | { rows: UploadTrainerRow[] }
  | { rows: UploadBatchRow[] }
  | { rows: UploadStudentRow[] };

export interface ResetPasswordResponse { employeeCode: string; fullName: string; tempPassword: string }

