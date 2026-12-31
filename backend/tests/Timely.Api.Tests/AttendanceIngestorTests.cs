using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// Uses SQLite in-memory as the relational provider so unique-constraint and
/// idempotency semantics are exercised (Npgsql remains the production provider).
/// </summary>
public sealed class AttendanceIngestorTests : IDisposable
{
    private readonly SqliteConnection _connection = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc));

    public AttendanceIngestorTests()
    {
        _connection.Open();
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseSqlite(_connection)
            .Options;
        _db = new AppDbContext(options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Replaying_the_same_chunk_never_duplicates_rows()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = NewEvent();

        var first = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        var second = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        Assert.Equal("accepted", first.Single().Outcome);
        Assert.Equal("duplicate", second.Single().Outcome);
        Assert.Equal(_clock.UtcNow, second.Single().ServerTimestamp); // server time is canonical and replay-stable
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
        Assert.Equal(2, await _db.SyncAudits.CountAsync());
    }

    [Fact]
    public async Task Invalid_kind_or_source_is_rejected_and_not_stored()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);

        var bad = NewEvent() with { Kind = "teleport", IdempotencyKey = "k-bad" };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [bad], default);

        Assert.Equal("rejected", result.Single().Outcome);
        Assert.Empty(_db.AttendanceEvents.Local);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Server_day_follows_the_device_tap_day_not_the_sync_receipt_day()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);

        // Client clock ~30h in the past: the tap happened on the previous IST
        // day even though the server received it today. Attendance belongs to
        // the tap's business day, so ServerDay groups with the tap.
        var evt = NewEvent() with { ClientTimestamp = _clock.UtcNow.AddHours(-30) };
        await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 15), stored.ServerDay);
        Assert.Equal(_clock.UtcNow, stored.ServerTimestamp); // receipt kept for audit only
        Assert.Equal(_clock.UtcNow.AddHours(-30), stored.ClientTimestamp); // device clock retained for audit only
    }

    [Fact]
    public async Task Tap_before_midnight_IST_synced_after_midnight_stays_on_tap_day_and_session()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);

        // Tap at 23:50 IST on 2026-12-15 = 18:20 UTC 15 Dec.
        // Server receives it at 04:00 UTC 16 Dec = 09:30 IST 16 Dec — next day.
        var tapAt = new DateTime(2026, 12, 15, 18, 20, 0, DateTimeKind.Utc);
        var evt = NewEvent() with { ClientTimestamp = tapAt };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        Assert.Equal("accepted", result.Single().Outcome);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 15), stored.ServerDay);      // tap day
        Assert.Equal(_clock.UtcNow, stored.ServerTimestamp);             // next-day receipt

        // Rollup queued for the tap day — the percentage row lands on 15 Dec.
        var queued = await _db.RollupQueue.ToListAsync();
        Assert.Contains(queued, q => q.TenantId == tenantId && q.Day == new DateOnly(2026, 12, 15));
    }

    [Fact]
    public async Task Constraint_conflict_mid_batch_keeps_prior_events_and_audits()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);

        var good = NewEvent();
        var sameId = NewEvent() with { Id = good.Id, IdempotencyKey = "k-other" };

        var results = await ingestor.IngestAsync(tenantId, tenantId, [good, sameId], default);

        Assert.Equal("accepted", results[0].Outcome);
        Assert.Equal("duplicate", results[1].Outcome); // PK conflict recovered as duplicate, not a 500
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
        Assert.Equal(2, await _db.SyncAudits.CountAsync()); // audit for the first event survives the conflict
    }

    [Fact]
    public async Task Missing_ids_or_keys_are_rejected_without_touching_storage()
    {
        var tenantId = await SeedTenantUserAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);

        var noId = NewEvent() with { Id = Guid.Empty, IdempotencyKey = "k-noid" };
        var noKey = NewEvent() with { IdempotencyKey = "" };
        var results = await ingestor.IngestAsync(tenantId, tenantId, [noId, noKey], default);

        Assert.All(results, r => Assert.Equal("rejected", r.Outcome));
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
    }

    private AttendanceEventIn NewEvent() => new(
        Id: Guid.NewGuid(),
        IdempotencyKey: "k-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in",
        ClientTimestamp: _clock.UtcNow,
        MemberId: null,
        BatchId: null,
        CenterId: null,
        Latitude: 12.97,
        Longitude: 77.59,
        GpsAccuracyMeters: 8.5,
        PhotoObjectKey: null,
        Reason: null,
        Source: "app_foreground",
        Attempt: 1);

    private async Task<Guid> SeedTenantUserAsync()
    {
        var tenant = new Tenant { Name = "t-" + Guid.NewGuid().ToString("N") };
        var user = new User
        {
            TenantId = tenant.Id, EmployeeCode = "E1", FullName = "T", Role = "trainer",
            PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow,
        };
        _db.Tenants.Add(tenant);
        _db.Users.Add(user);
        await _db.SaveChangesAsync();
        return tenant.Id;
    }

    public void Dispose()
    {
        _db.Dispose();
        _connection.Dispose();
    }

    private sealed class FixedClock(DateTime now) : IClock
    {
        public DateTime UtcNow => now.ToUniversalTime();
    }
}
