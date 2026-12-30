using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Claims;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

// ═══════════════════════════════════════════════════════════════════════════════
// Layer A — Entity / DB tests (no HTTP)
// Exercises the SessionStart entity, its unique constraint, and the
// ToUtcForIstDay helper directly against SQLite in-memory.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class SessionStartEntityTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc)); // 09:30 IST

    public SessionStartEntityTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    // ── Failing before Change 4: SessionStart entity does not exist on the DB ──

    [Fact]
    public async Task First_start_stores_client_time_separately_from_server_time()
    {
        var (tenantId, batchId, userId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);

        // Device was offline for 2 hours; clientStartedAt is 2 hours before server receipt.
        var clientStarted  = _clock.UtcNow.AddHours(-2);
        var serverReceived = _clock.UtcNow;

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt  = clientStarted,
            ServerReceivedAt = serverReceived,
            ClockDriftSeconds = 0,  // device clock was accurate — only sync delay
            IsSuspicious = false,
        });
        await _db.SaveChangesAsync();

        var stored = await _db.SessionStarts.SingleAsync();
        Assert.Equal(clientStarted,  stored.ClientStartedAt);
        Assert.Equal(serverReceived, stored.ServerReceivedAt);
        Assert.NotEqual(stored.ClientStartedAt, stored.ServerReceivedAt);
        Assert.False(stored.IsSuspicious);
    }

    [Fact]
    public async Task Second_start_is_idempotent_first_write_wins()
    {
        var (tenantId, batchId, userId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt  = _clock.UtcNow,
            ServerReceivedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();

        // Second attempt — unique index must fire.
        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt  = _clock.UtcNow.AddMinutes(5),
            ServerReceivedAt = _clock.UtcNow.AddMinutes(5),
        });
        var ex = await Record.ExceptionAsync(() => _db.SaveChangesAsync());
        Assert.NotNull(ex); // unique constraint violation

        // Original row is unchanged.
        _db.ChangeTracker.Clear();
        var stored = await _db.SessionStarts.SingleAsync();
        Assert.Equal(_clock.UtcNow, stored.ClientStartedAt);
    }

    [Fact]
    public async Task Start_for_different_batch_does_not_appear_in_other_batch_query()
    {
        var (tenantId, batchA, userId) = await Seed();
        var (_, batchB, _)             = await Seed();
        var istDay = new DateOnly(2026, 12, 16);

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchA, IstDay = istDay,
            ClientStartedAt = _clock.UtcNow, ServerReceivedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();

        var rowForB = await _db.SessionStarts
            .FirstOrDefaultAsync(s => s.TenantId == tenantId && s.BatchId == batchB && s.IstDay == istDay);
        Assert.Null(rowForB);
    }

    [Fact]
    public async Task Drift_flag_set_when_device_clock_differs_by_more_than_5_min()
    {
        var (tenantId, batchId, userId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        const int driftSecs = 400; // > 300 → suspicious

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt   = _clock.UtcNow,
            ServerReceivedAt  = _clock.UtcNow,
            ClockDriftSeconds = driftSecs,
            IsSuspicious      = driftSecs > 300,
        });
        await _db.SaveChangesAsync();

        var stored = await _db.SessionStarts.SingleAsync();
        Assert.True(stored.IsSuspicious);
        Assert.Equal(400, stored.ClockDriftSeconds);
    }

    [Fact]
    public async Task Drift_flag_clear_when_clock_accurate()
    {
        var (tenantId, batchId, userId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        const int driftSecs = 2;

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt   = _clock.UtcNow,
            ServerReceivedAt  = _clock.UtcNow,
            ClockDriftSeconds = driftSecs,
            IsSuspicious      = driftSecs > 300,
        });
        await _db.SaveChangesAsync();

        var stored = await _db.SessionStarts.SingleAsync();
        Assert.False(stored.IsSuspicious);
    }

    [Fact]
    public async Task ScheduledTimes_snapshotted_and_returned_correctly()
    {
        var (tenantId, batchId, userId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);

        // 09:30 IST = 04:00 UTC; 12:30 IST = 07:00 UTC
        var schedStart = new DateTime(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc);
        var schedEnd   = new DateTime(2026, 12, 16, 7, 0, 0, DateTimeKind.Utc);

        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenantId, UserId = userId, BatchId = batchId, IstDay = istDay,
            ClientStartedAt    = _clock.UtcNow,
            ServerReceivedAt   = _clock.UtcNow,
            ScheduledStartUtc  = schedStart,
            ScheduledEndUtc    = schedEnd,
        });
        await _db.SaveChangesAsync();

        var stored = await _db.SessionStarts.SingleAsync();
        Assert.Equal(schedStart, stored.ScheduledStartUtc);
        Assert.Equal(schedEnd,   stored.ScheduledEndUtc);
    }

    [Fact]
    public void ToUtcForIstDay_converts_IST_time_to_UTC_correctly()
    {
        // 09:30 IST on 2026-12-16 = 04:00 UTC on 2026-12-16
        var result = SessionEndpoints.ToUtcForIstDay(
            new DateOnly(2026, 12, 16),
            new TimeOnly(9, 30));
        Assert.Equal(new DateTime(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc), result);
    }

    [Fact]
    public void ToUtcForIstDay_midnight_crossing_converts_correctly()
    {
        // 00:30 IST on 2026-12-17 = 19:00 UTC on 2026-12-16
        var result = SessionEndpoints.ToUtcForIstDay(
            new DateOnly(2026, 12, 17),
            new TimeOnly(0, 30));
        Assert.Equal(new DateTime(2026, 12, 16, 19, 0, 0, DateTimeKind.Utc), result);
    }

    [Fact]
    public void ToUtcForIstDay_null_time_returns_null()
    {
        var result = SessionEndpoints.ToUtcForIstDay(new DateOnly(2026, 12, 16), null);
        Assert.Null(result);
    }

    // ── Helper ──────────────────────────────────────────────────────────────

    private async Task<(Guid tenantId, Guid batchId, Guid userId)> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var c = new Center { TenantId = t.Id, Code = "C-" + Guid.NewGuid().ToString("N")[..6], Name = "Ctr", UpdatedAt = _clock.UtcNow };
        _db.Centers.Add(c); await _db.SaveChangesAsync();
        var b = new Batch { TenantId = t.Id, CenterId = c.Id, Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch", StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = _clock.UtcNow };
        _db.Batches.Add(b); await _db.SaveChangesAsync();
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Users.Add(u); await _db.SaveChangesAsync();
        return (t.Id, b.Id, u.Id);
    }

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer B — Ingestor: 48-h reject removed; punch_out never blocked; drift persisted
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class IngestorClockAndGateTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));

    public IngestorClockAndGateTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Event_with_clientTimestamp_72h_in_past_is_accepted()
    {
        // Previously this was rejected with clock_drift. Now it must be accepted.
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { ClientTimestamp = _clock.UtcNow.AddHours(-72) };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Event_with_clientTimestamp_far_in_future_is_accepted()
    {
        // Even a wildly wrong future clock must not cause data loss.
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { ClientTimestamp = _clock.UtcNow.AddDays(10) };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
    }

    [Fact]
    public async Task Drift_is_persisted_from_X_Device_Time_header_not_from_clientTimestamp()
    {
        // Device was offline for 2 hours (clientTimestamp is 2h old) but clock is accurate.
        // X-Device-Time = server now → drift = 0.
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { ClientTimestamp = _clock.UtcNow.AddHours(-2) };
        // deviceTimeAtUpload = server time → no clock error
        await ingestor.IngestAsync(tenantId, tenantId, [evt], default,
            deviceTimeAtUpload: _clock.UtcNow);
        var stored = await _db.AttendanceEvents.SingleAsync();
        // Drift ~0 (small rounding), definitely not 2 hours.
        Assert.True(stored.ClockDriftSeconds < 5);
        Assert.False(stored.IsClockSuspicious);
    }

    [Fact]
    public async Task Drift_is_suspicious_when_device_clock_6_min_fast_at_upload()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent();
        // X-Device-Time is 6 minutes ahead of server
        await ingestor.IngestAsync(tenantId, tenantId, [evt], default,
            deviceTimeAtUpload: _clock.UtcNow.AddMinutes(6));
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.True(stored.ClockDriftSeconds > 300);
        Assert.True(stored.IsClockSuspicious);
    }

    [Fact]
    public async Task PunchOut_is_accepted_even_after_session_ended()
    {
        // Trainer ended session at T. Offline punch_out with clientTimestamp < endedAt
        // must still be accepted — it was made during the session.
        var (tenantId, batchId) = await SeedWithBatch();
        var istDay = new DateOnly(2026, 12, 16);
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();

        var ingestor = new AttendanceIngestor(_db, _clock);
        var punchOut = MakeEvent() with
        {
            Kind = "punch_out",
            BatchId = batchId,
            ClientTimestamp = _clock.UtcNow.AddMinutes(-30), // before EndedAt
        };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [punchOut], default);
        Assert.Equal("accepted", result.Single().Outcome);
    }

    [Fact]
    public async Task PunchIn_made_before_session_end_is_accepted_even_when_synced_late()
    {
        // Marks made before the session ended are always accepted — sync delay
        // must never lose attendance data.
        var (tenantId, batchId) = await SeedWithBatch();
        var istDay = new DateOnly(2026, 12, 16);
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var punchIn = MakeEvent() with
        {
            Kind = "punch_in",
            BatchId = batchId,
            ClientTimestamp = _clock.UtcNow.AddMinutes(-30),
        };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [punchIn], default);
        Assert.Equal("accepted", result.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }
    [Fact]
    public async Task PunchIn_claimed_made_after_session_end_is_rejected()
    {
        // The gate now rejects only marks claimed to be made AFTER the session end.
        var (tenantId, batchId) = await SeedWithBatch();
        var istDay = new DateOnly(2026, 12, 16);
        var endedAt = _clock.UtcNow;
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = endedAt,
        });
        await _db.SaveChangesAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var punchIn = MakeEvent() with
        {
            Kind = "punch_in",
            BatchId = batchId,
            ClientTimestamp = endedAt.AddMinutes(20),
        };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [punchIn], default);
        Assert.Equal("rejected", result.Single().Outcome);
        Assert.Equal("session_ended", result.Single().Reason);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
    }

    private async Task<(Guid tenantId, Guid batchId)> SeedWithBatch()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var c = new Center { TenantId = t.Id, Code = "C-" + Guid.NewGuid().ToString("N")[..6], Name = "Ctr", UpdatedAt = _clock.UtcNow };
        _db.Centers.Add(c); await _db.SaveChangesAsync();
        var b = new Batch { TenantId = t.Id, CenterId = c.Id, Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch", StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = _clock.UtcNow };
        _db.Batches.Add(b); await _db.SaveChangesAsync();
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Users.Add(u); await _db.SaveChangesAsync();
        return (t.Id, b.Id);
    }

    private AttendanceEventIn MakeEvent() => new(
        Id: Guid.NewGuid(), IdempotencyKey: "k-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in", ClientTimestamp: _clock.UtcNow,
        MemberId: null, BatchId: null, CenterId: null,
        Latitude: null, Longitude: null, GpsAccuracyMeters: null,
        PhotoObjectKey: null, Reason: null, Source: "app_foreground", Attempt: 1);

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Layer C — HTTP tests via WebApplicationFactory<Program>
// Spins up the full ASP.NET Core pipeline with SQLite replacing Postgres.
// Tests real endpoints with real JWTs.
// ═══════════════════════════════════════════════════════════════════════════════

