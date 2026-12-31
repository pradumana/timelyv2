using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Admin;

// ─── DTOs ─────────────────────────────────────────────────────────────────────
// Row payloads arrive already parsed by the dashboard (client reads the Excel
// file); the server owns every DB-level rule so preview and commit agree.

public sealed record UploadTrainerRow(int RowNumber, string? EmployeeCode, string? FullName, List<string>? BatchCodes);
public sealed record UploadTrainersRequest(List<UploadTrainerRow>? Rows);

public sealed record UploadBatchRow(int RowNumber, string? BatchCode, string? BatchName, string? CenterCode,
    string? StartsOn, string? EndsOn, string? ScheduledStartTime, string? ScheduledEndTime,
    List<string>? TrainerCodes);
public sealed record UploadBatchesRequest(List<UploadBatchRow>? Rows);

public sealed record UploadStudentRow(int RowNumber, string? Name, string? Afid, string? BatchCode);
public sealed record UploadStudentsRequest(List<UploadStudentRow>? Rows);

/// <summary>Status: new | updated | skipped | error. TempPassword is populated
/// only by trainer commits, only for created rows, and never stored anywhere.</summary>
public sealed record UploadResultRow(int RowNumber, string Key, string Label, string Status, string? Note,
    string? TempPassword = null);
public sealed record UploadResponse(List<UploadResultRow> Results);

public sealed record ResetPasswordResponse(string EmployeeCode, string FullName, string TempPassword);

/// <summary>
/// Bulk upload endpoints: preview classifies every row against live database
/// state without writing; commit applies the identical classification inside
/// one transaction. Natural keys (trainer employee code, batch code, student
/// AFID) make commits idempotent — re-uploading a saved file yields only
/// "skipped" rows and never duplicates.
/// </summary>
public static class UploadEndpoints
{
    private const int MaxRows = 5_000;

    public static void MapUploadEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/admin/uploads")
            .RequireAuthorization(policy => policy.RequireClaim("role", "admin"))
            .WithTags("admin");

        // ── Trainers ────────────────────────────────────────────────────────────
        group.MapPost("/trainers/preview", async (UploadTrainersRequest req, ClaimsPrincipal principal,
            AppDbContext db, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            var results = await ClassifyTrainersAsync(GetTenantId(principal), rows!, db, ct);
            return Results.Ok(new UploadResponse(results));
        });

        group.MapPost("/trainers/commit", async (UploadTrainersRequest req, ClaimsPrincipal principal,
            AppDbContext db, IPasswordHasher hasher, IClock clock, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            await using var tx = await db.Database.BeginTransactionAsync(ct);
            var results = await ClassifyTrainersAsync(GetTenantId(principal), rows!, db, ct, commit: true,
                hasher: hasher, clock: clock);
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return Results.Ok(new UploadResponse(results));
        });

        // ── Batches ─────────────────────────────────────────────────────────────
        group.MapPost("/batches/preview", async (UploadBatchesRequest req, ClaimsPrincipal principal,
            AppDbContext db, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            var results = await ClassifyBatchesAsync(GetTenantId(principal), rows!, db, ct);
            return Results.Ok(new UploadResponse(results));
        });

        group.MapPost("/batches/commit", async (UploadBatchesRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            await using var tx = await db.Database.BeginTransactionAsync(ct);
            var results = await ClassifyBatchesAsync(GetTenantId(principal), rows!, db, ct, commit: true,
                clock: clock);
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return Results.Ok(new UploadResponse(results));
        });

        // ── Students ────────────────────────────────────────────────────────────
        group.MapPost("/students/preview", async (UploadStudentsRequest req, ClaimsPrincipal principal,
            AppDbContext db, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            var results = await ClassifyStudentsAsync(GetTenantId(principal), rows!, db, ct);
            return Results.Ok(new UploadResponse(results));
        });

        group.MapPost("/students/commit", async (UploadStudentsRequest req, ClaimsPrincipal principal,
            AppDbContext db, IClock clock, CancellationToken ct) =>
        {
            var (error, rows) = Normalize(req?.Rows);
            if (error != null) return error;
            await using var tx = await db.Database.BeginTransactionAsync(ct);
            var results = await ClassifyStudentsAsync(GetTenantId(principal), rows!, db, ct, commit: true,
                clock: clock);
            await db.SaveChangesAsync(ct);
            await tx.CommitAsync(ct);
            return Results.Ok(new UploadResponse(results));
        });

