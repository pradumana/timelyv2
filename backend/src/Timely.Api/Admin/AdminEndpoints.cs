using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Timely.Api.Workers;

namespace Timely.Api.Admin;

// ─── DTOs ─────────────────────────────────────────────────────────────────────
public sealed record UserSummary(Guid Id, string EmployeeCode, string FullName, string Role, DateTime CreatedAt);
public sealed record CreateUserRequest(string? EmployeeCode, string? FullName, string? Role, string? Password);
public sealed record AttendanceSummary(Guid MemberId, string MemberCode, string FirstName, string? LastName,
    DateOnly Day, string Status, DateTime? FirstIn, DateTime? LastOut,
    double Percentage = 0, int LateMinutes = 0, int EarlyLeaveMinutes = 0, int CountedMinutes = 0,
    bool MissingCheckout = false, DateTime? ScheduledStartUtc = null, DateTime? ScheduledEndUtc = null);
public sealed record AttendanceReport(IReadOnlyList<AttendanceSummary> Rows, int Page, int PageSize, int Total);
public sealed record CorrectionRequest(Guid EventId, string? Reason);
public sealed record CorrectedDay(Guid MemberId, DateOnly Day, string OldStatus, string NewStatus);

// ── Admin time correction with edit history ───────────────────────────────────
public sealed record CorrectTimesRequest(Guid? MemberId, DateOnly? Day,
    DateTime? FirstIn, DateTime? LastOut, string? Reason);
public sealed record CorrectTimesResponse(Guid MemberId, DateOnly Day, string Status,
    double Percentage, int LateMinutes, int EarlyLeaveMinutes, int CountedMinutes, bool MissingCheckout);
public sealed record CorrectionHistoryRow(Guid MemberId, DateOnly Day, Guid ActorUserId,
    DateTime? OldFirstIn, DateTime? NewFirstIn, DateTime? OldLastOut, DateTime? NewLastOut,
    double OldPercentage, double NewPercentage, string? Reason, DateTime CreatedAt);

public sealed record BatchRef(Guid Id, string Code, string Name);
public sealed record TrainerSummary(Guid Id, string EmployeeCode, string FullName, DateTime CreatedAt,
    IReadOnlyList<BatchRef> AssignedBatches);
public sealed record AssignBatchRequest(Guid? BatchId);
public sealed record TrainerAssignment(Guid TrainerId, Guid BatchId, DateTime AssignedAt);

public sealed record CenterDto(Guid Id, string Code, string Name, double? Latitude, double? Longitude,
    double? GeofenceRadiusMeters);
public sealed record CreateCenterRequest(string? Code, string? Name,
    double? Latitude, double? Longitude, double? GeofenceRadiusMeters);

public sealed record BatchRow(Guid Id, string Code, string Name, Guid CenterId, string CenterCode, string CenterName,
    DateOnly StartsOn, DateOnly? EndsOn, int MemberCount, int TrainerCount, DateTime UpdatedAt,
    TimeOnly? ScheduledStartTime = null, TimeOnly? ScheduledEndTime = null);
public sealed record CreateBatchRequest(string? Code, string? Name, Guid? CenterId, DateOnly? StartsOn, DateOnly? EndsOn,
    TimeOnly? ScheduledStartTime = null, TimeOnly? ScheduledEndTime = null);
public sealed record UpdateBatchRequest(string? Name, Guid? CenterId, DateOnly? StartsOn, DateOnly? EndsOn,
    TimeOnly? ScheduledStartTime = null, TimeOnly? ScheduledEndTime = null);

/// <summary>End must be strictly after start — overnight sessions are not supported.</summary>
public static class BatchScheduleRule
{
    public static bool IsValid(TimeOnly? start, TimeOnly? end) =>
        !start.HasValue || !end.HasValue || end.Value > start.Value;
}

public sealed record MemberRow(Guid Id, string Code, string FirstName, string? LastName, string? Status,
    Guid BatchId, DateTime UpdatedAt);
public sealed record MemberPage(IReadOnlyList<MemberRow> Items, int Page, int PageSize, int Total);
public sealed record CreateMemberRequest(string? Code, string? FirstName, string? LastName, string? Status);
public sealed record UpdateMemberRequest(string? FirstName, string? LastName, string? Status);

public sealed record Paged<T>(IReadOnlyList<T> Items, int Page, int PageSize, int Total);

