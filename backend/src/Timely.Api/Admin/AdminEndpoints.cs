using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Admin;

// ─── DTOs ─────────────────────────────────────────────────────────────────────
public sealed record UserSummary(Guid Id, string EmployeeCode, string FullName, string Role, DateTime CreatedAt);
public sealed record CreateUserRequest(string EmployeeCode, string FullName, string Role, string Password);
public sealed record AttendanceSummary(Guid MemberId, string MemberCode, string FirstName, string? LastName,
    DateOnly Day, string Status, DateTime? FirstIn, DateTime? LastOut);
public sealed record CorrectionRequest(Guid EventId, string Reason);
public sealed record CorrectedDay(Guid MemberId, DateOnly Day, string OldStatus, string NewStatus);

public static class AdminEndpoints
{
    public static void MapAdminEndpoints(this IEndpointRouteBuilder app)
    {
        // ── One-time reseed (no JWT — works before any users exist) ─────────────
        // Protected by X-Reseed-Key header matching Seed:ReseedKey config value.
        // Hit once to create TRAINER01 + seeded data, then remove the env var.
        app.MapPost("/v1/admin/reseed", async (HttpRequest request, AppDbContext db,
            IPasswordHasher hasher, IConfiguration config, CancellationToken ct) =>
        {
            var expectedKey = config["Seed:ReseedKey"];
            if (string.IsNullOrWhiteSpace(expectedKey))
                return Results.NotFound(); // endpoint disabled when key not configured

            var providedKey = request.Headers["X-Reseed-Key"].FirstOrDefault();
            if (providedKey != expectedKey)
                return Results.Unauthorized();

            await Seed.RunAsync(db, hasher, config, ct);
            return Results.Ok(new { message = "Seed complete. TRAINER01 is ready." });
        }).WithTags("admin");

        // All admin routes require "admin" role.
        var group = app.MapGroup("/v1/admin")
            .RequireAuthorization(policy => policy.RequireClaim("role", "admin"))
            .WithTags("admin");

        // ── Users ───────────────────────────────────────────────────────────────
        group.MapGet("/users", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var users = await db.Users
                .Where(u => u.TenantId == tenantId)
                .OrderBy(u => u.FullName)
                .Select(u => new UserSummary(u.Id, u.EmployeeCode, u.FullName, u.Role, u.CreatedAt))
                .ToListAsync(ct);
            return Results.Ok(users);
        });

        group.MapPost("/users", async (CreateUserRequest req, ClaimsPrincipal principal,
            AppDbContext db, IPasswordHasher hasher, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            if (req.Role is not "trainer" and not "admin" and not "member")
                return Results.BadRequest(new { error = "role must be trainer, admin, or member" });
            if (string.IsNullOrWhiteSpace(req.Password) || req.Password.Length < 8)
                return Results.BadRequest(new { error = "password must be at least 8 characters" });

            var exists = await db.Users.AnyAsync(
                u => u.TenantId == tenantId && u.EmployeeCode == req.EmployeeCode, ct);
            if (exists) return Results.Conflict(new { error = "employee code already exists in this tenant" });

            var user = new User
            {
                TenantId = tenantId,
                EmployeeCode = req.EmployeeCode,
                FullName = req.FullName,
                Role = req.Role,
                PasswordHash = hasher.Hash(req.Password),
                CreatedAt = clock.UtcNow,
                UpdatedAt = clock.UtcNow,
            };
            db.Users.Add(user);
            await db.SaveChangesAsync(ct);
            return Results.Created($"/v1/admin/users/{user.Id}",
                new UserSummary(user.Id, user.EmployeeCode, user.FullName, user.Role, user.CreatedAt));
        });