/// <summary>
/// Shared factory that substitutes SQLite for Postgres and disables seeding.
/// One factory per test class — shared across test methods via IClassFixture.
///
/// Program.cs registers the DbContext (Npgsql by default). Adding a second
/// registration would produce the "two database providers registered" error,
/// so we strip EVERY DbContext-related descriptor and every hosted service
/// before registering SQLite against the shared in-memory connection.
/// Hosted services (DayRollupWorker, PushWorker) are removed so background
/// ticks never race the assertions.
/// </summary>
public sealed class ApiFactory : WebApplicationFactory<Program>
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");

    public ApiFactory()
    {
        // SQLite ":memory:" databases live exactly as long as one open connection.
        // Open it now and never close it, then create the schema once so every
        // DbContext (test seeding and API request scopes) shares the same DB.
        _conn.Open();
        var opts = new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options;
        using var db = new AppDbContext(opts);
        db.Database.EnsureCreated();
    }

    protected override void ConfigureWebHost(Microsoft.AspNetCore.Hosting.IWebHostBuilder builder)
    {
        builder.UseSetting("environment", "Development");
        builder.ConfigureAppConfiguration((_, cfg) =>
        {
            cfg.AddInMemoryCollection(new Dictionary<string, string?> {
                ["Database:Provider"]      = "sqlite",
                ["ConnectionStrings:Sqlite"] = "DataSource=:memory:",
                ["Seed:Enabled"]           = "false",
                ["Seed:AdminPassword"]     = "",
                ["Seed:TrainerPassword"]   = "",
                ["Auth:SigningKey"]        = "test-signing-key-at-least-32-chars-long!!",
                ["Auth:Issuer"]            = "timely-api",
                ["Auth:Audience"]          = "timely-clients",
                ["Photos:Provider"]        = "local",
                ["Cors:Origins"]           = "*",
            });
        });

        builder.ConfigureServices(services =>
        {
            // Strip hosted services — background workers must not run in tests.
            var hosted = services
                .Where(d => d.ServiceType == typeof(Microsoft.Extensions.Hosting.IHostedService))
                .ToList();
            foreach (var d in hosted) services.Remove(d);

            // Strip every EF DbContext registration Program.cs made (options,
            // options-non-generic, AppDbContext itself, EF infrastructure, and
            // EF Core 9's IDbContextOptionsConfiguration<T> descriptors which
            // re-apply each Use<Provider>() call — leaving the Npgsql one in
            // place would merge both providers into one options object).
            var efDescriptors = services
                .Where(d =>
                    d.ServiceType == typeof(Microsoft.EntityFrameworkCore.DbContextOptions<AppDbContext>)
                    || d.ServiceType == typeof(Microsoft.EntityFrameworkCore.DbContextOptions)
                    || d.ServiceType == typeof(AppDbContext)
                    || (d.ServiceType.Name ?? string.Empty)
                        .StartsWith("IDbContextOptionsConfiguration", StringComparison.Ordinal)
                    || (d.ImplementationType?.Namespace ?? string.Empty)
                        .StartsWith("Microsoft.EntityFrameworkCore", StringComparison.Ordinal))
                .ToList();
            foreach (var d in efDescriptors) services.Remove(d);

            // Register SQLite bound to the shared, already-open connection so
            // test seeding via CreateDbContext and API requests see the same DB.
            services.AddDbContext<AppDbContext>(o => o.UseSqlite(_conn));
        });
    }

    public SqliteConnection Connection => _conn;

    public AppDbContext CreateDbContext()
    {
        var options = new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options;
        var db = new AppDbContext(options);
        db.Database.EnsureCreated();
        return db;
    }

    protected override void Dispose(bool disposing)
    {
        base.Dispose(disposing);
        if (disposing) _conn.Dispose();
    }
}

