// API contract mirrors backend/src/Timely.Api DTOs (OpenAPI generation planned in CI).

export type Role = 'trainer' | 'admin' | 'member';

/** All known member lifecycle states. The field may be null for legacy rows. */
export type MemberStatus = 'active' | 'dropout' | 'transferred' | 'completed' | null;

export interface LoginRequest { employeeCode: string; password: string }
export interface AuthResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  refreshToken: string;
  /** True while the stored password is an admin-issued temporary one. */
  mustChangePassword?: boolean;
}
export interface SessionUser {
  userId: string;
  tenantId: string;
  role: Role;
  employeeCode: string;
  fullName?: string | null;
  /** Batch IDs this trainer is assigned to. Empty array = no assignment. Null = not a trainer (no restriction). */
  assignedBatchIds: string[] | null;
  /** True until the trainer replaces a temporary password. */
  mustChangePassword?: boolean;
}

export interface CenterDto { id: string; code: string; name: string; latitude?: number; longitude?: number; geofenceRadiusMeters?: number; updatedAt: string }
export interface BatchDto { id: string; code: string; name: string; centerId: string; startsOn: string; endsOn?: string | null; updatedAt: string; scheduledStartTime?: string | null; scheduledEndTime?: string | null }
export interface MemberDto {
  id: string;
  code: string;
  firstName: string;
  lastName?: string | null;
  batchId: string;
  /** active | dropout | transferred | completed — may be null for legacy rows */
  status: MemberStatus;
  /** Attendance percentage from CMIS — null until CMIS integration is live */
  attendancePercentage?: number | null;
  updatedAt: string;
}
export interface ReferenceResponse {
  centers: CenterDto[];
  batches: BatchDto[];
  members: MemberDto[];
  cursor: string;
  nextAfterId?: string | null;
  hasMore: boolean;
  deletedMemberIds?: string[] | null;
}

export type PunchKind = 'punch_in' | 'punch_out';
export type EventSource = 'app_foreground' | 'headless_sync' | 'background_fetch' | 'web';

export interface AttendanceEventIn {
  id: string;
  idempotencyKey: string;
  kind: PunchKind;
  clientTimestamp: string;
  memberId?: string | null;
  batchId?: string | null;
  centerId?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  gpsAccuracyMeters?: number | null;
  photoObjectKey?: string | null;
  reason?: string | null;
  source: EventSource;
  attempt: number;
}

export interface EventAck { id: string; idempotencyKey: string; outcome: 'accepted' | 'duplicate' | 'rejected'; serverTimestamp: string; reason?: string | null }
export interface BatchResponse { results: EventAck[] }

export interface DayRow {
  memberId: string;
  day: string;
  firstIn?: string | null;
  lastOut?: string | null;
  /** present | partial | absent */
  attendanceStatus: string;
  /** member lifecycle status at query time */
  memberStatus: MemberStatus;
  /** Device clock timestamp of the earliest punch_in — same value the trainer saw. */
  clientFirstIn?: string | null;
  /** Server-computed attendance percentage for the day (0–100). Absent days report 0. */
  percentage?: number;
  /** Whole minutes late after the 15-minute grace window. */
  lateMinutes?: number;
  /** Whole minutes the student left before the scheduled class end. */
  earlyLeaveMinutes?: number;
  /** Scheduled − late − early leave, clamped to 0..scheduled. */
  countedMinutes?: number;
  /** True when the student has an In mark but no Out mark — full till end, flagged for admin. */
  missingCheckout?: boolean;
  /** Scheduled class start used for the day's computation (UTC), null when no timetable. */
  scheduledStartUtc?: string | null;
  /** Scheduled class end used for the day's computation (UTC), null when no timetable. */
  scheduledEndUtc?: string | null;
}
