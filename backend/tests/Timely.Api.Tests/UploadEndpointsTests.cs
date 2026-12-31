using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Admin;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// Bulk-upload classification/commit semantics: preview mirrors commit, commits
/// are idempotent (re-upload yields only "skipped"), overnight schedules and
/// trainer time clashes are rejected, temp passwords hash + flag must-change.
/// </summary>
public sealed class UploadEndpointsTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly Pbkdf2PasswordHasher _hasher = new();
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 30, 4, 0, 0, DateTimeKind.Utc));

    public UploadEndpointsTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Trainer_commit_creates_hashed_user_with_temp_password_and_flag()
    {
        var tenantId = await SeedTenantAsync();
        var batchId = await SeedBatchAsync(tenantId, code: "BT-01");

        var results = await UploadEndpoints.ClassifyTrainersAsync(tenantId,
        [
            new UploadTrainerRow(2, "TRN-01", "Ravi Kumar", ["BT-01"]),
        ], _db, default, commit: true, hasher: _hasher, clock: _clock);
        await _db.SaveChangesAsync();

        var row = Assert.Single(results);
        Assert.Equal("new", row.Status);
        Assert.NotNull(row.TempPassword);

        var user = await _db.Users.SingleAsync(u => u.TenantId == tenantId && u.EmployeeCode == "TRN-01");
        Assert.Equal("trainer", user.Role);
        Assert.True(user.MustChangePassword);
        Assert.NotEqual(row.TempPassword, user.PasswordHash);                 // never plain text
        Assert.True(_hasher.Verify(row.TempPassword!, user.PasswordHash));     // hash verifies
        Assert.True(await _db.TrainerBatches.AnyAsync(tb =>
            tb.TenantId == tenantId && tb.BatchId == batchId && tb.RemovedAt == null));
    }

    [Fact]
    public async Task Re_committing_the_same_trainer_file_yields_only_skipped_rows()
    {
        var tenantId = await SeedTenantAsync();
        await SeedBatchAsync(tenantId, code: "BT-01");
        var rows = new List<UploadTrainerRow> { new(2, "TRN-01", "Ravi Kumar", ["BT-01"]) };

        await UploadEndpoints.ClassifyTrainersAsync(tenantId, rows, _db, default,
            commit: true, hasher: _hasher, clock: _clock);
        await _db.SaveChangesAsync();

        var second = await UploadEndpoints.ClassifyTrainersAsync(tenantId, rows, _db, default,
            commit: true, hasher: _hasher, clock: _clock);
        await _db.SaveChangesAsync();

        Assert.Equal("skipped", Assert.Single(second).Status);
        Assert.Equal(1, await _db.Users.CountAsync(u => u.TenantId == tenantId && u.EmployeeCode == "TRN-01"));
        Assert.Equal(1, await _db.TrainerBatches.CountAsync(tb =>
            tb.TenantId == tenantId && tb.RemovedAt == null));
    }

    [Fact]
    public async Task Trainer_duplicate_code_in_file_is_an_error_and_not_saved()
    {
        var tenantId = await SeedTenantAsync();
        var results = await UploadEndpoints.ClassifyTrainersAsync(tenantId,
        [
            new UploadTrainerRow(2, "TRN-02", "A", null),
            new UploadTrainerRow(3, "TRN-02", "B", null),
        ], _db, default);
        Assert.Equal("new", results[0].Status);
        Assert.Equal("error", results[1].Status);
        Assert.Contains("Duplicate", results[1].Note);
    }

    [Fact]
    public async Task Batch_commit_rejects_overnight_schedule_and_saves_nothing()
    {
        var tenantId = await SeedTenantAsync();
        var centerId = await SeedCenterAsync(tenantId);
        var rows = new List<UploadBatchRow>
        {
            new(2, "BT-09", "Night", "C1", "2026-01-05", null, "22:00", "02:00", null),
        };
        var preview = await UploadEndpoints.ClassifyBatchesAsync(tenantId, rows, _db, default);
        var commit  = await UploadEndpoints.ClassifyBatchesAsync(tenantId, rows, _db, default,
            commit: true, clock: _clock);
        await _db.SaveChangesAsync();

        Assert.Equal("error", Assert.Single(preview).Status);
        Assert.Equal("error", Assert.Single(commit).Status);
        Assert.False(await _db.Batches.AnyAsync(b => b.TenantId == tenantId && b.Code == "BT-09"));
    }

    [Fact]
    public async Task Batch_rows_reject_end_date_before_start_date()
    {
        var tenantId = await SeedTenantAsync();
        await SeedCenterAsync(tenantId);
        var results = await UploadEndpoints.ClassifyBatchesAsync(tenantId,
        [
            new UploadBatchRow(2, "BT-10", "Bad", "C1", "2026-03-05", "2026-03-01", null, null, null),
        ], _db, default);
        var row = Assert.Single(results);
        Assert.Equal("error", row.Status);
        Assert.Contains("End date", row.Note);
    }

    [Fact]
    public async Task Batch_commit_detects_trainer_time_clash_between_file_rows()
    {
        var tenantId = await SeedTenantAsync();
        var centerId = await SeedCenterAsync(tenantId);
        var trainer = new User
        {
            TenantId = tenantId, EmployeeCode = "TRN-77", FullName = "Clash Trainer",
            Role = "trainer", PasswordHash = _hasher.Hash("temp-temp-temp"),
            CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow,
        };
        _db.Users.Add(trainer);
        await _db.SaveChangesAsync();

        var results = await UploadEndpoints.ClassifyBatchesAsync(tenantId,
        [
            new UploadBatchRow(2, "BT-A", "A", "C1", "2026-01-05", null, "09:00", "13:00", ["TRN-77"]),
            new UploadBatchRow(3, "BT-B", "B", "C1", "2026-01-05", null, "12:00", "17:00", ["TRN-77"]),
        ], _db, default, commit: true, clock: _clock);
        await _db.SaveChangesAsync();

        Assert.Equal("new", results[0].Status);
        Assert.Equal("error", results[1].Status);
        Assert.Contains("clash", results[1].Note);
        // The valid first row is still applied; the clashing second row is not.
        Assert.Single(await _db.Batches.Where(b => b.TenantId == tenantId && b.Code == "BT-A").ToListAsync());
        Assert.False(await _db.Batches.AnyAsync(b => b.TenantId == tenantId && b.Code == "BT-B"));
    }

    [Fact]
    public async Task Student_commit_is_idempotent_and_moves_cross_batch_rows()
    {
        var tenantId = await SeedTenantAsync();
        var batchA = await SeedBatchAsync(tenantId, code: "BT-A");
        var batchB = await SeedBatchAsync(tenantId, code: "BT-B");

        var first = await UploadEndpoints.ClassifyStudentsAsync(tenantId,
        [
            new UploadStudentRow(2, "Ravi Kumar", "00123", "BT-A"),
        ], _db, default, commit: true, clock: _clock);
        await _db.SaveChangesAsync();
        Assert.Equal("new", Assert.Single(first).Status);

        var member = await _db.Members.SingleAsync(m => m.TenantId == tenantId && m.Code == "00123");
        Assert.Equal(batchA, member.BatchId);

        var second = await UploadEndpoints.ClassifyStudentsAsync(tenantId,
        [
            new UploadStudentRow(2, "Ravi Kumar", "00123", "BT-A"),   // unchanged → skipped
            new UploadStudentRow(3, "Ravi K", "00123", "BT-B"),       // duplicate in file → error
            new UploadStudentRow(4, "Deepa Nair", "00999", "BT-XX"),  // unknown batch → error
        ], _db, default);
        Assert.Equal("skipped", second[0].Status);
        Assert.Equal("error", second[1].Status);
        Assert.Equal("error", second[2].Status);

        var third = await UploadEndpoints.ClassifyStudentsAsync(tenantId,
        [
            new UploadStudentRow(2, "Ravi Kumar", "00123", "BT-B"),
        ], _db, default, commit: true, clock: _clock);
        await _db.SaveChangesAsync();
        Assert.Equal("updated", Assert.Single(third).Status);
        Assert.Equal(batchB, (await _db.Members.SingleAsync(m => m.Code == "00123")).BatchId);
        Assert.Equal(1, await _db.Members.CountAsync(m => m.TenantId == tenantId && m.Code == "00123"));
    }

    [Fact]
    public async Task Batch_schedule_rule_rejects_end_not_after_start()
    {
        Assert.False(BatchScheduleRule.IsValid(new TimeOnly(9, 0), new TimeOnly(9, 0)));
        Assert.False(BatchScheduleRule.IsValid(new TimeOnly(22, 0), new TimeOnly(2, 0)));
        Assert.True(BatchScheduleRule.IsValid(new TimeOnly(9, 0), new TimeOnly(17, 0)));
        Assert.True(BatchScheduleRule.IsValid(null, new TimeOnly(2, 0)));
        Assert.True(BatchScheduleRule.IsValid(new TimeOnly(9, 0), null));
    }

    public void Dispose()
    {
        _db.Dispose();
        _conn.Dispose();
    }

    private async Task<Guid> SeedTenantAsync()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t);
        await _db.SaveChangesAsync();
        return t.Id;
    }

    private async Task<Guid> SeedCenterAsync(Guid tenantId, string code = "C1")
    {
        var c = new Center { TenantId = tenantId, Code = code, Name = "Center", UpdatedAt = _clock.UtcNow };
        _db.Centers.Add(c);
        await _db.SaveChangesAsync();
        return c.Id;
    }

    private async Task<Guid> SeedBatchAsync(Guid tenantId, string code)
    {
        var existingCenter = await _db.Centers
            .FirstOrDefaultAsync(c => c.TenantId == tenantId && c.Code == "C1");
        var centerId = existingCenter?.Id ?? await SeedCenterAsync(tenantId);
        var b = new Batch
        {
            TenantId = tenantId, CenterId = centerId, Code = code, Name = code,
            StartsOn = new DateOnly(2026, 1, 5), UpdatedAt = _clock.UtcNow,
        };
        _db.Batches.Add(b);
        await _db.SaveChangesAsync();
        return b.Id;
    }

    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}