public sealed class SessionStartApiTests : IClassFixture<ApiFactory>
{
    private readonly ApiFactory _factory;
    private readonly HttpClient _client;

    public SessionStartApiTests(ApiFactory factory)
    {
        _factory = factory;
        // Ensure schema is created before any test runs.
        using var db = factory.CreateDbContext();
        _client = factory.CreateClient();
    }

    private async Task<(Guid tenantId, Guid batchId, Guid userId, string jwt)> SeedAndLogin()
    {
        using var db = _factory.CreateDbContext();
        var tenantId = Guid.NewGuid();
        var userId   = Guid.NewGuid();
        var batchId  = Guid.NewGuid();

        var tenant = new Tenant { Id = tenantId, Name = "T-" + tenantId.ToString("N")[..6] };
        db.Tenants.Add(tenant);
        await db.SaveChangesAsync();

        var center = new Center { TenantId = tenantId, Code = "C-" + Guid.NewGuid().ToString("N")[..6], Name = "Ctr", UpdatedAt = DateTime.UtcNow };
        db.Centers.Add(center);
        await db.SaveChangesAsync();

        var batch = new Batch
        {
            Id = batchId, TenantId = tenantId, CenterId = center.Id,
            Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch",
            StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = DateTime.UtcNow,
            ScheduledStartTime = new TimeOnly(9, 30),
            ScheduledEndTime   = new TimeOnly(12, 30),
        };
        db.Batches.Add(batch);

        var user = new User
        {
            Id = userId, TenantId = tenantId,
            EmployeeCode = "TR-" + Guid.NewGuid().ToString("N")[..6],
            FullName = "Trainer", Role = "trainer",
            PasswordHash = new Pbkdf2PasswordHasher().Hash("Pass#1234"),
            CreatedAt = DateTime.UtcNow, UpdatedAt = DateTime.UtcNow,
        };
        db.Users.Add(user);

        db.TrainerBatches.Add(new TrainerBatch
        {
            TenantId = tenantId, TrainerId = userId, BatchId = batchId,
            AssignedAt = DateTime.UtcNow,
        });
        await db.SaveChangesAsync();

        // Get a real JWT by logging in.
        var loginResp = await _client.PostAsJsonAsync("/v1/auth/login",
            new { employeeCode = user.EmployeeCode, password = "Pass#1234" });
        if (!loginResp.IsSuccessStatusCode)
        {
            var errBody = await loginResp.Content.ReadAsStringAsync();
            throw new Exception($"login failed HTTP {(int)loginResp.StatusCode}: {errBody}");
        }
        var auth = await loginResp.Content.ReadFromJsonAsync<AuthResponse>()
            ?? throw new Exception("no auth response");
        return (tenantId, batchId, userId, auth.AccessToken);
    }