        // ── Trainer password reset (admin dashboard card action) ────────────────
        // Issues a fresh temporary password, sets the must-change flag, revokes
        // existing sessions. The password is returned exactly once.
        app.MapPost("/v1/admin/trainers/{trainerId:guid}/reset-password", async (
            Guid trainerId, ClaimsPrincipal principal, AppDbContext db,
            IPasswordHasher hasher, IClock clock, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var trainer = await db.Users
                .Where(u => u.TenantId == tenantId && u.Id == trainerId
                    && !u.EmployeeCode.StartsWith("__deleted__"))
                .FirstOrDefaultAsync(ct);
            if (trainer is null) return Results.NotFound(new { error = "trainer not found" });
            if (trainer.Role != "trainer")
                return Results.BadRequest(new { error = "password reset applies to trainer accounts only" });

            var temp = NewTempPassword();
            trainer.PasswordHash = hasher.Hash(temp);
            trainer.MustChangePassword = true;
            trainer.UpdatedAt = clock.UtcNow;

            var tokens = await db.RefreshTokens
                .Where(t => t.TenantId == tenantId && t.UserId == trainerId && !t.Revoked)
                .ToListAsync(ct);
            foreach (var t in tokens) t.Revoked = true;

            await db.SaveChangesAsync(ct);
            return Results.Ok(new ResetPasswordResponse(trainer.EmployeeCode, trainer.FullName, temp));
        }).RequireAuthorization(policy => policy.RequireClaim("role", "admin")).WithTags("admin");
    }

    // ─── Shared plumbing ────────────────────────────────────────────────────────

    private static (IResult? Error, List<T>? Rows) Normalize<T>(List<T>? rows)
    {
        if (rows is null || rows.Count == 0)
            return (Results.BadRequest(new { error = "no rows provided" }), null);
        if (rows.Count > MaxRows)
            return (Results.Json(
                new { error = $"too many rows — {rows.Count} exceeds the {MaxRows}-row limit; split the file" },
                statusCode: 413), null);
        return (null, rows);
    }

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));

    private static string NewTempPassword()
    {
        const string lower = "abcdefghijkmnopqrstuvwxyz";
        const string upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
        const string digits = "23456789";
        const string symbols = "!@#$%&*?";
        const string all = lower + upper + digits + symbols;
        var chars = new char[12];
        chars[0]  = lower[RandomNumberGenerator.GetInt32(lower.Length)];
        chars[1]  = upper[RandomNumberGenerator.GetInt32(upper.Length)];
        chars[2]  = digits[RandomNumberGenerator.GetInt32(digits.Length)];
        chars[3]  = symbols[RandomNumberGenerator.GetInt32(symbols.Length)];
        for (var i = 4; i < chars.Length; i++)
            chars[i] = all[RandomNumberGenerator.GetInt32(all.Length)];
        // Fisher–Yates with crypto RNG so no character stays pinned to its class slot.
        for (var i = chars.Length - 1; i > 0; i--)
        {
            var j = RandomNumberGenerator.GetInt32(i + 1);
            (chars[i], chars[j]) = (chars[j], chars[i]);
        }
        return new string(chars);
    }

    // ─── Date / time parsing (Excel friendly) ───────────────────────────────────

    /// <summary>Accepts yyyy-MM-dd, yyyy/M/d, dd-MM-yyyy, dd/MM/yyyy and raw
    /// Excel date serials ("45658"). Returns an error note when unparseable.</summary>
    private static (DateOnly? Day, string? Error) ParseDate(string? raw)
    {
        var s = raw?.Trim();
        if (string.IsNullOrEmpty(s)) return (null, null);
        if (double.TryParse(s, out var serial) && serial > 20_000 && serial < 80_000)
            return (DateOnly.FromDateTime(new System.DateTime(1899, 12, 30).AddDays(serial)), null);

        var sep = s.Contains('/') && !s.Contains('-') ? '/' : '-';
        var parts = s.Replace('/', '-').Split('-', StringSplitOptions.TrimEntries);
        if (parts.Length != 3) return (null, $"'{s}' is not a date");
        if (!int.TryParse(parts[0], out var a) || !int.TryParse(parts[1], out var b)
            || !int.TryParse(parts[2], out var c))
            return (null, $"'{s}' is not a date");
        try
        {
            // ISO first (yyyy-MM-dd); otherwise dd-MM-yyyy, the Indian convention.
            if (a >= 1000) return (new DateOnly(a, b, c), null);
            return (new DateOnly(c, b, a), null);
        }
        catch
        {
            return (null, $"'{s}' is not a valid date");
        }
    }

    /// <summary>Accepts HH:MM, HH:MM:SS, H:MM, "9.30 am", "9:30 pm", HHMM and
    /// Excel time serials ("0.375", "13.5"). Returns an error note when unparseable.</summary>
    private static (TimeOnly? Time, string? Error) ParseTime(string? raw)
    {
        var s = raw?.Trim();
        if (string.IsNullOrEmpty(s)) return (null, null);
        var lower = s.ToLowerInvariant();

        double? serial = null;
        if (lower.EndsWith("am") || lower.EndsWith("pm"))
        {
            var body = lower[..^2].Trim();
            var pm = lower.EndsWith("pm");
            var dot = body.Replace('.', ':');
            var parts = dot.Split(':');
            if (parts.Length is < 1 or > 2 || !int.TryParse(parts[0], out var h)
                || (parts.Length == 2 && !int.TryParse(parts[1], out _)))
                return (null, $"'{s}' is not a time");
            var minutes = parts.Length == 2 ? int.Parse(parts[1]) : 0;
            if (pm && h < 12) h += 12;
            if (!pm && h == 12) h = 0;
            if (h is < 0 or > 23 || minutes is < 0 or > 59) return (null, $"'{s}' is not a valid time");
            return (new TimeOnly(h, minutes), null);
        }

        if (double.TryParse(lower, out var num))
        {
            if (num is >= 0 and < 1) serial = num;          // pure time-of-day serial
            else if (num is >= 1 and < 24) serial = num;    // hours since midnight
            else if (num > 20_000) serial = num - Math.Floor(num); // datetime serial fraction
            else return (null, $"'{s}' is not a time");
        }

        if (serial.HasValue)
        {
            var totalMinutes = (int)Math.Round(serial.Value * 24 * 60);
            if (totalMinutes is < 0 or > 1439) return (null, $"'{s}' is not a valid time");
            return (new TimeOnly(totalMinutes / 60, totalMinutes % 60), null);
        }

        var cleaned = lower.Replace('.', ':');
        var bits = cleaned.Split(':');
        if (bits.Length is < 1 or > 3) return (null, $"'{s}' is not a time");
        if (!int.TryParse(bits[0], out var hh)) return (null, $"'{s}' is not a time");
        var mm = 0;
        if (bits.Length > 1 && !int.TryParse(bits[1], out mm)) return (null, $"'{s}' is not a time");
        if (hh is < 0 or > 23 || mm is < 0 or > 59) return (null, $"'{s}' is not a valid time");
        return (new TimeOnly(hh, mm), null);
    }

    // ─── Trainers ───────────────────────────────────────────────────────────────

    private sealed record TrainerPlan(Guid? ExistingTrainerId, string? UpdateName,
        List<Guid> AssignBatchIds, bool Creates, bool Updates);

    public static async Task<List<UploadResultRow>> ClassifyTrainersAsync(Guid tenantId,
        List<UploadTrainerRow> rows, AppDbContext db, CancellationToken ct,
        bool commit = false, IPasswordHasher? hasher = null, IClock? clock = null)
    {
        var trainers = await db.Users
            .Where(u => u.TenantId == tenantId && u.Role == "trainer"
                && !u.EmployeeCode.StartsWith("__deleted__"))
            .Select(u => new { u.Id, u.EmployeeCode, u.FullName })
            .ToListAsync(ct);
        var trainerByCode = trainers.ToDictionary(t => t.EmployeeCode, StringComparer.OrdinalIgnoreCase);

        var nonTrainerCodes = await db.Users
            .Where(u => u.TenantId == tenantId && u.Role != "trainer"
                && !u.EmployeeCode.StartsWith("__deleted__"))
            .Select(u => u.EmployeeCode)
            .ToListAsync(ct);
        var reserved = nonTrainerCodes.ToHashSet(StringComparer.OrdinalIgnoreCase);

        var batches = await db.Batches.Where(b => b.TenantId == tenantId)
            .Select(b => new { b.Id, b.Code })
            .ToListAsync(ct);
        var batchByCode = batches.ToDictionary(b => b.Code, StringComparer.OrdinalIgnoreCase);

        var assignments = await db.TrainerBatches
            .Where(tb => tb.TenantId == tenantId && tb.RemovedAt == null)
            .Select(tb => new { tb.TrainerId, tb.BatchId })
            .ToListAsync(ct);
        var assignedByTrainer = assignments.ToLookup(a => a.TrainerId);

        var results = new List<UploadResultRow>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var plans = new List<(UploadTrainerRow Row, TrainerPlan Plan)>();

        foreach (var row in rows)
        {
            var code = row.EmployeeCode?.Trim() ?? string.Empty;
            var name = row.FullName?.Trim() ?? string.Empty;
            var label = string.IsNullOrWhiteSpace(name) ? code : name;

            if (string.IsNullOrWhiteSpace(code))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Employee code is blank"));
                continue;
            }
            if (!seen.Add(code))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Duplicate employee code in file"));
                continue;
            }
            if (string.IsNullOrWhiteSpace(name))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Full name is blank"));
                continue;
            }
            if (reserved.Contains(code))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    "Employee code already belongs to a non-trainer account"));
                continue;
            }

            var batchIds = new List<Guid>();
            var unknown = row.BatchCodes?
                .Where(c => !string.IsNullOrWhiteSpace(c))
                .Select(c => c.Trim())
                .FirstOrDefault(c => !batchByCode.ContainsKey(c));
            if (unknown != null)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", $"Unknown batch code '{unknown}'"));
                continue;
            }
            foreach (var c in row.BatchCodes ?? [])
            {
                if (!string.IsNullOrWhiteSpace(c) && batchByCode.TryGetValue(c.Trim(), out var b))
                    batchIds.Add(b.Id);
            }

            if (trainerByCode.TryGetValue(code, out var existing))
            {
                var have = assignedByTrainer[existing.Id].Select(a => a.BatchId).ToHashSet();
                var missing = batchIds.Where(id => !have.Contains(id)).ToList();
                var nameChanged = !string.Equals(existing.FullName, name, StringComparison.Ordinal);
                var updates = nameChanged || missing.Count > 0;
                results.Add(new UploadResultRow(row.RowNumber, code, label,
                    updates ? "updated" : "skipped",
                    updates
                        ? string.Join("; ", new[]
                        {
                            nameChanged ? "name" : null,
                            missing.Count > 0 ? $"{missing.Count} new batch assignment(s)" : null,
                        }.Where(x => x != null))
                        : "No changes"));
                plans.Add((row, new TrainerPlan(existing.Id,
                    nameChanged ? name : null, missing, false, updates)));
            }
            else
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "new",
                    commit ? null : "New trainer — temporary password issued on save"));
                plans.Add((row, new TrainerPlan(null, null, batchIds, true, false)));
            }
        }

        if (commit)
        {
            foreach (var (row, plan) in plans)
            {
                var code = row.EmployeeCode!.Trim();
                var name = row.FullName!.Trim();
                if (plan.Creates)
                {
                    var temp = NewTempPassword();
                    var user = new User
                    {
                        TenantId = tenantId,
                        EmployeeCode = code,
                        FullName = name,
                        Role = "trainer",
                        PasswordHash = hasher!.Hash(temp),
                        MustChangePassword = true,
                        CreatedAt = clock!.UtcNow,
                        UpdatedAt = clock.UtcNow,
                    };
                    db.Users.Add(user);
                    foreach (var batchId in plan.AssignBatchIds)
                        db.TrainerBatches.Add(new TrainerBatch
                        {
                            TenantId = tenantId, TrainerId = user.Id, BatchId = batchId,
                            AssignedAt = clock.UtcNow,
                        });
                    var idx = results.FindIndex(r => r.RowNumber == row.RowNumber && r.Key == code);
                    if (idx >= 0)
                        results[idx] = results[idx] with { TempPassword = temp, Note = "Created — temporary password shown once" };
                }
                else if (plan.Updates && plan.ExistingTrainerId.HasValue)
                {
                    var user = await db.Users.FindAsync([plan.ExistingTrainerId.Value], ct);
                    if (user is not null)
                    {
                        if (plan.UpdateName != null) user.FullName = plan.UpdateName;
                        user.UpdatedAt = clock!.UtcNow;
                    }
                    foreach (var batchId in plan.AssignBatchIds)
                        db.TrainerBatches.Add(new TrainerBatch
                        {
                            TenantId = tenantId, TrainerId = plan.ExistingTrainerId.Value, BatchId = batchId,
                            AssignedAt = clock!.UtcNow,
                        });
                }
            }
        }

        return results;
    }

    // ─── Batches ───────────────────────────────────────────────────────────────

    private sealed record BatchPlan(string? Code, string? Name, Guid? CenterId,
        DateOnly StartsOn, DateOnly? EndsOn, TimeOnly? SchedStart, TimeOnly? SchedEnd,
        List<Guid> AssignTrainerIds);

    public static async Task<List<UploadResultRow>> ClassifyBatchesAsync(Guid tenantId,
        List<UploadBatchRow> rows, AppDbContext db, CancellationToken ct,
        bool commit = false, IClock? clock = null)
    {
        var centers = await db.Centers.Where(c => c.TenantId == tenantId)
            .Select(c => new { c.Id, c.Code })
            .ToListAsync(ct);
        var centerByCode = centers.ToDictionary(c => c.Code, StringComparer.OrdinalIgnoreCase);

        var batches = await db.Batches.Where(b => b.TenantId == tenantId)
            .Select(b => new { b.Id, b.Code, b.Name, b.CenterId, b.StartsOn, b.EndsOn,
                b.ScheduledStartTime, b.ScheduledEndTime })
            .ToListAsync(ct);
        var batchByCode = batches.ToDictionary(b => b.Code, StringComparer.OrdinalIgnoreCase);

        var trainers = await db.Users
            .Where(u => u.TenantId == tenantId && u.Role == "trainer"
                && !u.EmployeeCode.StartsWith("__deleted__"))
            .Select(u => new { u.Id, u.EmployeeCode })
            .ToListAsync(ct);
        var trainerByCode = trainers.ToDictionary(t => t.EmployeeCode, StringComparer.OrdinalIgnoreCase);

        var assignments = await (
            from tb in db.TrainerBatches
            join b in db.Batches on tb.BatchId equals b.Id
            where tb.TenantId == tenantId && b.TenantId == tenantId && tb.RemovedAt == null
            select new { tb.TrainerId, BatchCode = b.Code, b.ScheduledStartTime, b.ScheduledEndTime })
            .ToListAsync(ct);
        var trainerIdByCode = trainerByCode.ToDictionary(k => k.Key, v => v.Value.Id, StringComparer.OrdinalIgnoreCase);
        var windowsByTrainer = assignments
            .Where(a => a.ScheduledStartTime.HasValue && a.ScheduledEndTime.HasValue)
            .GroupBy(a => a.TrainerId)
            .ToDictionary(g => g.Key, g => g.Select(a => (a.BatchCode, Start: a.ScheduledStartTime!.Value,
                End: a.ScheduledEndTime!.Value)).ToList());

        // File-local windows: batch rows in this upload that carry a schedule.
        var fileWindowByTrainer = new Dictionary<string, List<(int RowNumber, string BatchCode, TimeOnly Start, TimeOnly End)>>(StringComparer.OrdinalIgnoreCase);
        var rowWindow = new Dictionary<int, (string BatchCode, TimeOnly Start, TimeOnly End)>();
        var fileBatchCodes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in rows)
        {
            var code = row.BatchCode?.Trim();
            var (start, startErr) = ParseTime(row.ScheduledStartTime);
            var (end, endErr) = ParseTime(row.ScheduledEndTime);
            if (startErr != null || endErr != null) continue; // row-level error reported below
            if (string.IsNullOrWhiteSpace(code) || start is null || end is null || end <= start) continue;
            rowWindow[row.RowNumber] = (code, start.Value, end.Value);
            fileBatchCodes.Add(code);
            foreach (var tc in row.TrainerCodes ?? [])
            {
                var key = tc?.Trim();
                if (string.IsNullOrWhiteSpace(key)) continue;
                var list = fileWindowByTrainer.TryGetValue(key, out var l) ? l : fileWindowByTrainer[key] = [];
                list.Add((row.RowNumber, code, start.Value, end.Value));
            }
        }

        var results = new List<UploadResultRow>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var plans = new List<BatchPlan>();

        foreach (var row in rows)
        {
            var code = row.BatchCode?.Trim() ?? string.Empty;
            var name = row.BatchName?.Trim() ?? string.Empty;
            var label = string.IsNullOrWhiteSpace(name) ? code : name;

            if (string.IsNullOrWhiteSpace(code))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Batch code is blank"));
                continue;
            }
            if (!seen.Add(code))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Duplicate batch code in file"));
                continue;
            }
            if (string.IsNullOrWhiteSpace(name))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", "Batch name is blank"));
                continue;
            }

            var centerCode = row.CenterCode?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(centerCode) || !centerByCode.TryGetValue(centerCode, out var center))
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    string.IsNullOrWhiteSpace(centerCode) ? "Center code is blank" : $"Unknown center code '{centerCode}'"));
                continue;
            }

            var (startsOn, startsErr) = ParseDate(row.StartsOn);
            if (startsErr != null)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", $"Start date: {startsErr}"));
                continue;
            }
            var (endsOn, endsErr) = ParseDate(row.EndsOn);
            if (endsErr != null)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error", $"End date: {endsErr}"));
                continue;
            }
            var startDay = startsOn ?? DateOnly.FromDateTime(clock?.UtcNow ?? DateTime.UtcNow);
            if (endsOn.HasValue && endsOn.Value < startDay)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    "End date is before the start date"));
                continue;
            }

            var (schedStart, schedStartErr) = ParseTime(row.ScheduledStartTime);
            var (schedEnd, schedEndErr) = ParseTime(row.ScheduledEndTime);
            if (schedStartErr != null || schedEndErr != null)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    $"Schedule: {schedStartErr ?? schedEndErr}"));
                continue;
            }
            if (schedStart.HasValue && schedEnd.HasValue && schedEnd.Value <= schedStart.Value)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    "Session end time must be after the start time — overnight sessions are not supported"));
                continue;
            }

            var trainerIds = new List<Guid>();
            string? unknownTrainer = null;
            foreach (var tc in row.TrainerCodes ?? [])
            {
                var key = tc?.Trim();
                if (string.IsNullOrWhiteSpace(key)) continue;
                if (!trainerByCode.TryGetValue(key, out var t)) { unknownTrainer = key; break; }
                trainerIds.Add(t.Id);
            }
            if (unknownTrainer != null)
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "error",
                    $"Unknown trainer code '{unknownTrainer}'"));
                continue;
            }

            // Trainer time clash: the row's window must not overlap any other
            // batch (in the database or in this file) sharing the same trainer.
            if (rowWindow.TryGetValue(row.RowNumber, out var win))
            {
                string? clash = null;
                foreach (var tc in row.TrainerCodes ?? [])
                {
                    var key = tc?.Trim();
                    if (string.IsNullOrWhiteSpace(key) || !trainerIdByCode.TryGetValue(key, out var tid)) continue;

                    if (windowsByTrainer.TryGetValue(tid, out var dbWins))
                        foreach (var (otherCode, s, e) in dbWins)
                        {
                            // Same-batch and file-covered batches are judged by
                            // the file rows themselves, not twice.
                            if (string.Equals(otherCode, code, StringComparison.OrdinalIgnoreCase)) continue;
                            if (fileBatchCodes.Contains(otherCode)) continue;
                            if (s < win.End && win.Start < e)
                            { clash = $"Trainer {key} clashes with batch {otherCode} ({s:HH:mm}–{e:HH:mm})"; goto Done; }
                        }

                    if (fileWindowByTrainer.TryGetValue(key, out var fileWins))
                        foreach (var (otherRow, otherCode, s, e) in fileWins)
                        {
                            // Only the LATER row of a clashing pair is rejected —
                            // earlier rows stay valid and commit.
                            if (otherRow >= row.RowNumber) continue;
                            if (s < win.End && win.Start < e)
                            { clash = $"Trainer {key} clashes with batch {otherCode} in this file ({s:HH:mm}–{e:HH:mm})"; goto Done; }
                        }
                }
            Done:;
                if (clash != null)
                {
                    results.Add(new UploadResultRow(row.RowNumber, code, label, "error", clash));
                    continue;
                }
            }

            Batch? existing = null;
            if (batchByCode.TryGetValue(code, out var meta))
                existing = await db.Batches.FindAsync([meta.Id], ct);

            if (meta != null && existing != null)
            {
                var changed = new List<string>();
                if (!string.Equals(existing.Name, name, StringComparison.Ordinal)) changed.Add("name");
                if (existing.CenterId != center.Id) changed.Add("center");
                if (existing.StartsOn != startDay) changed.Add("start date");
                if (existing.EndsOn != endsOn) changed.Add("end date");
                if (existing.ScheduledStartTime != schedStart || existing.ScheduledEndTime != schedEnd)
                    changed.Add("schedule");
                var assignedNow = await db.TrainerBatches
                    .Where(tb => tb.TenantId == tenantId && tb.BatchId == existing.Id && tb.RemovedAt == null)
                    .Select(tb => tb.TrainerId)
                    .ToListAsync(ct);
                var newTrainers = trainerIds.Where(id => !assignedNow.Contains(id)).ToList();
                if (newTrainers.Count > 0) changed.Add($"{newTrainers.Count} trainer assignment(s)");

                results.Add(new UploadResultRow(row.RowNumber, code, label,
                    changed.Count > 0 ? "updated" : "skipped",
                    changed.Count > 0 ? string.Join(", ", changed) : "No changes"));
                if (commit && changed.Count > 0)
                {
                    existing.Name = name;
                    existing.CenterId = center.Id;
                    existing.StartsOn = startDay;
                    existing.EndsOn = endsOn;
                    existing.ScheduledStartTime = schedStart;
                    existing.ScheduledEndTime = schedEnd;
                    existing.UpdatedAt = clock!.UtcNow;
                    foreach (var tid in newTrainers)
                        db.TrainerBatches.Add(new TrainerBatch
                        {
                            TenantId = tenantId, TrainerId = tid, BatchId = existing.Id,
                            AssignedAt = clock.UtcNow,
                        });
                }
            }
            else
            {
                results.Add(new UploadResultRow(row.RowNumber, code, label, "new", null));
                plans.Add(new BatchPlan(code, name, center.Id, startDay, endsOn,
                    schedStart, schedEnd, trainerIds));
            }
        }

        if (commit)
        {
            foreach (var plan in plans)
            {
                var batch = new Batch
                {
                    TenantId = tenantId, Code = plan.Code!, Name = plan.Name!,
                    CenterId = plan.CenterId!.Value, StartsOn = plan.StartsOn, EndsOn = plan.EndsOn,
                    ScheduledStartTime = plan.SchedStart, ScheduledEndTime = plan.SchedEnd,
                    UpdatedAt = clock!.UtcNow,
                };
                db.Batches.Add(batch);
                foreach (var tid in plan.AssignTrainerIds)
                    db.TrainerBatches.Add(new TrainerBatch
                    {
                        TenantId = tenantId, TrainerId = tid, BatchId = batch.Id,
                        AssignedAt = clock.UtcNow,
                    });
            }
        }

        return results;
    }

    // ─── Students ──────────────────────────────────────────────────────────────

    public static async Task<List<UploadResultRow>> ClassifyStudentsAsync(Guid tenantId,
        List<UploadStudentRow> rows, AppDbContext db, CancellationToken ct,
        bool commit = false, IClock? clock = null)
    {
        var members = await db.Members.Where(m => m.TenantId == tenantId)
            .Select(m => new { m.Id, m.Code, m.FirstName, m.LastName, m.BatchId })
            .ToListAsync(ct);
        var memberByCode = members.ToDictionary(m => m.Code, StringComparer.OrdinalIgnoreCase);

        var batches = await db.Batches.Where(b => b.TenantId == tenantId)
            .Select(b => new { b.Id, b.Code })
            .ToListAsync(ct);
        var batchByCode = batches.ToDictionary(b => b.Code, StringComparer.OrdinalIgnoreCase);
        var codeByBatchId = batches.ToDictionary(b => b.Id, v => v.Code);

        var results = new List<UploadResultRow>();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var row in rows)
        {
            var name = row.Name?.Trim() ?? string.Empty;
            var afid = row.Afid?.Trim() ?? string.Empty;
            var batchCode = row.BatchCode?.Trim() ?? string.Empty;
            var label = string.IsNullOrWhiteSpace(name) ? afid : name;

            if (string.IsNullOrWhiteSpace(name))
            {
                results.Add(new UploadResultRow(row.RowNumber, afid, label, "error", "Student name is blank"));
                continue;
            }
            if (string.IsNullOrWhiteSpace(afid))
            {
                results.Add(new UploadResultRow(row.RowNumber, afid, label, "error", "AFID is blank"));
                continue;
            }
            if (!seen.Add(afid))
            {
                results.Add(new UploadResultRow(row.RowNumber, afid, label, "error", "Duplicate AFID in file"));
                continue;
            }
            if (string.IsNullOrWhiteSpace(batchCode) || !batchByCode.TryGetValue(batchCode, out var batch))
            {
                results.Add(new UploadResultRow(row.RowNumber, afid, label, "error",
                    string.IsNullOrWhiteSpace(batchCode) ? "Batch code is blank" : $"Unknown batch code '{batchCode}'"));
                continue;
            }

            var parts = name.Split(' ', 2, StringSplitOptions.RemoveEmptyEntries);
            var firstName = parts[0];
            var lastName = parts.Length > 1 ? parts[1] : null;

            if (memberByCode.TryGetValue(afid, out var existing))
            {
                var existingName = string.Join(' ',
                    new[] { existing.FirstName, existing.LastName }.Where(x => !string.IsNullOrEmpty(x)));
                if (existing.BatchId == batch.Id)
                {
                    var sameName = string.Equals(existingName, name, StringComparison.OrdinalIgnoreCase);
                    results.Add(new UploadResultRow(row.RowNumber, afid, label,
                        sameName ? "skipped" : "updated",
                        sameName ? "Already in this batch — no changes" : "Name updated"));
                    if (commit && !sameName)
                    {
                        var m = await db.Members.FindAsync([existing.Id], ct);
                        if (m is not null)
                        {
                            m.FirstName = firstName;
                            m.LastName = lastName;
                            m.UpdatedAt = clock!.UtcNow;
                        }
                    }
                }
                else
                {
                    codeByBatchId.TryGetValue(existing.BatchId, out var oldCode);
                    var fromLabel = oldCode ?? "another batch";
                    results.Add(new UploadResultRow(row.RowNumber, afid, label, "updated",
                        $"Moved from batch {fromLabel}"));
                    if (commit)
                    {
                        var m = await db.Members.FindAsync([existing.Id], ct);
                        if (m is not null)
                        {
                            m.BatchId = batch.Id;
                            m.FirstName = firstName;
                            m.LastName = lastName;
                            m.UpdatedAt = clock!.UtcNow;
                        }
                    }
                }
            }
            else
            {
                results.Add(new UploadResultRow(row.RowNumber, afid, label, "new", null));
                if (commit)
                {
                    db.Members.Add(new Member
                    {
                        TenantId = tenantId, Code = afid,
                        FirstName = firstName, LastName = lastName,
                        BatchId = batch.Id, Status = "active", UpdatedAt = clock!.UtcNow,
                    });
                }
            }
        }

        return results;
    }
}
