using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Attendance;

/// <summary>
/// Session lifecycle endpoints.
///
/// POST /v1/attendance/sessions/end — Trainer signals that a session for a
///   batch on a given IST day is closed. The ingestor will reject any
///   attendance events for that (batch, day) pair that arrive after this call.
///
/// GET  /v1/attendance/sessions/ended — Query whether a session has been ended.
///   Used by the app on restart to sync server-side session-end state.
/// </summary>
public sealed record EndSessionRequest(Guid BatchId, DateOnly IstDay);
public sealed record SessionEndedResponse(bool Ended, DateTime? EndedAt);

public static class SessionEndpoints
{
    public static void MapSessionEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/attendance/sessions").RequireAuthorization().WithTags("attendance");

        // ── POST /end ─────────────────────────────────────────────────────────
        // Idempotent: calling it twice returns 200 both times.
        group.MapPost("/end", async (EndSessionRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            if (req.BatchId == Guid.Empty)
                return Results.BadRequest(new { error = "batchId required" });

            var tenantId = Guid.Parse(principal.FindFirstValue("tenant")
                ?? throw new InvalidOperationException("missing tenant claim"));
            var userId = Guid.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)
                ?? principal.FindFirstValue("sub")
                ?? throw new InvalidOperationException("missing sub claim"));

            // Trainers may only end sessions for batches they're assigned to.
            var role = principal.FindFirstValue("role") ?? string.Empty;
            if (string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            {
                var assigned = principal.FindAll("batches")
                    .Select(c => Guid.TryParse(c.Value, out var g) ? g : (Guid?)null)
                    .Where(g => g.HasValue).Select(g => g!.Value).ToHashSet();
                if (!assigned.Contains(req.BatchId))
                    return Results.Forbid();
            }

            // Idempotent insert.
            var existing = await db.SessionEnds
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == req.BatchId
                    && s.IstDay == req.IstDay, ct);

            DateTime endedAt;
            if (existing is null)
            {
                endedAt = clock.UtcNow;
                db.SessionEnds.Add(new SessionEnd
                {
                    TenantId = tenantId,
                    UserId   = userId,
                    BatchId  = req.BatchId,
                    IstDay   = req.IstDay,
                    EndedAt  = endedAt,
                });
                await db.SaveChangesAsync(ct);
            }
            else
            {
                endedAt = existing.EndedAt;
            }

            return Results.Ok(new SessionEndedResponse(true, endedAt));
        });

        // ── GET /ended ────────────────────────────────────────────────────────
        group.MapGet("/ended", async (ClaimsPrincipal principal, AppDbContext db,
            Guid? batchId, DateOnly? istDay, CancellationToken ct) =>
        {
            if (!batchId.HasValue || !istDay.HasValue)
                return Results.BadRequest(new { error = "batchId and istDay required" });

            var tenantId = Guid.Parse(principal.FindFirstValue("tenant")
                ?? throw new InvalidOperationException("missing tenant claim"));

            var row = await db.SessionEnds
                .FirstOrDefaultAsync(s => s.TenantId == tenantId
                    && s.BatchId == batchId.Value
                    && s.IstDay == istDay.Value, ct);

            return Results.Ok(new SessionEndedResponse(row is not null, row?.EndedAt));
        });
    }
}