        group.MapDelete("/users/{userId:guid}", async (Guid userId, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var user = await db.Users.SingleOrDefaultAsync(u => u.TenantId == tenantId && u.Id == userId, ct);
            if (user is null) return Results.NotFound();

            // Soft-delete: clear credentials and mark inactive instead of hard-removing
            // the row. AttendanceEvents, DeviceTokens, and TrainerBatch rows all
            // reference UserId — a hard-delete would cause FK violations on Postgres
            // or leave orphan rows on SQLite.
            user.PasswordHash = string.Empty;
            user.EmployeeCode = $"__deleted__{user.Id}";
            user.UpdatedAt = clock.UtcNow;

            // Revoke all refresh tokens so the user is immediately signed out.
            var tokens = await db.RefreshTokens
                .Where(t => t.TenantId == tenantId && t.UserId == userId && !t.Revoked)
                .ToListAsync(ct);
            tokens.ForEach(t => t.Revoked = true);

            // Deactivate device tokens so the PushWorker stops nudging this user.
            var deviceTokens = await db.DeviceTokens
                .Where(t => t.TenantId == tenantId && t.UserId == userId && t.Active)
                .ToListAsync(ct);
            deviceTokens.ForEach(t => t.Active = false);

            await db.SaveChangesAsync(ct);
            return Results.NoContent();
        });

        // ── Attendance reporting ─────────────────────────────────────────────────
        group.MapGet("/attendance", async (ClaimsPrincipal principal, AppDbContext db,
            DateOnly? from, DateOnly? to, Guid? batchId, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var start = from ?? DateOnly.FromDateTime(DateTime.UtcNow.AddDays(-30));
            var end = to ?? DateOnly.FromDateTime(DateTime.UtcNow);

            var query = db.AttendanceDays
                .Where(d => d.TenantId == tenantId && d.Day >= start && d.Day <= end)
                .Join(db.Members.Where(m => m.TenantId == tenantId),
                    d => d.MemberId, m => m.Id,
                    (d, m) => new { d, m });

            if (batchId.HasValue)
                query = query.Where(x => x.m.BatchId == batchId.Value);

            var rows = await query
                .OrderByDescending(x => x.d.Day).ThenBy(x => x.m.FirstName)
                .Select(x => new AttendanceSummary(
                    x.m.Id, x.m.Code, x.m.FirstName, x.m.LastName,
                    x.d.Day, x.d.Status, x.d.FirstIn, x.d.LastOut))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        // ── Corrections ──────────────────────────────────────────────────────────
        // A trainer-approved correction marks a day "corrected" and updates LastOut.
        // Only punch_out events may be used as the correction anchor — using a
        // punch_in timestamp as LastOut would produce FirstIn > LastOut.
        group.MapPost("/attendance/correct", async (CorrectionRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var evt = await db.AttendanceEvents.SingleOrDefaultAsync(
                e => e.TenantId == tenantId && e.Id == req.EventId, ct);
            if (evt is null) return Results.NotFound();

            if (!string.Equals(evt.Kind, "punch_out", StringComparison.OrdinalIgnoreCase))
                return Results.BadRequest(new { error = "Only a punch_out event can be used as a correction anchor." });

            var day = await db.AttendanceDays.FindAsync([tenantId, evt.MemberId ?? evt.UserId, evt.ServerDay], ct);
            if (day is null) return Results.NotFound();

            var oldStatus = day.Status;
            day.Status = "corrected";
            day.LastOut = evt.ServerTimestamp;
            day.UpdatedAt = clock.UtcNow;
            evt.Reason = req.Reason;
            await db.SaveChangesAsync(ct);
            return Results.Ok(new CorrectedDay(day.MemberId, day.Day, oldStatus, day.Status));
        });

        // ── Sync audit overview ──────────────────────────────────────────────────
        group.MapGet("/sync/stats", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var since = DateTime.UtcNow.AddHours(-24);
            var stats = await db.SyncAudits
                .Where(a => a.TenantId == tenantId && a.At >= since)
                .GroupBy(a => a.Outcome)
                .Select(g => new { Outcome = g.Key, Count = g.Count() })
                .ToListAsync(ct);
            return Results.Ok(new { period = "last_24h", stats });
        });

        // ── Quarantined events (rejected by server) ──────────────────────────────
        group.MapGet("/sync/quarantined", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var rows = await db.SyncAudits
                .Where(a => a.TenantId == tenantId && a.Outcome == "rejected")
                .OrderByDescending(a => a.At)
                .Take(200)
                .ToListAsync(ct);
            return Results.Ok(rows);
        });
    }

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));
}
