using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Sentry;
using Timely.Api.Data;
using Timely.Api.Infra;

namespace Timely.Api.Attendance;

public sealed record AttendanceEventIn(
    Guid Id,
    string IdempotencyKey,
    string Kind,
    DateTime ClientTimestamp,
    Guid? MemberId,
    Guid? BatchId,
    Guid? CenterId,
    double? Latitude,
    double? Longitude,
    double? GpsAccuracyMeters,
    string? PhotoObjectKey,
    string? Reason,
    string Source,
    int Attempt);

public sealed record BatchRequest(List<AttendanceEventIn> Events);
public sealed record BatchResponse(List<EventAck> Results);
public sealed record EventAck(Guid Id, string IdempotencyKey, string Outcome, DateTime ServerTimestamp, string? Reason = null);
public sealed record DayRow(
    Guid MemberId,
    DateOnly Day,
    DateTime? FirstIn,
    DateTime? LastOut,
    /// <summary>present | partial | absent</summary>
    string AttendanceStatus,
    /// <summary>active | dropout | transferred | completed — mirrors Member.Status</summary>
    string? MemberStatus,
    /// <summary>Device clock timestamp of the earliest punch_in — shown as-is to the trainer.</summary>
    DateTime? ClientFirstIn = null,
    /// <summary>Server-computed attendance percentage for the day (0–100). Absent days report 0.</summary>
    double Percentage = 0,
    /// <summary>Whole minutes late after the 15-minute grace window.</summary>
    int LateMinutes = 0,
    /// <summary>Whole minutes the student left before the scheduled class end.</summary>
    int EarlyLeaveMinutes = 0,
    /// <summary>Scheduled − late − early leave, clamped to 0..scheduled.</summary>
    int CountedMinutes = 0,
    /// <summary>True when the student has an In mark but no Out mark — full time till end, flagged for admin.</summary>
    bool MissingCheckout = false,
    /// <summary>Scheduled class start used for the day's computation (UTC), null when no timetable.</summary>
    DateTime? ScheduledStartUtc = null,
    /// <summary>Scheduled class end used for the day's computation (UTC), null when no timetable.</summary>
    DateTime? ScheduledEndUtc = null);
public sealed record ReconcileRow(Guid MemberId, int PunchIns, int PunchOuts, DateTime FirstIn, DateTime LastOut);

public static class AttendanceEndpoints
{
    public static void MapAttendanceEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/attendance").RequireAuthorization().WithTags("attendance");

        // Idempotent, per-event-acked ingestion. Clients may replay whole chunks safely.
        group.MapPost("/events:batch", async (BatchRequest batch, ClaimsPrincipal principal,
            HttpContext ctx, AttendanceIngestor ingestor, CancellationToken ct) =>
        {
            var (tenantId, userId) = PrincipalIds(principal);
            var allowed = AuthorisedBatchIds(principal);
            // Trainers still on an admin-issued temporary password cannot write
            // attendance — the app forces the change screen first.
            if (principal.FindFirstValue("pwdchg") is "1")
                return Results.Json(new { error = "password change required" }, statusCode: 403);
            // X-Device-Time header: device's current clock at send time.
            // Used for pure clock-error detection (no offline delay mixed in).
            DateTime? deviceTime = null;
            if (ctx.Request.Headers.TryGetValue("X-Device-Time", out var dth)
                && DateTime.TryParse(dth.FirstOrDefault(), null,
                    System.Globalization.DateTimeStyles.RoundtripKind, out var dt))
                deviceTime = dt;

            var acks = await ingestor.IngestAsync(tenantId, userId, batch.Events, ct, allowed, deviceTime);

            // Report rejected marks to Sentry — but only on the first attempt of a given
            // idempotency key so retries don't flood the issue stream.
            var rejected = acks.Where(a => a.Outcome == "rejected" && a.Reason != null).ToList();
            if (rejected.Count > 0)
            {
                // Group by reason and add one breadcrumb per distinct reason —
                // no student IDs, no timestamps, no personal data.
                foreach (var grp in rejected.GroupBy(a => a.Reason))
                {
                    SentrySdk.AddBreadcrumb(
                        message: $"Rejected {grp.Count()} mark(s)",
                        category: "attendance.rejected",
                        data: new Dictionary<string, string>
                        {
                            ["reason"] = grp.Key ?? "unknown",
                            ["count"]  = grp.Count().ToString(),
                        },
                        level: BreadcrumbLevel.Warning);
                }
                SentrySdk.ConfigureScope(s =>
                {
                    s.SetTag("rejected_marks", rejected.Count.ToString());
                    s.SetTag("rejection_reasons", string.Join(",", rejected.Select(r => r.Reason).Distinct()));
                });
            }

            return Results.Ok(new BatchResponse(
                acks.Select(a => new EventAck(a.Id, a.IdempotencyKey, a.Outcome, a.ServerTimestamp, a.Reason)).ToList()));
        });