    private sealed record AuthResponse(string AccessToken, DateTime AccessTokenExpiresAt, string RefreshToken);

    [Fact]
    public async Task POST_sessions_start_stores_client_time_and_scheduled_times()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        var istDay = new DateOnly(2026, 12, 16);
        var clientStart = new DateTime(2026, 12, 16, 3, 28, 0, DateTimeKind.Utc); // 08:58 IST

        var resp = await _client.PostAsJsonAsync("/v1/attendance/sessions/start", new
        {
            batchId      = batchId.ToString(),
            istDay       = istDay.ToString("yyyy-MM-dd"),
            clientStartedAt = clientStart.ToString("O"),
        });
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var body = await resp.Content.ReadFromJsonAsync<SessionStateResponse>();
        Assert.NotNull(body);
        Assert.True(body.Started);
        Assert.Equal(clientStart, body.ClientStartedAt);
        // Scheduled times must be snapshotted: 09:30 IST = 04:00 UTC; 12:30 IST = 07:00 UTC
        Assert.Equal(new DateTime(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc),  body.ScheduledStartUtc);
        Assert.Equal(new DateTime(2026, 12, 16, 7, 0, 0, DateTimeKind.Utc),  body.ScheduledEndUtc);
    }

    [Fact]
    public async Task POST_sessions_start_is_idempotent()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        var istDay = new DateOnly(2026, 12, 16);
        var clientStart = DateTime.UtcNow;

        var req = new { batchId = batchId.ToString(), istDay = istDay.ToString("yyyy-MM-dd"), clientStartedAt = clientStart.ToString("O") };
        var r1 = await _client.PostAsJsonAsync("/v1/attendance/sessions/start", req);
        var r2 = await _client.PostAsJsonAsync("/v1/attendance/sessions/start", req);
        Assert.Equal(HttpStatusCode.OK, r1.StatusCode);
        Assert.Equal(HttpStatusCode.OK, r2.StatusCode);

        // Exactly one row in DB for THIS batch+day (other tests share the fixture DB).
        using var db = _factory.CreateDbContext();
        Assert.Equal(1, await db.SessionStarts.CountAsync(s => s.BatchId == batchId));
    }

    [Fact]
    public async Task X_Device_Time_header_used_for_drift_not_client_started_at()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        // Device was offline 2 hours but clock is accurate.
        var clientStart  = DateTime.UtcNow.AddHours(-2);
        var deviceNow    = DateTime.UtcNow; // accurate clock

        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/attendance/sessions/start");
        req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        req.Headers.Add("X-Device-Time", deviceNow.ToString("O"));
        req.Content = JsonContent.Create(new
        {
            batchId      = batchId.ToString(),
            istDay       = new DateOnly(2026, 12, 17).ToString("yyyy-MM-dd"),
            clientStartedAt = clientStart.ToString("O"),
        });
        var resp = await _client.SendAsync(req);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        using var db = _factory.CreateDbContext();
        var row = await db.SessionStarts.SingleAsync();
        // Drift is small (device clock accurate), not 2 hours.
        Assert.True(row.ClockDriftSeconds < 60, $"expected drift < 60s, got {row.ClockDriftSeconds}s");
        Assert.False(row.IsSuspicious);
    }

    [Fact]
    public async Task GET_sessions_state_returns_start_and_no_end()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        var istDay = new DateOnly(2026, 12, 16);

        await _client.PostAsJsonAsync("/v1/attendance/sessions/start", new
        {
            batchId = batchId.ToString(),
            istDay = istDay.ToString("yyyy-MM-dd"),
            clientStartedAt = DateTime.UtcNow.ToString("O"),
        });

        var resp = await _client.GetAsync(
            $"/v1/attendance/sessions/state?batchId={batchId}&istDay={istDay:yyyy-MM-dd}");
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var body = await resp.Content.ReadFromJsonAsync<SessionStateResponse>();
        Assert.NotNull(body);
        Assert.True(body.Started);
        Assert.False(body.Ended);
        Assert.Null(body.EndedAt);
    }

    [Fact]
    public async Task GET_sessions_state_returns_both_start_and_end()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        var istDay = new DateOnly(2026, 12, 16);

        await _client.PostAsJsonAsync("/v1/attendance/sessions/start", new
        {
            batchId = batchId.ToString(),
            istDay  = istDay.ToString("yyyy-MM-dd"),
            clientStartedAt = DateTime.UtcNow.ToString("O"),
        });
        // End carries the device end time — it must be returned as the official end.
        var deviceEnd = DateTime.UtcNow;
        await _client.PostAsJsonAsync("/v1/attendance/sessions/end", new
        {
            batchId = batchId.ToString(),
            istDay  = istDay.ToString("yyyy-MM-dd"),
            clientEndedAt = deviceEnd.ToString("O"),
        });

        var resp = await _client.GetAsync(
            $"/v1/attendance/sessions/state?batchId={batchId}&istDay={istDay:yyyy-MM-dd}");
        var body = await resp.Content.ReadFromJsonAsync<SessionStateResponse>();
        Assert.NotNull(body);
        Assert.True(body.Started);
        Assert.True(body.Ended);
        Assert.Equal(deviceEnd, body.EndedAt);          // official end = device end time
        Assert.Equal(deviceEnd, body.ClientEndedAt);
    }

    [Fact]
    public async Task GET_sessions_state_and_legacy_ended_fall_back_to_server_end_when_no_device_time()
    {
        // Pre-column rows (no clientEndedAt) must surface EndedAt as the official end.
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);
        var istDay = new DateOnly(2026, 12, 17); // fresh day so no prior end row exists

        await _client.PostAsJsonAsync("/v1/attendance/sessions/start", new
        {
            batchId = batchId.ToString(),
            istDay  = istDay.ToString("yyyy-MM-dd"),
            clientStartedAt = DateTime.UtcNow.ToString("O"),
        });
        // End WITHOUT clientEndedAt — legacy payload shape.
        await _client.PostAsJsonAsync("/v1/attendance/sessions/end", new
        {
            batchId = batchId.ToString(),
            istDay  = istDay.ToString("yyyy-MM-dd"),
        });

        var state = await (await _client.GetAsync(
            $"/v1/attendance/sessions/state?batchId={batchId}&istDay={istDay:yyyy-MM-dd}"))
            .Content.ReadFromJsonAsync<SessionStateResponse>();
        Assert.NotNull(state);
        Assert.True(state.Ended);
        Assert.NotNull(state.EndedAt);      // server-receipt fallback is the official end
        Assert.Null(state.ClientEndedAt);

        var legacy = await (await _client.GetAsync(
            $"/v1/attendance/sessions/ended?batchId={batchId}&istDay={istDay:yyyy-MM-dd}"))
            .Content.ReadFromJsonAsync<SessionEndedBody>();
        Assert.NotNull(legacy);
        Assert.True(legacy.Ended);
        Assert.Equal(state.EndedAt, legacy.EndedAt); // legacy endpoint returns the same official end
    }

    private sealed record SessionEndedBody(bool Ended, DateTime? EndedAt);

    [Fact]
    public async Task POST_events_batch_uses_X_Device_Time_for_drift()
    {
        var (tenantId, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);

        var eventId = Guid.NewGuid();
        var idemKey = "k-" + Guid.NewGuid().ToString("N");

        var req = new HttpRequestMessage(HttpMethod.Post, "/v1/attendance/events:batch");
        req.Headers.Add("X-Device-Time", DateTime.UtcNow.AddMinutes(10).ToString("O")); // 10-min fast
        req.Content = JsonContent.Create(new
        {
            events = new[] { new {
                id = eventId.ToString(),
                idempotencyKey = idemKey,
                kind = "punch_in",
                clientTimestamp = DateTime.UtcNow.ToString("O"),
                batchId = batchId.ToString(),
                source = "app_foreground",
                attempt = 1,
            }}
        });

        var resp = await _client.SendAsync(req);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        using var db = _factory.CreateDbContext();
        // Scope to this test's own event — the fixture DB is shared across tests.
        var evt = await db.AttendanceEvents.SingleAsync(e => e.Id == eventId);
        Assert.True(evt.ClockDriftSeconds > 500, $"expected drift > 500s, got {evt.ClockDriftSeconds}s");
        Assert.True(evt.IsClockSuspicious);
    }

    [Fact]
    public async Task POST_events_batch_accepts_punch_in_with_72h_old_clientTimestamp()
    {
        // The old 48-h reject is gone. This must now succeed.
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);

        var eventId = Guid.NewGuid();
        var resp = await _client.PostAsJsonAsync("/v1/attendance/events:batch", new
        {
            events = new[] { new {
                id = eventId.ToString(),
                idempotencyKey = "k-" + Guid.NewGuid().ToString("N"),
                kind = "punch_in",
                clientTimestamp = DateTime.UtcNow.AddHours(-72).ToString("O"),
                batchId = batchId.ToString(),
                source = "app_foreground",
                attempt = 1,
            }}
        });
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        using var db = _factory.CreateDbContext();
        // Scope to this test's own event — the fixture DB is shared across tests.
        Assert.Equal(1, await db.AttendanceEvents.CountAsync(e => e.Id == eventId));
    }

    [Fact]
    public async Task POST_events_batch_accepts_punch_out_even_after_session_ended()
    {
        var (_, batchId, _, jwt) = await SeedAndLogin();
        _client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", jwt);

        // End the session first.
        await _client.PostAsJsonAsync("/v1/attendance/sessions/end", new
        {
            batchId = batchId.ToString(),
            istDay  = new DateOnly(2026, 12, 16).ToString("yyyy-MM-dd"),
        });

        // Send a punch_out with clientTimestamp before the session end.
        var resp = await _client.PostAsJsonAsync("/v1/attendance/events:batch", new
        {
            events = new[] { new {
                id = Guid.NewGuid().ToString(),
                idempotencyKey = "k-out-" + Guid.NewGuid().ToString("N"),
                kind = "punch_out",
                clientTimestamp = DateTime.UtcNow.AddMinutes(-30).ToString("O"),
                batchId = batchId.ToString(),
                source = "app_foreground",
                attempt = 1,
            }}
        });
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var body = await resp.Content.ReadFromJsonAsync<System.Text.Json.Nodes.JsonObject>();
        var outcome = body?["results"]?[0]?["outcome"]?.GetValue<string>();
        Assert.Equal("accepted", outcome);
    }

    private sealed record SessionStateResponse(
        bool Started,
        DateTime? ClientStartedAt,
        DateTime? ServerReceivedAt,
        bool IsSuspicious,
        DateTime? ScheduledStartUtc,
        DateTime? ScheduledEndUtc,
        bool Ended,
        DateTime? EndedAt,
        DateTime? ClientEndedAt = null);
}
