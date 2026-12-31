using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Attendance;

public sealed record EndSessionRequest(Guid BatchId, DateOnly IstDay, DateTime? ClientEndedAt = null);
public sealed record StartSessionRequest(Guid BatchId, DateOnly IstDay, DateTime ClientStartedAt);
public sealed record SessionEndedResponse(bool Ended, DateTime? EndedAt);
public sealed record SessionStateResponse(
    bool Started,
    DateTime? ClientStartedAt,
    DateTime? ServerReceivedAt,
    bool IsSuspicious,
    DateTime? ScheduledStartUtc,
    DateTime? ScheduledEndUtc,
    bool Ended,
    DateTime? EndedAt,
    DateTime? ClientEndedAt = null);

public static class SessionEndpoints
{
    public static void MapSessionEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/attendance/sessions").RequireAuthorization().WithTags("attendance");

        // ── POST /start ───────────────────────────────────────────────────────
        // Idempotent: calling it twice returns 200 both times with the original row.
        // Captures batch scheduled times at session-create time so later timetable
        // edits don't affect this session's percentage calculation.
        group.MapPost("/start", async (StartSessionRequest req, ClaimsPrincipal principal,
            HttpContext ctx, AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            if (req.BatchId == Guid.Empty)
                return Results.BadRequest(new { error = "batchId required" });

            // Trainers still on a temporary password cannot run sessions.
            if (principal.FindFirstValue("pwdchg") is "1")
                return Results.Json(new { error = "password change required" }, statusCode: 403);

            var tenantId = GetTenantId(principal);
            var userId   = GetUserId(principal);

            // Trainers may only start sessions for batches they're assigned to.
            var role = principal.FindFirstValue("role") ?? string.Empty;
            if (string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            {
                var assigned = GetAssignedBatchIds(principal);
                if (!assigned.Contains(req.BatchId))
                    return Results.Forbid();
            }

            // Idempotent: return existing row if already started.
            var existing = await db.SessionStarts
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == req.BatchId
                    && s.IstDay  == req.IstDay, ct);

            if (existing is not null)
                return Results.Ok(new SessionStateResponse(
                    true, existing.ClientStartedAt, existing.ServerReceivedAt,
                    existing.IsSuspicious,
                    existing.ScheduledStartUtc, existing.ScheduledEndUtc,
                    false, null));

            // Compute clock drift from X-Device-Time header (pure clock error — no offline delay).
            var serverNow = clock.UtcNow;
            int driftSecs = 0;
            bool isSuspicious = false;
            if (ctx.Request.Headers.TryGetValue("X-Device-Time", out var dth)
                && DateTime.TryParse(dth.FirstOrDefault(), null,
                    System.Globalization.DateTimeStyles.RoundtripKind, out var deviceNow))
            {
                driftSecs    = (int)Math.Abs((deviceNow - serverNow).TotalSeconds);
                isSuspicious = driftSecs > 300;
            }

            // Snapshot scheduled times from the batch right now.
            // These never change even if the admin edits the timetable later.
            var batch = await db.Batches
                .Where(b => b.TenantId == tenantId && b.Id == req.BatchId)
                .Select(b => new { b.ScheduledStartTime, b.ScheduledEndTime })
                .FirstOrDefaultAsync(ct);

            DateTime? scheduledStartUtc = null;
            DateTime? scheduledEndUtc   = null;
            if (batch is not null)
            {
                scheduledStartUtc = ToUtcForIstDay(req.IstDay, batch.ScheduledStartTime);
                scheduledEndUtc   = ToUtcForIstDay(req.IstDay, batch.ScheduledEndTime);
            }

            var row = new SessionStart
            {
                TenantId          = tenantId,
                UserId            = userId,
                BatchId           = req.BatchId,
                IstDay            = req.IstDay,
                ClientStartedAt   = NormalizeUtc(req.ClientStartedAt),
                ServerReceivedAt  = serverNow,
                ClockDriftSeconds = driftSecs,
                IsSuspicious      = isSuspicious,
                ScheduledStartUtc = scheduledStartUtc,
                ScheduledEndUtc   = scheduledEndUtc,
            };
            db.SessionStarts.Add(row);
            try
            {
                await db.SaveChangesAsync(ct);
            }
            catch (DbUpdateException)
            {
                // Concurrent POST — race to the existing row.
                db.ChangeTracker.Clear();
                existing = await db.SessionStarts
                    .FirstOrDefaultAsync(s => s.TenantId == tenantId
                        && s.BatchId == req.BatchId
                        && s.IstDay  == req.IstDay, ct);
                if (existing is null) throw;
                return Results.Ok(new SessionStateResponse(
                    true, existing.ClientStartedAt, existing.ServerReceivedAt,
                    existing.IsSuspicious,
                    existing.ScheduledStartUtc, existing.ScheduledEndUtc,
                    false, null));
            }

            return Results.Ok(new SessionStateResponse(
                true, row.ClientStartedAt, row.ServerReceivedAt,
                row.IsSuspicious,
                row.ScheduledStartUtc, row.ScheduledEndUtc,
                false, null));
        });

