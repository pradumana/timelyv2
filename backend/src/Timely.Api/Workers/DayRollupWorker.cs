using Microsoft.EntityFrameworkCore;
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
            var tenantId = entry.TenantId;
            var memberId = entry.MemberId;
            var day      = entry.Day;

            var agg = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId
                    && (e.MemberId == memberId || e.UserId == memberId)
                    && e.ServerDay == day)
                .GroupBy(_ => 1)
                .Select(g => new
                {
                    FirstIn  = g.Where(e => e.Kind == "punch_in") .Min(e => (DateTime?)e.ServerTimestamp),
                    LastOut  = g.Where(e => e.Kind == "punch_out").Max(e => (DateTime?)e.ServerTimestamp),
                })
                .FirstOrDefaultAsync(ct);

            // Look up the batch for this member so we can check session_ends.
            var batchId = await db.Members
                .Where(m => m.TenantId == tenantId && m.Id == memberId)
                .Select(m => (Guid?)m.BatchId)
                .FirstOrDefaultAsync(ct);

            var sessionEnded = batchId.HasValue && await db.SessionEnds
                .AnyAsync(s => s.TenantId == tenantId
                    && s.BatchId == batchId.Value
                    && s.IstDay == day, ct);

            // present  = has In mark (with or without Out)
            // partial  = has In but no Out, AND session has ended (Out was truly missed)
            // absent   = no In mark at all
            var status = agg switch
            {
                { FirstIn: not null, LastOut: not null } => "present",
                { FirstIn: not null } when sessionEnded  => "partial",
                { FirstIn: not null }                    => "present",
                _                                        => "absent",
            };

            var existing = await db.AttendanceDays
                .FindAsync([tenantId, memberId, day], ct);

            if (existing is null)
            {
                db.AttendanceDays.Add(new AttendanceDay
                {
                    TenantId  = tenantId,
                    MemberId  = memberId,
                    Day       = day,
                    FirstIn   = agg?.FirstIn,
                    LastOut   = agg?.LastOut,
                    Status    = status,
                    UpdatedAt = now,
                });
            }
            else
            {
                existing.FirstIn   = agg?.FirstIn;
                existing.LastOut   = agg?.LastOut;
                existing.Status    = status;
                existing.UpdatedAt = now;
            }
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
}
