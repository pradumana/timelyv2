using Microsoft.EntityFrameworkCore;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Workers;

/// <summary>
/// Queue-driven attendance day rollup.
///
/// OLD approach: full table scan of attendance_events every 60 s.
///   At 500 k members × 45 days = 22 million rows scanned, plus one FindAsync
///   per output row in a loop → minutes of DB time under production load.
///
/// NEW approach:
///   The ingestor writes (tenant_id, member_id, day) into rollup_queue for every
///   newly accepted event.  This worker drains the queue in batches, recomputes
///   only the affected member-days from attendance_events, and upserts the result
///   into attendance_days.  Under 100 concurrent trainers that is typically
///   100-500 queue rows per 5-second tick, not 22 million event rows.
///
///   Fallback: if rollup_queue doesn't exist (dev SQLite before migration runs)
///   the worker silently skips and retries next tick.
/// </summary>
public sealed class DayRollupWorker(
    IServiceProvider services,
    ILogger<DayRollupWorker> logger) : BackgroundService
{
    // How many queue rows to drain per tick.  Each row is one member-day recompute.
    private const int BatchSize = 500;
    // How fast to tick when there is a backlog.
    private static readonly TimeSpan ActiveInterval = TimeSpan.FromSeconds(5);
    // How fast to tick when the queue is empty (saves DB polling).
    private static readonly TimeSpan IdleInterval = TimeSpan.FromSeconds(30);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            var delay = IdleInterval;
            try
            {
                await using var scope = services.CreateAsyncScope();
                var db    = scope.ServiceProvider.GetRequiredService<AppDbContext>();
                var clock = scope.ServiceProvider.GetRequiredService<IClock>();

                var drained = await DrainQueueAsync(db, clock, logger, stoppingToken);
                if (drained > 0) delay = ActiveInterval;

                // Auto-close: insert session_ends for any session that was started
                // yesterday (IST) but never explicitly ended by the trainer.
                // Rule: a session open past midnight IST is closed at midnight IST.
                await AutoCloseYesterdaySessionsAsync(db, clock, logger, stoppingToken);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogError(ex, "day rollup tick failed; retrying in {Delay}", delay);
            }

            await Task.Delay(delay, stoppingToken).ConfigureAwait(false);
        }
    }

    private static async Task<int> DrainQueueAsync(
        AppDbContext db, IClock clock, ILogger logger, CancellationToken ct)
    {
        // Pull a batch of queue entries. Use raw SQL so the query works regardless
        // of whether the EF model has a RollupQueue DbSet configured.
        List<RollupQueueRow> entries;
        try
        {
            entries = await db.Database
                .SqlQueryRaw<RollupQueueRow>(
                    $"SELECT id AS \"{nameof(RollupQueueRow.Id)}\", " +
                    $"tenant_id AS \"{nameof(RollupQueueRow.TenantId)}\", " +
                    $"member_id AS \"{nameof(RollupQueueRow.MemberId)}\", " +
                    $"day AS \"{nameof(RollupQueueRow.Day)}\" " +
                    $"FROM rollup_queue ORDER BY id LIMIT {BatchSize}")
                .ToListAsync(ct);
        }
        catch (Exception ex)
        {
            // rollup_queue table may not exist if the schema migration was not fully applied.
            // Log a warning so the problem is discoverable in production logs instead of
            // silently leaving attendance_days empty.
            logger.LogWarning(ex,
                "rollup_queue is not accessible — attendance_days will not be updated. " +
                "Ensure schema.sql has been fully applied (CREATE TABLE rollup_queue).");
            return 0;
        }        if (entries.Count == 0) return 0;

        // Recompute each affected member-day from the event log.
        var now = clock.UtcNow;
        foreach (var entry in entries.DistinctBy(e => (e.TenantId, e.MemberId, e.Day)))
        {
            var day = await ComputeMemberDayAsync(db, clock, entry.TenantId, entry.MemberId, entry.Day, now, ct);

            var existing = await db.AttendanceDays
                .FindAsync([entry.TenantId, entry.MemberId, entry.Day], ct);

            if (existing is null)
                db.AttendanceDays.Add(day);
            else
                CopyInto(existing, day);
        }

        await db.SaveChangesAsync(ct);

        // Delete exactly the IDs we processed — not a blind re-LIMIT which
        // could delete freshly-inserted rows that were never processed.
        // ExecuteDelete translates to parameterized DELETE ... IN on both
        // Postgres and SQLite (the previous raw `= ANY(array)` form silently
        // failed on SQLite, leaving drained rows queued forever).
        try
        {
            var ids = entries.Select(e => e.Id).Distinct().ToArray();
            await db.RollupQueue.Where(q => ids.Contains(q.Id)).ExecuteDeleteAsync(ct);
        }
        catch { /* best-effort */ }

        return entries.Count;
    }

    // Lightweight projection type used only for the raw SQL query above.
    private sealed class RollupQueueRow
    {
        public long Id { get; set; }
        public Guid TenantId  { get; set; }
        public Guid MemberId  { get; set; }
        public DateOnly Day   { get; set; }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Per-member-day computation — the ONLY place the attendance rule runs for
    // normal data flow. Also called by admin corrections and by tests so the
    // app, the admin report, and the test suite can never drift apart.
    //
    // Real tap times: FirstIn / LastOut store the device-clock timestamps of
    // the earliest punch_in and the latest punch_out — exactly what the trainer
    // saw on the phone. Two offline phones marking the same student collapse
    // to the earliest In and the latest Out for that day.
    // ──────────────────────────────────────────────────────────────────────────
    public static async Task<AttendanceDay> ComputeMemberDayAsync(
        AppDbContext db, IClock clock,
        Guid tenantId, Guid memberId, DateOnly day,
        DateTime? nowUtc = null, CancellationToken ct = default)
    {
        var now = nowUtc ?? clock.UtcNow;

        // Arrival / departure from the event log — client timestamps first
        // (the real tap), server timestamps only as a fallback for legacy rows
        // whose client clock was never trustworthy.
        var agg = await db.AttendanceEvents
            .Where(e => e.TenantId == tenantId
                && (e.MemberId == memberId || e.UserId == memberId)
                && e.ServerDay == day)
            .GroupBy(_ => 1)
            .Select(g => new
            {
                ArrivalClient = g.Where(e => e.Kind == "punch_in").Min(e => (DateTime?)e.ClientTimestamp),
                ArrivalServer = g.Where(e => e.Kind == "punch_in").Min(e => (DateTime?)e.ServerTimestamp),
                DepartureClient = g.Where(e => e.Kind == "punch_out").Max(e => (DateTime?)e.ClientTimestamp),
                DepartureServer = g.Where(e => e.Kind == "punch_out").Max(e => (DateTime?)e.ServerTimestamp),
            })
            .FirstOrDefaultAsync(ct);

        var batchId = await db.Members
            .Where(m => m.TenantId == tenantId && m.Id == memberId)
            .Select(m => (Guid?)m.BatchId)
            .FirstOrDefaultAsync(ct);

        // Class window, in priority order:
        //   1. timetable snapshot captured when the session started (immune to
        //      later timetable edits),
        //   2. the batch's CURRENT timetable (session-start row missing),
        //   3. the session's own start/end times (no timetable at all),
        //   4. nothing — the arrival defines the day (full credit).
        DateTime? schedStart = null, schedEnd = null;
        DateTime? sessionStart = null, sessionEnd = null;
        if (batchId.HasValue)
        {
            (schedStart, schedEnd, sessionStart, sessionEnd) =
                await ResolveWindowAsync(db, tenantId, batchId.Value, day, ct);
        }

        var calc = AttendancePercentage.Compute(new AttendancePercentage.Input(
            ScheduledStartUtc: schedStart,
            ScheduledEndUtc: schedEnd,
            SessionStartUtc: sessionStart,
            SessionEndUtc: sessionEnd,
            ArrivalUtc: agg?.ArrivalClient ?? agg?.ArrivalServer,
            DepartureUtc: agg?.DepartureClient ?? agg?.DepartureServer));

        // Status stays present/absent for the app; "partial" is kept for rows
        // where the Out mark was genuinely missed — surfaced additionally via
        // the MissingCheckout flag so the admin report can list them.
        var status = calc.Absent ? "absent"
            : calc.MissingCheckout ? "partial"
            : "present";

        return new AttendanceDay
        {
            TenantId = tenantId,
            MemberId = memberId,
            Day = day,
            FirstIn = agg?.ArrivalClient ?? agg?.ArrivalServer,
            LastOut = agg?.DepartureClient ?? agg?.DepartureServer,
            Status = status,
            UpdatedAt = now,
            ScheduledStartUtc = calc.EffectiveStartUtc,
            ScheduledEndUtc = calc.EffectiveEndUtc,
            LateMinutes = calc.LateMinutes,
            EarlyLeaveMinutes = calc.EarlyLeaveMinutes,
            CountedMinutes = calc.CountedMinutes,
            Percentage = calc.Percentage,
            MissingCheckout = calc.MissingCheckout,
        };
    }

    /// <summary>Copies computed values onto an existing row (admin correction recompute).</summary>
    public static void CopyInto(AttendanceDay target, AttendanceDay source)
    {
        target.FirstIn = source.FirstIn;
        target.LastOut = source.LastOut;
        target.Status = source.Status;
        target.ScheduledStartUtc = source.ScheduledStartUtc;
        target.ScheduledEndUtc = source.ScheduledEndUtc;
        target.LateMinutes = source.LateMinutes;
        target.EarlyLeaveMinutes = source.EarlyLeaveMinutes;
        target.CountedMinutes = source.CountedMinutes;
        target.Percentage = source.Percentage;
        target.MissingCheckout = source.MissingCheckout;
        target.UpdatedAt = source.UpdatedAt;
    }

    /// <summary>
    /// Resolves the class window for a batch on an IST day, in priority order:
    ///   1. timetable snapshot captured when the session started (immune to
    ///      later timetable edits — a timetable change never rewrites a past day),
    ///   2. the batch's CURRENT timetable (session-start row missing),
    ///   3. the session's own start/end times (no timetable at all).
    /// Shared by the rollup worker and admin corrections so both see the
    /// identical window for the same member-day.
    /// </summary>
    public static async Task<(DateTime? ScheduledStart, DateTime? ScheduledEnd,
                                 DateTime? SessionStart, DateTime? SessionEnd)> ResolveWindowAsync(
        AppDbContext db, Guid tenantId, Guid batchId, DateOnly day, CancellationToken ct = default)
    {
        DateTime? schedStart = null, schedEnd = null;
        DateTime? sessionStart = null, sessionEnd = null;

        var startRow = await db.SessionStarts
            .Where(s => s.TenantId == tenantId && s.BatchId == batchId && s.IstDay == day)
            .Select(s => new { s.ScheduledStartUtc, s.ScheduledEndUtc, s.ClientStartedAt })
            .FirstOrDefaultAsync(ct);
        if (startRow is not null)
        {
            schedStart = startRow.ScheduledStartUtc;
            schedEnd   = startRow.ScheduledEndUtc;
            sessionStart = startRow.ClientStartedAt;
        }

        if (schedStart is null || schedEnd is null)
        {
            var sched = await db.Batches
                .Where(b => b.TenantId == tenantId && b.Id == batchId)
                .Select(b => new { b.ScheduledStartTime, b.ScheduledEndTime })
                .FirstOrDefaultAsync(ct);
            if (sched is not null)
            {
                schedStart ??= SessionEndpoints.ToUtcForIstDay(day, sched.ScheduledStartTime);
                schedEnd   ??= SessionEndpoints.ToUtcForIstDay(day, sched.ScheduledEndTime);
            }
        }

        var endRow = await db.SessionEnds
            .Where(s => s.TenantId == tenantId && s.BatchId == batchId && s.IstDay == day)
            .Select(s => new { OfficialEnd = s.ClientEndedAt ?? s.EndedAt })
            .FirstOrDefaultAsync(ct);
        sessionEnd = endRow?.OfficialEnd;

        return (schedStart, schedEnd, sessionStart, sessionEnd);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Auto-close: for any session that was started on a previous IST day but
    // never explicitly ended, insert a session_ends row using midnight IST as
    // the end time. This prevents marks from that day being accepted indefinitely.
    //
    // Rule: a session is auto-closed if:
    //   - attendance_events exist for (tenant, batch, ist_day) with no session_ends row
    //   - ist_day < today's IST day (i.e. it's a past day)
    // ──────────────────────────────────────────────────────────────────────────
    private static async Task AutoCloseYesterdaySessionsAsync(
        AppDbContext db, IClock clock, ILogger logger, CancellationToken ct)
    {
        try
        {
            // IST = UTC + 5:30
            var nowIst = clock.UtcNow.AddMinutes(330);
            var todayIst = DateOnly.FromDateTime(nowIst);

            // Find all (tenant_id, batch_id, ist_day) tuples from attendance_events
            // that are before today and have no session_ends row.
            var openSessions = await db.AttendanceEvents
                .Where(e => e.BatchId.HasValue
                    && e.ServerDay < todayIst
                    && e.ServerDay >= todayIst.AddDays(-7)) // only scan last 7 days
                .GroupBy(e => new { e.TenantId, BatchId = e.BatchId!.Value, e.ServerDay })
                .Select(g => new { g.Key.TenantId, g.Key.BatchId, g.Key.ServerDay })
                .ToListAsync(ct);

            if (openSessions.Count == 0) return;

            // Load existing session_ends for these (batch, day) pairs to avoid duplicates.
            var existingEnds = await db.SessionEnds
                .Where(s => openSessions
                    .Select(o => o.BatchId).Contains(s.BatchId))
                .Select(s => new { s.TenantId, s.BatchId, s.IstDay })
                .ToListAsync(ct);
            var endedSet = existingEnds
                .Select(e => (e.TenantId, e.BatchId, e.IstDay))
                .ToHashSet();

            // For each open session, find a valid user (the first trainer assigned to that batch).
            int closed = 0;
            foreach (var sess in openSessions)
            {
                if (endedSet.Contains((sess.TenantId, sess.BatchId, sess.ServerDay))) continue;

                // Find a trainer to attribute the auto-close to.
                var trainerUserId = await db.TrainerBatches
                    .Where(tb => tb.TenantId == sess.TenantId && tb.BatchId == sess.BatchId)
                    .OrderBy(tb => tb.AssignedAt)
                    .Select(tb => (Guid?)tb.TrainerId)
                    .FirstOrDefaultAsync(ct);

                // Fall back to any admin in the tenant if no trainer is assigned.
                if (!trainerUserId.HasValue)
                {
                    trainerUserId = await db.Users
                        .Where(u => u.TenantId == sess.TenantId && u.Role == "admin")
                        .Select(u => (Guid?)u.Id)
                        .FirstOrDefaultAsync(ct);
                }
                if (!trainerUserId.HasValue) continue;

                // End time = midnight IST of that day = start of next day 00:00 IST
                // = UTC: next day 00:00 IST - 5:30 = prev day 18:30 UTC.
                // Use DateTimeKind.Utc explicitly so Npgsql stores it as UTC timestamptz.
                var midnightIstUtc = DateTime.SpecifyKind(
                    sess.ServerDay.AddDays(1).ToDateTime(TimeOnly.MinValue).AddMinutes(-330),
                    DateTimeKind.Utc);

                db.SessionEnds.Add(new Domain.SessionEnd
                {
                    TenantId = sess.TenantId,
                    UserId   = trainerUserId.Value,
                    BatchId  = sess.BatchId,
                    IstDay   = sess.ServerDay,
                    EndedAt  = midnightIstUtc,
                });
                endedSet.Add((sess.TenantId, sess.BatchId, sess.ServerDay));
                closed++;
            }

            if (closed > 0)
            {
                try { await db.SaveChangesAsync(ct); }
                catch (Exception saveEx)
                {
                    db.ChangeTracker.Clear();
                    logger.LogWarning(saveEx, "auto-close: SaveChanges failed for {Count} sessions", closed);
                }
                logger.LogInformation("auto-close: closed {Count} past sessions", closed);
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            logger.LogWarning(ex, "auto-close: error scanning for open sessions");
        }
    }
}
