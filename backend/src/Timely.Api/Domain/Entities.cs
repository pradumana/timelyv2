namespace Timely.Api.Domain;

/// <summary>Organization envelope. Every business row carries TenantId.</summary>
public sealed class Tenant
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public required string Name { get; set; }
}

public sealed class User
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public Tenant? Tenant { get; set; }
    public required string EmployeeCode { get; set; }
    public required string FullName { get; set; }
    /// <summary>trainer | admin | member</summary>
    public required string Role { get; set; }
    public required string PasswordHash { get; set; }
    /// <summary>True when the current password is an admin-issued temporary one.
    /// Login/refresh responses surface it so clients force a change screen, and
    /// the access token carries a "pwdchg" claim that blocks attendance writes.</summary>
    public bool MustChangePassword { get; set; }
    public DateTime CreatedAt { get; set; }
    public DateTime UpdatedAt { get; set; }
}

public sealed class RefreshToken
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public Guid UserId { get; set; }
    public required string TokenHash { get; set; }
    public DateTime ExpiresAt { get; set; }
    public DateTime CreatedAt { get; set; }
    public bool Revoked { get; set; }
}

public sealed class Center
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public required string Code { get; set; }
    public required string Name { get; set; }
    public double? Latitude { get; set; }
    public double? Longitude { get; set; }
    public double? GeofenceRadiusMeters { get; set; }
    public DateTime UpdatedAt { get; set; }
}

public sealed class Batch
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public required string Code { get; set; }
    public required string Name { get; set; }
    public Guid CenterId { get; set; }
    public Center? Center { get; set; }
    public DateOnly StartsOn { get; set; }
    public DateOnly? EndsOn { get; set; }
    /// <summary>Daily session start time in IST (HH:MM). Null = no schedule constraint.</summary>
    public TimeOnly? ScheduledStartTime { get; set; }
    /// <summary>Daily session end time in IST (HH:MM). Null = no schedule constraint.</summary>
    public TimeOnly? ScheduledEndTime { get; set; }
    public DateTime UpdatedAt { get; set; }
}

public sealed class Member
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public required string Code { get; set; }
    public required string FirstName { get; set; }
    public string? LastName { get; set; }
    public Guid BatchId { get; set; }
    public string? Status { get; set; }
    /// <summary>Attendance percentage synced from CMIS. Null until CMIS integration is live.</summary>
    public double? AttendancePercentage { get; set; }
    public DateTime UpdatedAt { get; set; }
}

/// <summary>
/// Explicit assignment of a trainer (User with Role="trainer") to a batch.
/// A trainer may be assigned to zero, one, or many batches.
/// An unassigned trainer sees nothing — this is the security boundary.
/// </summary>
public sealed class TrainerBatch
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    /// <summary>Must reference a User with Role = "trainer".</summary>
    public Guid TrainerId { get; set; }
    public Guid BatchId { get; set; }
    public DateTime AssignedAt { get; set; }
    /// <summary>Null means the assignment is still active.</summary>
    public DateTime? RemovedAt { get; set; }
}

/// <summary>Append-only attendance fact. Server timestamps are canonical and UTC.</summary>
public sealed class AttendanceEvent
{
    public Guid Id { get; set; }
    public Guid TenantId { get; set; }
    public Guid UserId { get; set; }         // actor (trainer or self) — from token, never trusted from payload
    public Guid? MemberId { get; set; }      // subject of the punch (null => actor self)
    public Guid? BatchId { get; set; }
    public Guid? CenterId { get; set; }
    /// <summary>punch_in | punch_out</summary>
    public required string Kind { get; set; }
    public DateTime ClientTimestamp { get; set; }  // device clock, audit only
    public DateTime ServerTimestamp { get; set; }  // authoritative
    /// <summary>Derived from ServerTimestamp in IST (+05:30) for day grouping/indexing.</summary>
    public DateOnly ServerDay { get; set; }
    public double? Latitude { get; set; }
    public double? Longitude { get; set; }
    public double? GpsAccuracyMeters { get; set; }
    public string? PhotoObjectKey { get; set; }
    public string? Reason { get; set; }
    /// <summary>app_foreground | headless_sync | background_fetch | web</summary>
    public required string Source { get; set; }
    public required string IdempotencyKey { get; set; }
    public DateTime CreatedAt { get; set; }
    /// <summary>
    /// abs(X-Device-Time header − server UTC) in whole seconds at upload time.
    /// Pure clock error — offline delay is not included.
    /// </summary>
    public int  ClockDriftSeconds { get; set; }
    /// <summary>True when ClockDriftSeconds > 300.</summary>
    public bool IsClockSuspicious { get; set; }
}

/// <summary>
/// Materialized daily state maintained by the rollup worker.
///
/// FirstIn / LastOut keep the REAL tap times (device clock / client timestamps)
/// — the times the trainer saw. The counted time and percentage are stored
/// separately and are the only values used for attendance-% reporting.
/// </summary>
public sealed class AttendanceDay
{
    public Guid TenantId { get; set; }
    public Guid MemberId { get; set; }
    public DateOnly Day { get; set; }
    public DateTime? FirstIn { get; set; }
    public DateTime? LastOut { get; set; }
    /// <summary>present | absent | partial | corrected</summary>
    public required string Status { get; set; }
    public DateTime UpdatedAt { get; set; }

