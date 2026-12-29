using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;

namespace Timely.Api.Sync;

public sealed record CenterDto(Guid Id, string Code, string Name, double? Latitude, double? Longitude,
    double? GeofenceRadiusMeters, DateTime UpdatedAt);
public sealed record BatchDto(Guid Id, string Code, string Name, Guid CenterId, DateOnly StartsOn, DateOnly? EndsOn,
    DateTime UpdatedAt, TimeOnly? ScheduledStartTime = null, TimeOnly? ScheduledEndTime = null);
public sealed record MemberDto(Guid Id, string Code, string FirstName, string? LastName, Guid BatchId,
    string? Status, double? AttendancePercentage, DateTime UpdatedAt);

public sealed record ReferenceResponse(
    IReadOnlyList<CenterDto> Centers,
    IReadOnlyList<BatchDto> Batches,
    IReadOnlyList<MemberDto> Members,
    DateTime Cursor,
    Guid? NextAfterId,
    bool HasMore,
    /// <summary>Member IDs removed from this tenant since the cursor. App should soft-delete these locally.</summary>
    IReadOnlyList<Guid>? DeletedMemberIds = null);

public static class ReferenceEndpoints
{
    private const int DefaultPageSize = 500;
    private const int MaxPageSize = 1_000;

    public static void MapReferenceEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/sync").RequireAuthorization().WithTags("sync");

        group.MapGet("/reference", async (
            ClaimsPrincipal principal, AppDbContext db,
            DateTime? since,
            Guid? afterId,
            Guid? batchId,       // further scope: return members of this one batch only
            int? pageSize,
            CancellationToken ct) =>
        {
            var tenant = Guid.Parse(principal.FindFirstValue("tenant")
                ?? throw new InvalidOperationException("missing tenant claim"));

            // ── Determine which batches this caller may see ──────────────────
            // Trainers: only their assigned batches (from the token).
            // Admins/others: all batches in the tenant.
            var role = principal.FindFirstValue("role") ?? string.Empty;
            HashSet<Guid>? assignedBatchIds = null;
            if (string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            {
                assignedBatchIds = principal.FindAll("batches")
                    .Select(c => Guid.TryParse(c.Value, out var g) ? g : (Guid?)null)
                    .Where(g => g.HasValue).Select(g => g!.Value)
                    .ToHashSet();
            }

            // If a specific batchId was requested, verify the trainer is assigned to it.
            if (batchId.HasValue && assignedBatchIds is not null
                && !assignedBatchIds.Contains(batchId.Value))
            {
                // Return an empty payload — the client will handle the "no assignment" state.
                return Results.Ok(new ReferenceResponse([], [], [], since ?? DateTime.MinValue, null, false));
            }

            var cursor = since ?? DateTime.MinValue;
            var limit  = Math.Min(pageSize ?? DefaultPageSize, MaxPageSize);

            // ── Centers: only centres that host at least one assigned batch ──
            IQueryable<Domain.Center> centerQ = db.Centers.Where(c => c.TenantId == tenant && c.UpdatedAt > cursor);
            if (assignedBatchIds is not null)
            {
                var assignedCenterIds = await db.Batches
                    .Where(b => b.TenantId == tenant && assignedBatchIds.Contains(b.Id))
                    .Select(b => b.CenterId)
                    .Distinct()
                    .ToListAsync(ct);
                centerQ = centerQ.Where(c => assignedCenterIds.Contains(c.Id));
            }
            var centers = await centerQ
                .OrderBy(c => c.UpdatedAt).ThenBy(c => c.Id)
                .Select(c => new CenterDto(c.Id, c.Code, c.Name, c.Latitude, c.Longitude,
                    c.GeofenceRadiusMeters, c.UpdatedAt))
                .ToListAsync(ct);

            // ── Batches: only assigned ones for trainers ─────────────────────
            IQueryable<Domain.Batch> batchQ = db.Batches
                .Where(b => b.TenantId == tenant && b.UpdatedAt > cursor);
            if (assignedBatchIds is not null)
                batchQ = batchQ.Where(b => assignedBatchIds.Contains(b.Id));

            var batches = await batchQ
                .OrderBy(b => b.UpdatedAt).ThenBy(b => b.Id)
                .Select(b => new BatchDto(b.Id, b.Code, b.Name, b.CenterId,
                    b.StartsOn, b.EndsOn, b.UpdatedAt,
                    b.ScheduledStartTime, b.ScheduledEndTime))
                .ToListAsync(ct);

            // ── Members: scoped to assignment + optional batchId filter ──────
            IQueryable<Domain.Member> memberQ = db.Members.Where(m => m.TenantId == tenant);

            if (assignedBatchIds is not null)
                memberQ = memberQ.Where(m => assignedBatchIds.Contains(m.BatchId));

            if (batchId.HasValue)
                memberQ = memberQ.Where(m => m.BatchId == batchId.Value);

            memberQ = afterId.HasValue
                ? memberQ.Where(m => m.UpdatedAt > cursor
                    || (m.UpdatedAt == cursor && m.Id.CompareTo(afterId.Value) > 0))
                : memberQ.Where(m => m.UpdatedAt > cursor);

            var members = await memberQ
                .OrderBy(m => m.UpdatedAt).ThenBy(m => m.Id)
                .Take(limit + 1)
                .Select(m => new MemberDto(m.Id, m.Code, m.FirstName, m.LastName,
                    m.BatchId, m.Status, m.AttendancePercentage, m.UpdatedAt))
                .ToListAsync(ct);

            var hasMore = members.Count > limit;
            if (hasMore) members.RemoveAt(members.Count - 1);

            var candidates = new List<DateTime> { cursor };
            if (centers.LastOrDefault()?.UpdatedAt is { } cMax) candidates.Add(cMax);
            if (batches.LastOrDefault()?.UpdatedAt is { } bMax)  candidates.Add(bMax);
            if (members.LastOrDefault()?.UpdatedAt is { } mMax)  candidates.Add(mMax);
            var nextCursor = candidates.Max();
            Guid? nextAfterId = hasMore ? members.LastOrDefault()?.Id : null;

            return Results.Ok(new ReferenceResponse(
                centers, batches, members, nextCursor, nextAfterId, hasMore,
                DeletedMemberIds: [])); // future: populate from a deletions log table
        });
    }
}