// ── Excel upload DTOs ──────────────────────────────────────────────────────────
public sealed record UploadMemberRow(string? Name, string? Afid);
public sealed record UploadMembersRequest(List<UploadMemberRow> Rows);
public sealed record UploadRowResult(int RowNumber, string Afid, string Name, string Status, string? Note);
public sealed record UploadMembersResponse(List<UploadRowResult> Results);

public static class AdminEndpoints
{
    private const int MaxPageSize = 500;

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
            return Results.Ok(new { message = "Seed complete. TRAINER01 and ADMIN01 are ready." });
        }).WithTags("admin");

        // All admin routes require "admin" role.
        var group = app.MapGroup("/v1/admin")
            .RequireAuthorization(policy => policy.RequireClaim("role", "admin"))
            .WithTags("admin");

        // ── Users ───────────────────────────────────────────────────────────────
        group.MapGet("/users", async (ClaimsPrincipal principal, AppDbContext db,
            string? role, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var q = db.Users.Where(u => u.TenantId == tenantId
                && !u.EmployeeCode.StartsWith("__deleted__"));
            if (!string.IsNullOrWhiteSpace(role))
                q = q.Where(u => u.Role == role);
            var users = await q
                .OrderBy(u => u.FullName)
                .Select(u => new UserSummary(u.Id, u.EmployeeCode, u.FullName, u.Role, u.CreatedAt))
                .ToListAsync(ct);
            return Results.Ok(users);
        });

        group.MapPost("/users", async (CreateUserRequest req, ClaimsPrincipal principal,
            AppDbContext db, IPasswordHasher hasher, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var employeeCode = req.EmployeeCode?.Trim();
            var fullName = req.FullName?.Trim();
            var password = req.Password ?? string.Empty;

            if (req.Role is not "trainer" and not "admin" and not "member")
                return Results.BadRequest(new { error = "role must be trainer, admin, or member" });
            if (string.IsNullOrWhiteSpace(employeeCode) || string.IsNullOrWhiteSpace(fullName))
                return Results.BadRequest(new { error = "employeeCode and fullName are required" });
            if (employeeCode.StartsWith("__deleted__", StringComparison.Ordinal))
                return Results.BadRequest(new { error = "employeeCode is reserved" });
            if (password.Length < 8)
                return Results.BadRequest(new { error = "password must be at least 8 characters" });

            var exists = await db.Users.AnyAsync(
                u => u.TenantId == tenantId && u.EmployeeCode == employeeCode, ct);
            if (exists) return Results.Conflict(new { error = "employee code already exists in this tenant" });

            var user = new User
            {
                TenantId = tenantId,
                EmployeeCode = employeeCode,
                FullName = fullName,
                Role = req.Role,
                PasswordHash = hasher.Hash(password),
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
            var currentId = Guid.Parse(principal.FindFirstValue("sub")
                ?? throw new InvalidOperationException("missing sub claim"));
            if (userId == currentId)
                return Results.BadRequest(new { error = "an admin cannot delete their own account" });

            var user = await db.Users.SingleOrDefaultAsync(u => u.TenantId == tenantId && u.Id == userId, ct);
            if (user is null) return Results.NotFound();

            // Soft-delete: clear credentials and mark inactive instead of hard-removing
            // the row. AttendanceEvents, DeviceTokens, and TrainerBatch rows all
            // reference UserId — a hard-delete would cause FK violations on Postgres
            // or leave orphan rows on SQLite.
            user.PasswordHash = string.Empty;
            user.EmployeeCode = $"__deleted__{user.Id}";
            user.UpdatedAt = clock.UtcNow;

            // Close any active batch assignment so the trainer immediately loses
            // visibility of that batch's students and sessions.
            var assignments = await db.TrainerBatches
                .Where(tb => tb.TenantId == tenantId && tb.TrainerId == userId && tb.RemovedAt == null)
                .ToListAsync(ct);
            assignments.ForEach(tb => tb.RemovedAt = clock.UtcNow);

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

        // ── Trainers + batch assignment control ─────────────────────────────────
        // Two round trips total: one for trainers, one for the active assignment
        // map joined to batch codes. Assembled in memory — no per-trainer queries.
        group.MapGet("/trainers", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var trainers = await db.Users
                .Where(u => u.TenantId == tenantId && u.Role == "trainer"
                    && !u.EmployeeCode.StartsWith("__deleted__"))
                .OrderBy(u => u.FullName)
                .Select(u => new { u.Id, u.EmployeeCode, u.FullName, u.CreatedAt })
                .ToListAsync(ct);

            var assignments = await (
                from tb in db.TrainerBatches
                join b in db.Batches on tb.BatchId equals b.Id
                where tb.TenantId == tenantId && b.TenantId == tenantId && tb.RemovedAt == null
                select new { tb.TrainerId, BatchId = b.Id, b.Code, b.Name })
                .ToListAsync(ct);

            var byTrainer = assignments.ToLookup(a => a.TrainerId);
            var result = trainers.Select(t => new TrainerSummary(
                t.Id, t.EmployeeCode, t.FullName, t.CreatedAt,
                byTrainer[t.Id].Select(a => new BatchRef(a.BatchId, a.Code, a.Name)).ToList()));
            return Results.Ok(result);
        });

        // Assign a trainer to a batch. Takes effect on the trainer's next token
        // refresh (≤15 min) because batch scope rides in the access token.
        group.MapPost("/trainers/{trainerId:guid}/batches", async (
            Guid trainerId, AssignBatchRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            if (req?.BatchId is not { } batchId)
                return Results.BadRequest(new { error = "batchId is required" });

            var trainer = await db.Users
                .Where(u => u.TenantId == tenantId && u.Id == trainerId
                    && !u.EmployeeCode.StartsWith("__deleted__"))
                .Select(u => new { u.Id, u.Role })
                .SingleOrDefaultAsync(ct);
            if (trainer is null) return Results.NotFound(new { error = "trainer not found" });
            if (trainer.Role != "trainer")
                return Results.BadRequest(new { error = "batch assignment requires a user with role trainer" });

            var batchExists = await db.Batches
                .AnyAsync(b => b.TenantId == tenantId && b.Id == batchId, ct);
            if (!batchExists) return Results.NotFound(new { error = "batch not found" });

            var already = await db.TrainerBatches.AnyAsync(
                tb => tb.TenantId == tenantId && tb.TrainerId == trainerId
                    && tb.BatchId == batchId && tb.RemovedAt == null, ct);
            if (already) return Results.Conflict(new { error = "trainer is already assigned to this batch" });

            var row = new TrainerBatch
            {
                TenantId = tenantId, TrainerId = trainerId, BatchId = batchId,
                AssignedAt = clock.UtcNow,
            };
            db.TrainerBatches.Add(row);
            await db.SaveChangesAsync(ct);
            return Results.Created($"/v1/admin/trainers/{trainerId}/batches",
                new TrainerAssignment(trainerId, batchId, row.AssignedAt));
        });

        group.MapDelete("/trainers/{trainerId:guid}/batches/{batchId:guid}", async (
            Guid trainerId, Guid batchId, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var row = await db.TrainerBatches.SingleOrDefaultAsync(
                tb => tb.TenantId == tenantId && tb.TrainerId == trainerId
                    && tb.BatchId == batchId && tb.RemovedAt == null, ct);
            if (row is null) return Results.NotFound(new { error = "no active assignment for this trainer and batch" });

            row.RemovedAt = clock.UtcNow; // history preserved; unique partial index frees re-assignment
            await db.SaveChangesAsync(ct);
            return Results.NoContent();
        });

        // ── Centers ──────────────────────────────────────────────────────────────
        group.MapGet("/centers", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var rows = await db.Centers
                .Where(c => c.TenantId == tenantId)
                .OrderBy(c => c.Code)
                .Select(c => new CenterDto(c.Id, c.Code, c.Name, c.Latitude, c.Longitude, c.GeofenceRadiusMeters))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        group.MapPost("/centers", async (CreateCenterRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var code = req?.Code?.Trim();
            var name = req?.Name?.Trim();
            if (string.IsNullOrWhiteSpace(code) || string.IsNullOrWhiteSpace(name))
                return Results.BadRequest(new { error = "code and name are required" });
            if (req!.Latitude is < -90 or > 90 || req.Longitude is < -180 or > 180)
                return Results.BadRequest(new { error = "latitude/longitude out of range" });
            if (req.GeofenceRadiusMeters is < 10 or > 100_000)
                return Results.BadRequest(new { error = "geofenceRadiusMeters must be between 10 and 100000" });

            var exists = await db.Centers.AnyAsync(c => c.TenantId == tenantId && c.Code == code, ct);
            if (exists) return Results.Conflict(new { error = "center code already exists in this tenant" });

            var center = new Center
            {
                TenantId = tenantId, Code = code, Name = name,
                Latitude = req.Latitude, Longitude = req.Longitude,
                GeofenceRadiusMeters = req.GeofenceRadiusMeters,
                UpdatedAt = clock.UtcNow,
            };
            db.Centers.Add(center);
            await db.SaveChangesAsync(ct);
            return Results.Created($"/v1/admin/centers/{center.Id}",
                new CenterDto(center.Id, center.Code, center.Name, center.Latitude, center.Longitude,
                    center.GeofenceRadiusMeters));
        });

        group.MapPatch("/centers/{centerId:guid}", async (
            Guid centerId, CreateCenterRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var center = await db.Centers.SingleOrDefaultAsync(c => c.TenantId == tenantId && c.Id == centerId, ct);
            if (center is null) return Results.NotFound();
            var code = req?.Code?.Trim();
            var name = req?.Name?.Trim();
            if (!string.IsNullOrWhiteSpace(code)) center.Code = code;
            if (!string.IsNullOrWhiteSpace(name)) center.Name = name;
            if (req?.Latitude is { } lat) center.Latitude = lat;
            if (req?.Longitude is { } lon) center.Longitude = lon;
            if (req?.GeofenceRadiusMeters is { } rad) center.GeofenceRadiusMeters = rad;
            center.UpdatedAt = clock.UtcNow;
            await db.SaveChangesAsync(ct);
            return Results.Ok(new CenterDto(center.Id, center.Code, center.Name,
                center.Latitude, center.Longitude, center.GeofenceRadiusMeters));
        });

        // ── Batches ──────────────────────────────────────────────────────────────
        // Aggregates (member/trainer counts) translate to correlated subqueries —
        // one SQL statement, no N+1, no client-side loop over batches.
        group.MapGet("/batches", async (ClaimsPrincipal principal, AppDbContext db, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var rows = await db.Batches
                .Where(b => b.TenantId == tenantId)
                .OrderBy(b => b.Code)
                .Select(b => new BatchRow(
                    b.Id, b.Code, b.Name, b.CenterId,
                    b.Center!.Code, b.Center!.Name,
                    b.StartsOn, b.EndsOn,
                    db.Members.Count(m => m.TenantId == tenantId && m.BatchId == b.Id),
                    db.TrainerBatches.Count(tb => tb.TenantId == tenantId
                        && tb.BatchId == b.Id && tb.RemovedAt == null),
                    b.UpdatedAt, b.ScheduledStartTime, b.ScheduledEndTime))
                .ToListAsync(ct);
            return Results.Ok(rows);
        });

        group.MapPost("/batches", async (CreateBatchRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var code = req?.Code?.Trim();
            var name = req?.Name?.Trim();
            if (string.IsNullOrWhiteSpace(code) || string.IsNullOrWhiteSpace(name))
                return Results.BadRequest(new { error = "code and name are required" });
            if (req!.CenterId is not { } centerId)
                return Results.BadRequest(new { error = "centerId is required" });

            var centerExists = await db.Centers
                .AnyAsync(c => c.TenantId == tenantId && c.Id == centerId, ct);
            if (!centerExists) return Results.BadRequest(new { error = "centerId does not exist in this tenant" });

            var duplicate = await db.Batches
                .AnyAsync(b => b.TenantId == tenantId && b.Code == code, ct);
            if (duplicate) return Results.Conflict(new { error = "batch code already exists in this tenant" });

            var startsOn = req.StartsOn ?? DateOnly.FromDateTime(clock.UtcNow);
            if (req.EndsOn.HasValue && req.EndsOn.Value < startsOn)
                return Results.BadRequest(new { error = "endsOn cannot be before startsOn" });
            if (!BatchScheduleRule.IsValid(req.ScheduledStartTime, req.ScheduledEndTime))
                return Results.BadRequest(new { error = "scheduled end time must be after the start time — overnight sessions are not supported" });

            var batch = new Batch
            {
                TenantId = tenantId, Code = code, Name = name,
                CenterId = centerId, StartsOn = startsOn, EndsOn = req.EndsOn,
                ScheduledStartTime = req.ScheduledStartTime,
                ScheduledEndTime   = req.ScheduledEndTime,
                UpdatedAt = clock.UtcNow,
            };
            db.Batches.Add(batch);
            await db.SaveChangesAsync(ct);
            return Results.Created($"/v1/admin/batches/{batch.Id}",
                new BatchRef(batch.Id, batch.Code, batch.Name));
        });

        // Partial update. Every touch bumps UpdatedAt so trainers' reference sync
        // sees the change on their next delta pull (cursor is UpdatedAt-based).
        group.MapPatch("/batches/{batchId:guid}", async (
            Guid batchId, UpdateBatchRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var batch = await db.Batches
                .SingleOrDefaultAsync(b => b.TenantId == tenantId && b.Id == batchId, ct);
            if (batch is null) return Results.NotFound();

            if (!string.IsNullOrWhiteSpace(req?.Name)) batch.Name = req.Name.Trim();
            if (req?.CenterId is { } centerId)
            {
                var ok = await db.Centers.AnyAsync(c => c.TenantId == tenantId && c.Id == centerId, ct);
                if (!ok) return Results.BadRequest(new { error = "centerId does not exist in this tenant" });
                batch.CenterId = centerId;
            }
            if (req!.StartsOn.HasValue) batch.StartsOn = req.StartsOn.Value;
            if (req.EndsOn.HasValue)
            {
                batch.EndsOn = req.EndsOn.Value;
                if (batch.EndsOn < batch.StartsOn)
                    return Results.BadRequest(new { error = "endsOn cannot be before startsOn" });
            }
            // Schedule: null means "clear the constraint"; missing (not provided) leaves unchanged.
            if (req.ScheduledStartTime.HasValue) batch.ScheduledStartTime = req.ScheduledStartTime.Value;
            if (req.ScheduledEndTime.HasValue)   batch.ScheduledEndTime   = req.ScheduledEndTime.Value;
            if (!BatchScheduleRule.IsValid(batch.ScheduledStartTime, batch.ScheduledEndTime))
                return Results.BadRequest(new { error = "scheduled end time must be after the start time — overnight sessions are not supported" });
            batch.UpdatedAt = clock.UtcNow;
            await db.SaveChangesAsync(ct);
            return Results.Ok(new BatchRef(batch.Id, batch.Code, batch.Name));
        });

        // ── Students (members) per batch ─────────────────────────────────────────
        group.MapGet("/batches/{batchId:guid}/members", async (
            Guid batchId, ClaimsPrincipal principal, AppDbContext db,
            string? q, int? page, int? pageSize, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var batchExists = await db.Batches
                .AnyAsync(b => b.TenantId == tenantId && b.Id == batchId, ct);
            if (!batchExists) return Results.NotFound(new { error = "batch not found" });

            var p = Math.Max(page ?? 1, 1);
            var size = Math.Clamp(pageSize ?? 50, 1, MaxPageSize);

            var query = db.Members.Where(m => m.TenantId == tenantId && m.BatchId == batchId);
            if (!string.IsNullOrWhiteSpace(q))
            {
                var term = q.Trim().ToLowerInvariant();
                query = query.Where(m =>
                    m.Code.ToLower().Contains(term)
                    || m.FirstName.ToLower().Contains(term)
                    || (m.LastName != null && m.LastName.ToLower().Contains(term)));
            }

            var total = await query.CountAsync(ct);
            var items = await query
                .OrderBy(m => m.Code)
                .Skip((p - 1) * size).Take(size)
                .Select(m => new MemberRow(m.Id, m.Code, m.FirstName, m.LastName, m.Status, m.BatchId, m.UpdatedAt))
                .ToListAsync(ct);

            return Results.Ok(new MemberPage(items, p, size, total));
        });

        group.MapPost("/batches/{batchId:guid}/members", async (
            Guid batchId, CreateMemberRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var code = req?.Code?.Trim();
            var firstName = req?.FirstName?.Trim();
            if (string.IsNullOrWhiteSpace(code) || string.IsNullOrWhiteSpace(firstName))
                return Results.BadRequest(new { error = "code and firstName are required" });

            var status = req!.Status ?? "active";
            if (status is not "active" and not "dropout" and not "transferred" and not "completed")
                return Results.BadRequest(new { error = "status must be active, dropout, transferred, or completed" });

            var batchExists = await db.Batches
                .AnyAsync(b => b.TenantId == tenantId && b.Id == batchId, ct);
            if (!batchExists) return Results.NotFound(new { error = "batch not found" });

            var duplicate = await db.Members
                .AnyAsync(m => m.TenantId == tenantId && m.Code == code, ct);
            if (duplicate) return Results.Conflict(new { error = "student code already exists in this tenant" });

            var member = new Member
            {
                TenantId = tenantId, Code = code, FirstName = firstName,
                LastName = string.IsNullOrWhiteSpace(req.LastName) ? null : req.LastName.Trim(),
                BatchId = batchId, Status = status, UpdatedAt = clock.UtcNow,
            };
            db.Members.Add(member);
            await db.SaveChangesAsync(ct);
            return Results.Created($"/v1/admin/batches/{batchId}/members/{member.Id}",
                new MemberRow(member.Id, member.Code, member.FirstName, member.LastName,
                    member.Status, member.BatchId, member.UpdatedAt));
        });

        // Move / rename / status-change a student. Bumping UpdatedAt makes the
        // change flow to every trainer device on the next reference delta sync.
        group.MapPatch("/members/{memberId:guid}", async (
            Guid memberId, UpdateMemberRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var member = await db.Members
                .SingleOrDefaultAsync(m => m.TenantId == tenantId && m.Id == memberId, ct);
            if (member is null) return Results.NotFound();

            if (!string.IsNullOrWhiteSpace(req?.FirstName)) member.FirstName = req.FirstName.Trim();
            if (req!.LastName is not null) member.LastName = string.IsNullOrWhiteSpace(req.LastName) ? null : req.LastName.Trim();
            if (!string.IsNullOrWhiteSpace(req.Status))
            {
                if (req.Status is not "active" and not "dropout" and not "transferred" and not "completed")
                    return Results.BadRequest(new { error = "status must be active, dropout, transferred, or completed" });
                member.Status = req.Status;
            }
            member.UpdatedAt = clock.UtcNow;
            await db.SaveChangesAsync(ct);
            return Results.Ok(new MemberRow(member.Id, member.Code, member.FirstName, member.LastName,
                member.Status, member.BatchId, member.UpdatedAt));
        });

        // ── Attendance reporting ─────────────────────────────────────────────────
        // Paged (default 30 days, ≤500 rows/page) so a wide tenant cannot make
        // the dashboard fetch an unbounded payload.
        group.MapGet("/attendance", async (ClaimsPrincipal principal, AppDbContext db,
            DateOnly? from, DateOnly? to, Guid? batchId, int? page, int? pageSize, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var start = from ?? DateOnly.FromDateTime(DateTime.UtcNow.AddDays(-30));
            var end = to ?? DateOnly.FromDateTime(DateTime.UtcNow);
            if (end < start) (start, end) = (end, start);

            var p = Math.Max(page ?? 1, 1);
            var size = Math.Clamp(pageSize ?? 200, 1, MaxPageSize);

            var query = db.AttendanceDays
                .Where(d => d.TenantId == tenantId && d.Day >= start && d.Day <= end)
                .Join(db.Members.Where(m => m.TenantId == tenantId),
                    d => d.MemberId, m => m.Id,
                    (d, m) => new { d, m });

            if (batchId.HasValue)
                query = query.Where(x => x.m.BatchId == batchId.Value);

            var total = await query.CountAsync(ct);
            var rows = await query
                .OrderByDescending(x => x.d.Day).ThenBy(x => x.m.FirstName)
                .Skip((p - 1) * size).Take(size)
                .Select(x => new AttendanceSummary(
                    x.m.Id, x.m.Code, x.m.FirstName, x.m.LastName,
                    x.d.Day, x.d.Status, x.d.FirstIn, x.d.LastOut,
                    x.d.Percentage, x.d.LateMinutes, x.d.EarlyLeaveMinutes, x.d.CountedMinutes,
                    x.d.MissingCheckout, x.d.ScheduledStartUtc, x.d.ScheduledEndUtc))
                .ToListAsync(ct);

            return Results.Ok(new AttendanceReport(rows, p, size, total));
        });

        // ── Corrections ──────────────────────────────────────────────────────────
        // A trainer-approved correction marks a day "corrected" and updates LastOut.
        // Only punch_out events may be used as the correction anchor — using a
        // punch_in timestamp as LastOut would produce FirstIn > LastOut.
        group.MapPost("/attendance/correct", async (CorrectionRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            if (req.EventId == Guid.Empty)
                return Results.BadRequest(new { error = "eventId is required" });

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

        // ── Admin time correction with edit history ──────────────────────────────
        // POST /v1/admin/attendance/correct-times
        //   { memberId, day, firstIn?, lastOut?, reason? }
        // Applies the admin-supplied times to the member-day row (only fields
        // present in the request change), recomputes the attendance rule from
        // the SAME scheduled window the rollup used, and appends an immutable
        // edit-history row capturing old → new times and old → new percentage.
        group.MapPost("/attendance/correct-times", async (CorrectTimesRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var actorId  = Guid.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)
                ?? principal.FindFirstValue("sub")
                ?? throw new InvalidOperationException("missing sub claim"));

            if (req?.MemberId is not { } memberId || memberId == Guid.Empty)
                return Results.BadRequest(new { error = "memberId is required" });
            if (req.Day is not { } day)
                return Results.BadRequest(new { error = "day is required" });
            if (req.FirstIn is null && req.LastOut is null)
                return Results.BadRequest(new { error = "at least one of firstIn or lastOut is required" });

            var member = await db.Members
                .Where(m => m.TenantId == tenantId && m.Id == memberId)
                .Select(m => new { m.BatchId })
                .SingleOrDefaultAsync(ct);
            if (member is null) return Results.NotFound(new { error = "member not found" });

            var row = await db.AttendanceDays.FindAsync([tenantId, memberId, day], ct);
            if (row is null) return Results.NotFound(new { error = "no attendance record for this member-day" });

            var oldFirstIn = row.FirstIn;
            var oldLastOut = row.LastOut;
            var oldPct     = row.Percentage;

            if (req.FirstIn.HasValue)  row.FirstIn = SessionEndpoints.NormalizeUtc(req.FirstIn.Value);
            if (req.LastOut.HasValue)  row.LastOut = SessionEndpoints.NormalizeUtc(req.LastOut.Value);

            // Recompute from the same class window the rollup worker used.
            var (schedStart, schedEnd, sessionStart, sessionEnd) =
                await DayRollupWorker.ResolveWindowAsync(db, tenantId, member.BatchId, day, ct);

            var calc = AttendancePercentage.Compute(new AttendancePercentage.Input(
                schedStart, schedEnd, sessionStart, sessionEnd, row.FirstIn, row.LastOut));

            row.Status            = "corrected";
            row.ScheduledStartUtc = calc.EffectiveStartUtc;
            row.ScheduledEndUtc   = calc.EffectiveEndUtc;
            row.LateMinutes       = calc.LateMinutes;
            row.EarlyLeaveMinutes = calc.EarlyLeaveMinutes;
            row.CountedMinutes    = calc.CountedMinutes;
            row.Percentage        = calc.Percentage;
            row.MissingCheckout   = calc.MissingCheckout;
            row.UpdatedAt         = clock.UtcNow;

            db.AttendanceCorrections.Add(new AttendanceCorrection
            {
                TenantId   = tenantId,
                MemberId   = memberId,
                Day        = day,
                ActorUserId= actorId,
                OldFirstIn = oldFirstIn,
                NewFirstIn = row.FirstIn,
                OldLastOut = oldLastOut,
                NewLastOut = row.LastOut,
                OldPercentage = oldPct,
                NewPercentage = calc.Percentage,
                Reason     = string.IsNullOrWhiteSpace(req.Reason) ? null : req.Reason.Trim(),
                CreatedAt  = clock.UtcNow,
            });
            await db.SaveChangesAsync(ct);

            return Results.Ok(new CorrectTimesResponse(memberId, day, row.Status,
                row.Percentage, row.LateMinutes, row.EarlyLeaveMinutes, row.CountedMinutes, row.MissingCheckout));
        });

        // Edit history for a member-day (or a whole member / whole tenant-day slice).
        // Append-only rows ordered newest-first, capped at 200 per response.
        group.MapGet("/attendance/corrections", async (ClaimsPrincipal principal, AppDbContext db,
            Guid? memberId, DateOnly? day, int? limit, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var cap = Math.Clamp(limit ?? 100, 1, 200);
            var q = db.AttendanceCorrections.Where(c => c.TenantId == tenantId);
            if (memberId.HasValue) q = q.Where(c => c.MemberId == memberId.Value);
            if (day.HasValue)      q = q.Where(c => c.Day == day.Value);
            var rows = await q
                .OrderByDescending(c => c.Id)
                .Take(cap)
                .Select(c => new CorrectionHistoryRow(
                    c.MemberId, c.Day, c.ActorUserId,
                    c.OldFirstIn, c.NewFirstIn, c.OldLastOut, c.NewLastOut,
                    c.OldPercentage, c.NewPercentage, c.Reason, c.CreatedAt))
                .ToListAsync(ct);
            return Results.Ok(rows);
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
        group.MapGet("/sync/quarantined", async (ClaimsPrincipal principal, AppDbContext db,
            int? page, int? pageSize, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var p = Math.Max(page ?? 1, 1);
            var size = Math.Clamp(pageSize ?? 100, 1, MaxPageSize);
            var q = db.SyncAudits.Where(a => a.TenantId == tenantId && a.Outcome == "rejected");
            var total = await q.CountAsync(ct);
            var rows = await q
                .OrderByDescending(a => a.At)
                .Skip((p - 1) * size).Take(size)
                .ToListAsync(ct);
            return Results.Ok(new Paged<SyncAudit>(rows, p, size, total));
        });

        // POST /v1/admin/batches/{batchId}/members:upload
        // Accepts JSON array of { name, afid } rows already parsed and previewed
        // client-side. Server validates, upserts, returns per-row results.
        group.MapPost("/batches/{batchId:guid}/members:upload", async (
            Guid batchId, UploadMembersRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var batchExists = await db.Batches.AnyAsync(b => b.TenantId == tenantId && b.Id == batchId, ct);
            if (!batchExists) return Results.NotFound(new { error = "batch not found" });

            if (req.Rows is not { Count: > 0 })
                return Results.BadRequest(new { error = "no rows provided" });

            // Load all existing members in this tenant (for AFID cross-batch check)
            var allMembers = await db.Members
                .Where(m => m.TenantId == tenantId)
                .Select(m => new { m.Id, m.Code, m.FirstName, m.LastName, m.BatchId })
                .ToListAsync(ct);
            var byCode = allMembers.ToDictionary(m => m.Code, StringComparer.OrdinalIgnoreCase);

            var results = new List<UploadRowResult>();
            var seenCodes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var (row, idx) in req.Rows.Select((r, i) => (r, i + 1)))
            {
                var name = row.Name?.Trim() ?? string.Empty;
                var afid = row.Afid?.Trim() ?? string.Empty;

                if (string.IsNullOrWhiteSpace(name))
                { results.Add(new UploadRowResult(idx, afid, name, "error", "Name is blank")); continue; }
                if (string.IsNullOrWhiteSpace(afid))
                { results.Add(new UploadRowResult(idx, afid, name, "error", "AFID is blank")); continue; }
                if (!seenCodes.Add(afid))
                { results.Add(new UploadRowResult(idx, afid, name, "skipped", "Duplicate AFID in upload")); continue; }

                if (byCode.TryGetValue(afid, out var existing))
                {
                    if (existing.BatchId == batchId)
                    {
                        // Already in this batch — skip (no duplicates)
                        results.Add(new UploadRowResult(idx, afid, name, "skipped", "Already in this batch"));
                    }
                    else
                    {
                        // In another batch — move and warn
                        var note = $"AFID already in another batch — added to this batch";
                        var m = await db.Members.SingleAsync(m => m.TenantId == tenantId && m.Code == afid, ct);
                        if (!string.Equals(m.FirstName, name, StringComparison.OrdinalIgnoreCase))
                        {
                            note = $"AFID in another batch, name differs (kept '{m.FirstName}')";
                        }
                        m.BatchId = batchId;
                        m.UpdatedAt = clock.UtcNow;
                        results.Add(new UploadRowResult(idx, afid, name, "warning", note));
                    }
                }
                else
                {
                    // New student
                    var parts = name.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
                    var firstName = parts[0];
                    var lastName = parts.Length > 1 ? parts[1] : null;
                    db.Members.Add(new Member
                    {
                        TenantId = tenantId, Code = afid,
                        FirstName = firstName, LastName = lastName,
                        BatchId = batchId, Status = "active", UpdatedAt = clock.UtcNow,
                    });
                    results.Add(new UploadRowResult(idx, afid, name, "added", null));
                }
            }

            await db.SaveChangesAsync(ct);
            return Results.Ok(new UploadMembersResponse(results));
        });
    }

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));
}