        // ── POST /end ─────────────────────────────────────────────────────────
        // Idempotent: calling it twice returns 200 both times.
        // Stores the device end time (ClientEndedAt) plus server received time and
        // the X-Device-Time-derived clock drift. EndedAt stays the canonical
        // server end used by the ingestor gate and rollups.
        group.MapPost("/end", async (EndSessionRequest req, ClaimsPrincipal principal,
            HttpContext ctx, AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            if (req.BatchId == Guid.Empty)
                return Results.BadRequest(new { error = "batchId required" });

            if (principal.FindFirstValue("pwdchg") is "1")
                return Results.Json(new { error = "password change required" }, statusCode: 403);

            var tenantId = GetTenantId(principal);
            var userId   = GetUserId(principal);

            // Trainers may only end sessions for batches they're assigned to.
            var role = principal.FindFirstValue("role") ?? string.Empty;
            if (string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            {
                var assigned = GetAssignedBatchIds(principal);
                if (!assigned.Contains(req.BatchId))
                    return Results.Forbid();
            }

            var existing = await db.SessionEnds
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == req.BatchId
                    && s.IstDay == req.IstDay, ct);

            DateTime endedAt;
            if (existing is null)
            {
                var serverNow = clock.UtcNow;

                // Clock drift from X-Device-Time — pure clock error, audit only.
                int driftSecs = 0;
                bool isSuspicious = false;
                if (ctx.Request.Headers.TryGetValue("X-Device-Time", out var dth)
                    && DateTime.TryParse(dth.FirstOrDefault(), null,
                        System.Globalization.DateTimeStyles.RoundtripKind, out var deviceNow))
                {
                    driftSecs    = (int)Math.Abs((deviceNow - serverNow).TotalSeconds);
                    isSuspicious = driftSecs > 300;
                }

                endedAt = serverNow;
                db.SessionEnds.Add(new SessionEnd
                {
                    TenantId          = tenantId,
                    UserId            = userId,
                    BatchId           = req.BatchId,
                    IstDay            = req.IstDay,
                    EndedAt           = endedAt,
                    ClientEndedAt     = req.ClientEndedAt.HasValue ? NormalizeUtc(req.ClientEndedAt.Value) : null,
                    ServerReceivedAt  = serverNow,
                    ClockDriftSeconds = driftSecs,
                    IsSuspicious      = isSuspicious,
                });
                await db.SaveChangesAsync(ct);
            }
            else
            {
                endedAt = existing.EndedAt;
            }

            return Results.Ok(new SessionEndedResponse(true, endedAt));
        });

