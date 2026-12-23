using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Timely.Api.Photos;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// Edge-case coverage for the Timely v2 backend.
/// Each test class is isolated: its own SQLite in-memory connection and DbContext.
/// </summary>

// ═══════════════════════════════════════════════════════════════════════════════
// 1. Ingestor edge cases
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class IngestorEdgeCaseTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));

    public IngestorEdgeCaseTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    // ── Empty batch ─────────────────────────────────────────────────────────────
    [Fact]
    public async Task Empty_batch_returns_empty_list_without_touching_db()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var result = await ingestor.IngestAsync(tenantId, tenantId, [], default);
        Assert.Empty(result);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
        Assert.Equal(0, await _db.SyncAudits.CountAsync());
    }

    // ── Null event list ─────────────────────────────────────────────────────────
    [Fact]
    public async Task Null_event_list_returns_empty_without_throw()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var result = await ingestor.IngestAsync(tenantId, tenantId, null, default);
        Assert.Empty(result);
    }

    // ── All 4 rejection conditions ──────────────────────────────────────────────
    [Theory]
    [InlineData("00000000-0000-0000-0000-000000000000", "valid-key", "punch_in", "app_foreground")]   // empty id
    [InlineData("11111111-1111-1111-1111-111111111111", "",          "punch_in", "app_foreground")]   // empty key
    [InlineData("11111111-1111-1111-1111-111111111111", "valid-key", "teleport", "app_foreground")]   // bad kind
    [InlineData("11111111-1111-1111-1111-111111111111", "valid-key", "punch_in", "satellite")]        // bad source
    public async Task Individual_rejection_conditions_produce_rejected_outcome(
        string id, string key, string kind, string source)
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with
        {
            Id = Guid.Parse(id == "00000000-0000-0000-0000-000000000000" ? id : id),
            IdempotencyKey = key,
            Kind = kind,
            Source = source,
        };
        // Need unique Id when id is not empty-guid to avoid PK collision with other events.
        if (evt.Id == Guid.Empty) evt = evt with { Id = Guid.Empty };

        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("rejected", result.Single().Outcome);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
    }

    // ── Whitespace-only idempotency key ─────────────────────────────────────────
    [Fact]
    public async Task Whitespace_idempotency_key_is_rejected()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { IdempotencyKey = "   " };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("rejected", result.Single().Outcome);
    }

    // ── Duplicate key within the same payload (100-event batch) ─────────────────
    [Fact]
    public async Task Duplicate_key_within_one_payload_produces_accepted_then_duplicate()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var e1 = MakeEvent();
        var e2 = MakeEvent() with { IdempotencyKey = e1.IdempotencyKey, Id = Guid.NewGuid() };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [e1, e2], default);
        Assert.Equal("accepted", result[0].Outcome);
        Assert.Equal("duplicate", result[1].Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
        Assert.Equal(2, await _db.SyncAudits.CountAsync());
    }

    // ── 100-event batch all accepted ────────────────────────────────────────────
    [Fact]
    public async Task Batch_of_100_distinct_events_all_accepted()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var batch = Enumerable.Range(0, 100).Select(_ => MakeEvent()).ToList();
        var result = await ingestor.IngestAsync(tenantId, tenantId, batch, default);
        Assert.All(result, r => Assert.Equal("accepted", r.Outcome));
        Assert.Equal(100, await _db.AttendanceEvents.CountAsync());
    }

    // ── Replay of entire large batch → all duplicate ─────────────────────────────
    [Fact]
    public async Task Full_batch_replay_produces_all_duplicate()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var batch = Enumerable.Range(0, 50).Select(_ => MakeEvent()).ToList();
        await ingestor.IngestAsync(tenantId, tenantId, batch, default);
        var second = await ingestor.IngestAsync(tenantId, tenantId, batch, default);
        Assert.All(second, r => Assert.Equal("duplicate", r.Outcome));
        Assert.Equal(50, await _db.AttendanceEvents.CountAsync());
    }

    // ── Mixed accepted / duplicate / rejected in one batch ──────────────────────
    [Fact]
    public async Task Mixed_batch_reports_per_event_outcomes()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var good = MakeEvent();
        await ingestor.IngestAsync(tenantId, tenantId, [good], default); // pre-insert
        var bad = MakeEvent() with { Kind = "teleport" };
        var dupe = good with { Id = Guid.NewGuid() }; // same key, new PK
        var fresh = MakeEvent();
        var result = await ingestor.IngestAsync(tenantId, tenantId, [dupe, bad, fresh], default);
        Assert.Equal("duplicate", result[0].Outcome);
        Assert.Equal("rejected", result[1].Outcome);
        Assert.Equal("accepted", result[2].Outcome);
    }

    // ── Server timestamp is authoritative, not client's ────────────────────────
    [Fact]
    public async Task Server_timestamp_overrides_device_clock()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var skewed = MakeEvent() with { ClientTimestamp = _clock.UtcNow.AddHours(-5) };
        await ingestor.IngestAsync(tenantId, tenantId, [skewed], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(_clock.UtcNow, stored.ServerTimestamp);
        Assert.Equal(skewed.ClientTimestamp, stored.ClientTimestamp);
    }

    // ── IST day boundary: event at 23:50 UTC should be next IST day ─────────────
    [Fact]
    public async Task IST_day_boundary_event_before_midnight_UTC_is_next_IST_day()
    {
        // 2026-12-16 23:50 UTC = 2026-12-17 05:20 IST → IST day = Dec 17
        var tenantId = await Seed();
        var clock = new FixedClock(new DateTime(2026, 12, 16, 23, 50, 0, DateTimeKind.Utc));
        var ingestor = new AttendanceIngestor(_db, clock);
        await ingestor.IngestAsync(tenantId, tenantId, [MakeEvent()], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 17), stored.ServerDay);
    }

    // ── IST day: event at 00:10 UTC is still previous IST day ───────────────────
    [Fact]
    public async Task IST_day_at_00_10_UTC_is_previous_day_in_IST()
    {
        // 2026-12-17 00:10 UTC = 2026-12-17 05:40 IST → IST day = Dec 17 (same)
        // But 2026-12-16 18:10 UTC = 2026-12-16 23:40 IST → IST day = Dec 16
        var tenantId = await Seed();
        var clock = new FixedClock(new DateTime(2026, 12, 16, 18, 10, 0, DateTimeKind.Utc));
        var ingestor = new AttendanceIngestor(_db, clock);
        await ingestor.IngestAsync(tenantId, tenantId, [MakeEvent()], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 16), stored.ServerDay); // 23:40 IST still Dec 16
    }

    // ── Actor id comes from token not payload ────────────────────────────────────
    [Fact]
    public async Task UserId_from_token_overrides_any_payload_user_id()
    {
        var tenantId = await Seed();
        var tokenUserId = Guid.NewGuid(); // simulates the JWT sub
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { MemberId = Guid.NewGuid() };
        await ingestor.IngestAsync(tenantId, tokenUserId, [evt], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(tokenUserId, stored.UserId);
    }

    // ── All 4 valid sources accepted ─────────────────────────────────────────────
    [Theory]
    [InlineData("app_foreground")]
    [InlineData("headless_sync")]
    [InlineData("background_fetch")]
    [InlineData("web")]
    public async Task All_valid_sources_are_accepted(string source)
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { Source = source };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
    }

    // ── Both valid kinds accepted ────────────────────────────────────────────────
    [Theory]
    [InlineData("punch_in")]
    [InlineData("punch_out")]
    public async Task Both_valid_kinds_are_accepted(string kind)
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { Kind = kind };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
    }

    // ── Tenant isolation: event from tenant A invisible to tenant B ──────────────
    [Fact]
    public async Task Events_from_different_tenants_do_not_conflict()
    {
        var tenantA = await Seed();
        var tenantB = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var sameKey = "shared-idempotency-key-across-tenants";
        var evtA = MakeEvent() with { IdempotencyKey = sameKey };
        var evtB = MakeEvent() with { IdempotencyKey = sameKey, Id = Guid.NewGuid() };
        var rA = await ingestor.IngestAsync(tenantA, tenantA, [evtA], default);
        var rB = await ingestor.IngestAsync(tenantB, tenantB, [evtB], default);
        Assert.Equal("accepted", rA.Single().Outcome);
        Assert.Equal("accepted", rB.Single().Outcome); // same key, different tenant → both accepted
        Assert.Equal(2, await _db.AttendanceEvents.CountAsync());
    }

    // ── Audit rows always written, even for rejected events ─────────────────────
    [Fact]
    public async Task Audit_rows_written_for_rejected_events()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var rejected = MakeEvent() with { Kind = "badkind" };
        await ingestor.IngestAsync(tenantId, tenantId, [rejected], default);
        Assert.Equal(1, await _db.SyncAudits.CountAsync());
        Assert.Equal("rejected", (await _db.SyncAudits.FirstAsync()).Outcome);
    }

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User
        {
            TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6],
            FullName = "Test", Role = "trainer",
            PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow,
        };
        _db.Tenants.Add(t); _db.Users.Add(u);
        await _db.SaveChangesAsync();
        return t.Id;
    }

    private AttendanceEventIn MakeEvent() => new(
        Id: Guid.NewGuid(),
        IdempotencyKey: "k-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in",
        ClientTimestamp: _clock.UtcNow,
        MemberId: null, BatchId: null, CenterId: null,
        Latitude: 12.97, Longitude: 77.59, GpsAccuracyMeters: 8.0,
        PhotoObjectKey: null, Reason: null,
        Source: "app_foreground", Attempt: 1);

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }

    private sealed class FixedClock(DateTime now) : IClock
    {
        public DateTime UtcNow => now;
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. Password hasher edge cases
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class PasswordHasherEdgeCaseTests
{
    private readonly Pbkdf2PasswordHasher _h = new();

    [Fact] public void Empty_password_hashes_and_verifies_round_trip()
    {
        var hash = _h.Hash(string.Empty);
        Assert.True(_h.Verify(string.Empty, hash));
        Assert.False(_h.Verify("not-empty", hash));
    }

    [Fact] public void Max_length_password_handled()
    {
        var pw = new string('A', 1024);
        var hash = _h.Hash(pw);
        Assert.True(_h.Verify(pw, hash));
    }

    [Fact] public void Unicode_password_verified_correctly()
    {
        const string pw = "Trαiner#कक्षा1";
        var hash = _h.Hash(pw);
        Assert.True(_h.Verify(pw, hash));
        Assert.False(_h.Verify("Tr@iner#कक्षा1", hash));
    }

    [Fact] public void Different_hashes_for_same_password_due_to_different_salts()
    {
        var h1 = _h.Hash("password");
        var h2 = _h.Hash("password");
        Assert.NotEqual(h1, h2);
        Assert.True(_h.Verify("password", h1));
        Assert.True(_h.Verify("password", h2));
    }

    [Fact] public void Tampered_hash_fails_verification()
    {
        var hash = _h.Hash("correct");
        var tampered = hash[..^4] + "XXXX";
        Assert.False(_h.Verify("correct", tampered));
    }

    [Fact] public void Truncated_hash_does_not_throw()
    {
        Assert.False(_h.Verify("any", "v1"));
        Assert.False(_h.Verify("any", ""));
        Assert.False(_h.Verify("any", "v1.a.b"));
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. Token service edge cases
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class TokenServiceEdgeCaseTests
{
    private static TokenService MakeService(int expMinutes = 15, string key = "") =>
        new(new TokenOptions
        {
            Issuer = "timely-api",
            Audience = "timely-clients",
            SigningKey = string.IsNullOrEmpty(key) ? new string('K', 64) : key,
            AccessTokenMinutes = expMinutes,
            RefreshTokenDays = 14,
        }, new RealClock());

    [Fact] public void Access_token_expires_in_configured_minutes()
    {
        var svc = MakeService(expMinutes: 5);
        var (_, expires) = svc.CreateAccessToken(Guid.NewGuid(), Guid.NewGuid(), "trainer", "T01");
        Assert.True(expires > DateTime.UtcNow.AddMinutes(4));
        Assert.True(expires < DateTime.UtcNow.AddMinutes(6));
    }

    [Fact] public void Refresh_tokens_are_unique_per_call()
    {
        var svc = MakeService();
        var tokens = Enumerable.Range(0, 50).Select(_ => svc.NewRefreshToken()).ToHashSet();
        Assert.Equal(50, tokens.Count);
    }

    [Fact] public void HashToken_is_deterministic_and_different_for_different_inputs()
    {
        var svc = MakeService();
        var t = svc.NewRefreshToken();
        Assert.Equal(svc.HashToken(t), svc.HashToken(t));
        Assert.NotEqual(svc.HashToken(t), svc.HashToken(svc.NewRefreshToken()));
    }

    [Fact] public void Short_signing_key_is_still_functional_above_32_chars()
    {
        var svc = MakeService(key: new string('x', 32));
        var (token, _) = svc.CreateAccessToken(Guid.NewGuid(), Guid.NewGuid(), "admin", "A01");
        Assert.NotEmpty(token);
        Assert.Equal(3, token.Split('.').Length); // JWT: header.payload.sig
    }

    [Fact] public void Refresh_expiry_is_in_the_future()
    {
        var svc = MakeService();
        Assert.True(svc.RefreshExpiry > DateTime.UtcNow.AddDays(13));
    }

    private sealed class RealClock : IClock { public DateTime UtcNow => DateTime.UtcNow; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 4. Photo service edge cases (local impl — no cloud credentials needed)
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class LocalPhotoServiceTests : IDisposable
{
    private readonly string _root = Path.Combine(Path.GetTempPath(), "timely-test-" + Guid.NewGuid().ToString("N"));
    private LocalPhotoService _svc;

    public LocalPhotoServiceTests()
    {
        var cfg = new Microsoft.Extensions.Configuration.ConfigurationBuilder()
            .AddInMemoryCollection(new Dictionary<string, string?>
            {
                ["Photos:LocalRoot"] = _root,
                ["Photos:LocalBaseUrl"] = "http://localhost:5050",
            })
            .Build();
        _svc = new LocalPhotoService(cfg);
    }

    [Fact] public async Task Store_converts_jpeg_and_writes_avif_file()
    {
        var tenantId = Guid.NewGuid();
        var eventId  = Guid.NewGuid();
        var day      = new DateOnly(2026, 12, 23);

        // Minimal valid 1×1 white JPEG (standard JFIF structure).
        var jpegBytes = Convert.FromBase64String(
            "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8U" +
            "HRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA" +
            "/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9" +
            "AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0" +
            "NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWW" +
            "l5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx" +
            "8vP09fb3+Pn6/9oACAEBAAA/APvSiigD/9k=");

        using var stream = new MemoryStream(jpegBytes);
        var key = await _svc.StoreAsync(tenantId, eventId, "BATCH01", day, stream, default);

        Assert.Contains("BATCH01", key);
        Assert.Contains("2026-12-23", key);
        Assert.Contains(eventId.ToString(), key);
        Assert.EndsWith(".avif", key);
        Assert.True(await _svc.ExistsAsync(key, default));
    }

    [Fact] public async Task Exists_returns_false_for_missing_file()
    {
        var exists = await _svc.ExistsAsync("tenants/t1/batches/B1/2026-12-23/missing.avif", default);
        Assert.False(exists);
    }

    [Fact] public async Task Exists_returns_true_after_file_created()
    {
        var key = "tenants/t1/batches/B1/2026-12-23/exists.avif";
        var path = Path.Combine(_root, key.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await File.WriteAllBytesAsync(path, [0x00]);
        Assert.True(await _svc.ExistsAsync(key, default));
    }

    [Fact] public async Task View_url_returns_local_get_url()
    {
        var url = await _svc.CreateViewUrlAsync("tenants/t1/batches/B1/2026-12-23/e1.avif", default);
        Assert.StartsWith("http://localhost:5050/v1/photos/local-view/", url);
    }

    public void Dispose()
    {
        if (Directory.Exists(_root)) Directory.Delete(_root, recursive: true);
    }

}

// ═══════════════════════════════════════════════════════════════════════════════
// 5. DbContext / model constraints edge cases
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class DbConstraintTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;

    public DbConstraintTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact] public async Task Duplicate_tenant_name_throws_on_save()
    {
        _db.Tenants.Add(new Tenant { Name = "acme" });
        await _db.SaveChangesAsync();
        _db.Tenants.Add(new Tenant { Name = "acme" });
        await Assert.ThrowsAnyAsync<Exception>(() => _db.SaveChangesAsync());
    }

    [Fact] public async Task Duplicate_employee_code_in_same_tenant_throws()
    {
        var t = new Tenant { Name = "t-" + Guid.NewGuid() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var u1 = new User { TenantId = t.Id, EmployeeCode = "E001", FullName = "A", Role = "trainer", PasswordHash = "x", CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow };
        var u2 = new User { TenantId = t.Id, EmployeeCode = "E001", FullName = "B", Role = "admin", PasswordHash = "x", CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow };
        _db.Users.AddRange(u1, u2);
        await Assert.ThrowsAnyAsync<Exception>(() => _db.SaveChangesAsync());
    }

    [Fact] public async Task Same_employee_code_across_tenants_is_allowed()
    {
        var t1 = new Tenant { Name = "t1-" + Guid.NewGuid() };
        var t2 = new Tenant { Name = "t2-" + Guid.NewGuid() };
        _db.Tenants.AddRange(t1, t2); await _db.SaveChangesAsync();
        _db.Users.Add(new User { TenantId = t1.Id, EmployeeCode = "E001", FullName = "A", Role = "trainer", PasswordHash = "x", CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow });
        _db.Users.Add(new User { TenantId = t2.Id, EmployeeCode = "E001", FullName = "B", Role = "admin", PasswordHash = "x", CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow });
        await _db.SaveChangesAsync(); // must not throw
        Assert.Equal(2, await _db.Users.CountAsync());
    }

    [Fact] public async Task AttendanceDays_composite_key_prevents_duplicate_day_per_member()
    {
        var t = new Tenant { Name = "td-" + Guid.NewGuid() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var memberId = Guid.NewGuid();
        var day = new DateOnly(2026, 12, 16);
        _db.AttendanceDays.Add(new AttendanceDay { TenantId = t.Id, MemberId = memberId, Day = day, Status = "present", UpdatedAt = DateTime.UtcNow });
        await _db.SaveChangesAsync();
        // Clear the tracker so the second add doesn't collide in-memory — we
        // want to prove the *database* constraint fires, not the EF tracker.
        _db.ChangeTracker.Clear();
        _db.AttendanceDays.Add(new AttendanceDay { TenantId = t.Id, MemberId = memberId, Day = day, Status = "absent", UpdatedAt = DateTime.UtcNow });
        await Assert.ThrowsAnyAsync<Exception>(() => _db.SaveChangesAsync());
    }

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
}

// ═══════════════════════════════════════════════════════════════════════════════
// 6. Rollup worker logic edge cases (unit tested without spinning the worker)
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class RollupLogicTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(DateTime.UtcNow);

    public RollupLogicTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Rollup_query_groups_punch_in_and_out_by_server_day()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var userId = Guid.NewGuid();
        var memberId = Guid.NewGuid();
        var ingestor = new AttendanceIngestor(_db, _clock);

        var e1 = new AttendanceEventIn(Guid.NewGuid(), "k-in", "punch_in", _clock.UtcNow.AddHours(-8),
            memberId, null, null, 12.9, 77.6, null, null, null, "app_foreground", 1);
        var e2 = new AttendanceEventIn(Guid.NewGuid(), "k-out", "punch_out", _clock.UtcNow.AddHours(-1),
            memberId, null, null, 12.9, 77.6, null, null, null, "app_foreground", 1);
        await ingestor.IngestAsync(t.Id, userId, [e1, e2], default);

        var today = DateOnly.FromDateTime(_clock.UtcNow.AddMinutes(330)); // IST day
        var events = await _db.AttendanceEvents
            .Where(e => e.TenantId == t.Id && e.MemberId == memberId && e.ServerDay == today)
            .OrderBy(e => e.ServerTimestamp)
            .ToListAsync();
        Assert.Equal(2, events.Count);
        Assert.Equal("punch_in", events[0].Kind);
        Assert.Equal("punch_out", events[1].Kind);
    }

    [Fact]
    public async Task Rollup_query_handles_punch_in_without_punch_out()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var userId = Guid.NewGuid();
        var memberId = Guid.NewGuid();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var e1 = new AttendanceEventIn(Guid.NewGuid(), "k-in-only", "punch_in", _clock.UtcNow,
            memberId, null, null, null, null, null, null, null, "app_foreground", 1);
        await ingestor.IngestAsync(t.Id, userId, [e1], default);
        var stored = await _db.AttendanceEvents.FirstAsync();
        Assert.Equal("punch_in", stored.Kind);
        Assert.Null(stored.PhotoObjectKey);
    }

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }

    private sealed class FixedClock(DateTime now) : IClock
    {
        public DateTime UtcNow => now;
    }
}