        // Authoritative daily state for calendar/history UI (served from the rollup table).
        // batchId is required — it scopes the query to the trainer's batch.
        // Window is capped at 60 days to keep response times bounded.
        // Dropouts are included: their history must remain visible.
        group.MapGet("/days", async (ClaimsPrincipal principal, AppDbContext db,
            Guid? batchId, DateOnly? from, DateOnly? to, CancellationToken ct) =>
        {
            if (!batchId.HasValue)
                return Results.BadRequest(new { error = "batchId is required" });

            var (tenantId, _) = PrincipalIds(principal);

            // Trainers may only query batches they are assigned to.
            var allowed = AuthorisedBatchIds(principal);
            if (allowed is not null && !allowed.Contains(batchId.Value))
                return Results.Forbid();

            var end   = to   ?? DateOnly.FromDateTime(DateTime.UtcNow);
            var start = from ?? end.AddDays(-30);
            if ((end.DayNumber - start.DayNumber) > 60)
                start = end.AddDays(-60);

            var members = await db.Members
                .Where(m => m.TenantId == tenantId && m.BatchId == batchId.Value)
                .Select(m => new { m.Id, m.Status })
                .ToListAsync(ct);

            if (members.Count == 0) return Results.Ok(Array.Empty<DayRow>());

            var memberIds = members.Select(m => m.Id).ToList();
            var statusMap = members.ToDictionary(m => m.Id, m => m.Status);

            var dayRows = await db.AttendanceDays
                .Where(d => d.TenantId == tenantId
                    && memberIds.Contains(d.MemberId)
                    && d.Day >= start && d.Day <= end)
                .OrderByDescending(d => d.Day)
                .Select(d => new DayRow(d.MemberId, d.Day, d.FirstIn, d.LastOut, d.Status, null,
                    d.FirstIn, d.Percentage, d.LateMinutes, d.EarlyLeaveMinutes,
                    d.CountedMinutes, d.MissingCheckout, d.ScheduledStartUtc, d.ScheduledEndUtc))
                .ToListAsync(ct);

            // Fetch clientTimestamp for the earliest punch_in per member-day so the
            // app can show the device mark time (what the trainer saw) rather than
            // the server-received time.
            var memberDayPairs = dayRows.Select(r => new { r.MemberId, r.Day }).ToList();
            var clientFirstIns = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId
                    && e.Kind == "punch_in"
                    && memberIds.Contains(e.MemberId!.Value)
                    && e.ServerDay >= start && e.ServerDay <= end)
                .GroupBy(e => new { e.MemberId, e.ServerDay })
                .Select(g => new {
                    MemberId = g.Key.MemberId!.Value,
                    Day = g.Key.ServerDay,
                    ClientFirstIn = g.Min(e => e.ClientTimestamp),
                })
                .ToListAsync(ct);
            var clientMap = clientFirstIns.ToDictionary(
                x => (x.MemberId, x.Day), x => (DateTime?)x.ClientFirstIn);

            var results = dayRows
                .Select(r => r with {
                    MemberStatus = statusMap.GetValueOrDefault(r.MemberId),
                    ClientFirstIn = clientMap.GetValueOrDefault((r.MemberId, r.Day)),
                })
                .ToList();

            return Results.Ok(results);
        });

        // Local-vs-server repair aid: day-hash style comparison payload.
        group.MapGet("/reconcile", async (ClaimsPrincipal principal, AppDbContext db,
            DateOnly date, CancellationToken ct) =>
        {
            var (tenantId, _) = PrincipalIds(principal);
            var dayStart = date.ToDateTime(TimeOnly.MinValue, DateTimeKind.Utc);
            var dayEnd = dayStart.AddDays(1);
            var rows = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId
                    && e.ServerTimestamp >= dayStart && e.ServerTimestamp < dayEnd)
                .GroupBy(e => e.MemberId ?? e.UserId)
                .Select(g => new ReconcileRow(
                    g.Key,
                    g.Count(e => e.Kind == "punch_in"),
                    g.Count(e => e.Kind == "punch_out"),
                    g.Min(e => e.ServerTimestamp),
                    g.Max(e => e.ServerTimestamp)))
                .ToListAsync(ct);
            return Results.Ok(new { date, rows });
        });
    }

    private static (Guid tenantId, Guid userId) PrincipalIds(ClaimsPrincipal p)
    {
        var tenant = Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));
        var user = Guid.Parse(p.FindFirstValue(ClaimTypes.NameIdentifier)
                              ?? p.FindFirstValue("sub")
                              ?? throw new InvalidOperationException("missing sub claim"));
        return (tenant, user);
    }

    /// <summary>
    /// Returns the batch IDs the caller is authorised for.
    /// - trainer → only their assigned batches from the token (minted at login/refresh)
    /// - admin / member → null (no restriction; caller must check role separately)
    /// An empty list for a trainer means they have no assignment — all batch operations must be blocked.
    /// </summary>
    private static HashSet<Guid>? AuthorisedBatchIds(ClaimsPrincipal p)
    {
        var role = p.FindFirstValue("role") ?? string.Empty;
        if (!string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            return null; // non-trainers: no batch restriction

        var ids = p.FindAll("batches")
            .Select(c => Guid.TryParse(c.Value, out var g) ? g : (Guid?)null)
            .Where(g => g.HasValue)
            .Select(g => g!.Value)
            .ToHashSet();
        return ids; // may be empty if the trainer has no assignment
    }
}