        // ── GET /state ────────────────────────────────────────────────────────
        // Returns both start and end state for a batch+day in one call.
        // Replaces the old /ended endpoint (kept as an alias below for the app
        // until the app is updated to use /state).
        group.MapGet("/state", async (ClaimsPrincipal principal, AppDbContext db,
            Guid? batchId, DateOnly? istDay, CancellationToken ct) =>
        {
            if (!batchId.HasValue || !istDay.HasValue)
                return Results.BadRequest(new { error = "batchId and istDay required" });

            var tenantId = GetTenantId(principal);

            var start = await db.SessionStarts
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == batchId.Value
                    && s.IstDay  == istDay.Value, ct);

            var end = await db.SessionEnds
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == batchId.Value
                    && s.IstDay  == istDay.Value, ct);

            return Results.Ok(new SessionStateResponse(
                start is not null,
                start?.ClientStartedAt,
                start?.ServerReceivedAt,
                start?.IsSuspicious ?? false,
                start?.ScheduledStartUtc,
                start?.ScheduledEndUtc,
                end is not null,
                // Official end: device end time with EndedAt fallback for pre-column rows.
                end is null ? (DateTime?)null : (DateTime?)(end.ClientEndedAt ?? end.EndedAt),
                end?.ClientEndedAt));
        });

        // ── GET /ended ────────────────────────────────────────────────────────
        // Legacy alias kept for the current app version. Returns only end state.
        group.MapGet("/ended", async (ClaimsPrincipal principal, AppDbContext db,
            Guid? batchId, DateOnly? istDay, CancellationToken ct) =>
        {
            if (!batchId.HasValue || !istDay.HasValue)
                return Results.BadRequest(new { error = "batchId and istDay required" });

            var tenantId = GetTenantId(principal);
            var row = await db.SessionEnds
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == batchId.Value
                    && s.IstDay  == istDay.Value, ct);

            // Official end for old app builds too: device time first, server receipt fallback.
            DateTime? officialEnd = row is null
                ? null
                : row.ClientEndedAt ?? row.EndedAt;
            return Results.Ok(new SessionEndedResponse(row is not null, officialEnd));
        });
    }

    // ── Helpers ───────────────────────────────────────────────────────────────

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));

    private static Guid GetUserId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? p.FindFirstValue("sub")
            ?? throw new InvalidOperationException("missing sub claim"));

    private static HashSet<Guid> GetAssignedBatchIds(ClaimsPrincipal p) =>
        p.FindAll("batches")
            .Select(c => Guid.TryParse(c.Value, out var g) ? g : (Guid?)null)
            .Where(g => g.HasValue).Select(g => g!.Value)
            .ToHashSet();

    /// <summary>
    /// Converts a TimeOnly (IST time-of-day) to a UTC DateTime for the given IST day.
    /// Returns null if the TimeOnly is null.
    /// IST = UTC + 5:30 → UTC = IST - 5:30.
    /// Public static so integration tests can exercise the conversion directly.
    /// </summary>
    public static DateTime? ToUtcForIstDay(DateOnly istDay, TimeOnly? istTime)
    {
        if (istTime is null) return null;
        // Build an IST DateTime: treat the DateOnly as an IST calendar date.
        var istDt = istDay.ToDateTime(istTime.Value, DateTimeKind.Unspecified);
        // Subtract 5h30m to get UTC.
        return DateTime.SpecifyKind(istDt.AddMinutes(-330), DateTimeKind.Utc);
    }

    /// <summary>
    /// Normalises a client-supplied DateTime to UTC Kind. JSON deserialisation can
    /// yield Kind=Local/Unspecified; Npgsql refuses non-UTC Kind for timestamptz.
    /// </summary>
    internal static DateTime NormalizeUtc(DateTime dt) =>
        dt.Kind switch
        {
            DateTimeKind.Utc         => dt,
            DateTimeKind.Local       => dt.ToUniversalTime(),
            _                        => DateTime.SpecifyKind(dt, DateTimeKind.Utc),
        };
}