    // ── Attendance rule (computed server-side, shown identically in app + admin) ──
    /// <summary>Scheduled class start used for this day's computation (UTC). Null = no timetable.</summary>
    public DateTime? ScheduledStartUtc { get; set; }
    /// <summary>Scheduled class end used for this day's computation (UTC). Null = no timetable.</summary>
    public DateTime? ScheduledEndUtc { get; set; }
    /// <summary>Whole minutes late after the 15-minute grace window (0 = on time).</summary>
    public int LateMinutes { get; set; }
    /// <summary>Whole minutes the student left before the scheduled end.</summary>
    public int EarlyLeaveMinutes { get; set; }
    /// <summary>Scheduled minutes minus late minus early-leave, clamped to 0..scheduled.</summary>
    public int CountedMinutes { get; set; }
    /// <summary>0–100, rounded to 2 decimals. Absent days store 0.</summary>
    public double Percentage { get; set; }
    /// <summary>True when the student has an In mark but no Out mark — full time till end, flagged for admin.</summary>
    public bool MissingCheckout { get; set; }
}

/// <summary>
/// Append-only edit history for admin attendance corrections.
/// One row per correction; nothing is ever updated or deleted here.
/// </summary>
public sealed class AttendanceCorrection
{
    public long Id { get; set; }
    public Guid TenantId { get; set; }
    public Guid MemberId { get; set; }
    public DateOnly Day { get; set; }
    /// <summary>Admin user who made the change (from token).</summary>
    public Guid ActorUserId { get; set; }
    public DateTime? OldFirstIn { get; set; }
    public DateTime? NewFirstIn { get; set; }
    public DateTime? OldLastOut { get; set; }
    public DateTime? NewLastOut { get; set; }
    public double OldPercentage { get; set; }
    public double NewPercentage { get; set; }
    public string? Reason { get; set; }
    public DateTime CreatedAt { get; set; }
}

/// <summary>Append-only sync audit trail. Never deleted, only queried.</summary>
public sealed class SyncAudit
{
    public long Id { get; set; }
    public Guid TenantId { get; set; }
    public Guid? EventId { get; set; }
    public required string IdempotencyKey { get; set; }
    public int Attempt { get; set; }
    public required string Outcome { get; set; } // accepted | duplicate | rejected
    public int? HttpStatus { get; set; }
    /// <summary>Why the event was rejected (invalid_payload | batch_not_assigned | session_ended | clock_drift). Null for accepted/duplicate.</summary>
    public string? Reason { get; set; }
    public DateTime At { get; set; }
}

/// <summary>
/// Rollup queue: (tenant, member, day) pairs awaiting recompute by the worker.
/// Unique index keeps the queue bounded — a member-day can only be queued once.
/// The ingestor inserts with ON CONFLICT DO NOTHING so retries are free.
/// </summary>
public sealed class RollupQueue
{
    public long Id { get; set; }
    public Guid TenantId { get; set; }
    public Guid MemberId { get; set; }
    public DateOnly Day { get; set; }
}

/// <summary>FCM/APNs device token for push notifications.</summary>
public sealed class DeviceToken
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public Guid UserId { get; set; }
    public required string Token { get; set; }
    /// <summary>android | ios</summary>
    public required string Platform { get; set; }
    public DateTime RegisteredAt { get; set; }
    public bool Active { get; set; } = true;
}

/// <summary>
/// Records when a trainer explicitly ended a session for a batch on a given IST day.
/// Used by the ingestor to reject attendance events submitted after the session was closed.
/// One row per (tenant, trainer, batch, ist_day) — a trainer may only end once per day.
/// </summary>
public sealed class SessionEnd
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid TenantId { get; set; }
    public Guid UserId { get; set; }     // trainer who ended the session
    public Guid BatchId { get; set; }
    public DateOnly IstDay { get; set; }
    /// <summary>Server UTC when the end request was processed. Canonical end time.</summary>
    public DateTime EndedAt { get; set; }
    /// <summary>Device clock when the trainer tapped End Session. Audit/display only.</summary>
    public DateTime? ClientEndedAt { get; set; }
    /// <summary>Server UTC when the row was first written (matches EndedAt on first write).</summary>
    public DateTime ServerReceivedAt { get; set; }
    /// <summary>abs(X-Device-Time − server UTC) at upload. Pure clock error, audit only.</summary>
    public int ClockDriftSeconds { get; set; }
    /// <summary>True when ClockDriftSeconds > 300.</summary>
    public bool IsSuspicious { get; set; }
}

/// <summary>
/// Records when a trainer started a session for a batch on a given IST day.
/// One row per (tenant, batch, ist_day) — first write wins (idempotent POST).
///
/// ClientStartedAt  — device clock when the trainer tapped "Start Session". Canonical
///                    for grace-window math and attendance-percentage calculation.
/// ServerReceivedAt — server UTC when the POST was processed. Audit only.
/// ClockDriftSeconds — abs(X-Device-Time header − server UTC) at upload time.
///                    Pure clock error; offline delay is not included because
///                    the header carries the device's time at send time.
/// IsSuspicious     — true when ClockDriftSeconds > 300.
/// ScheduledStartUtc / ScheduledEndUtc — batch.ScheduledStartTime / ScheduledEndTime
///                    converted to UTC for this session's IST day, captured at
///                    session-create time. Never overwritten; insulates % calculation
///                    from later timetable edits.
/// </summary>
public sealed class SessionStart
{
    public Guid     Id                 { get; set; } = Guid.NewGuid();
    public Guid     TenantId           { get; set; }
    public Guid     UserId             { get; set; }
    public Guid     BatchId            { get; set; }
    public DateOnly IstDay             { get; set; }
    public DateTime ClientStartedAt    { get; set; }
    public DateTime ServerReceivedAt   { get; set; }
    public int      ClockDriftSeconds  { get; set; }
    public bool     IsSuspicious       { get; set; }
    public DateTime? ScheduledStartUtc { get; set; }
    public DateTime? ScheduledEndUtc   { get; set; }
}
