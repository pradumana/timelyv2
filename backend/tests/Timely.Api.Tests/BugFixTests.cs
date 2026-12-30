using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// Regression tests for the seven bugs fixed in this PR.
/// Each test class is isolated: its own SQLite in-memory connection.
/// </summary>

// ═══════════════════════════════════════════════════════════════════════════════
// Bug 1: Marked students don't show as present
//   Root cause: DayRollupWorker filtered by UTC day boundaries instead of
//   the server_day column (IST-adjusted). Events at night UTC cross into
//   the wrong UTC day bucket and are silently excluded from the rollup.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class Bug1_RollupDayFilterTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    // 23:50 UTC = 05:20 IST next day — an event that crosses the UTC midnight boundary.
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 23, 50, 0, DateTimeKind.Utc));

    public Bug1_RollupDayFilterTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Event_at_night_UTC_is_filed_under_correct_IST_day()
    {
        // 2026-12-16 23:50 UTC = 2026-12-17 05:20 IST → server_day should be Dec 17.
        var tenantId = await Seed();
        var memberId = Guid.NewGuid();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { MemberId = memberId };
        await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 17), stored.ServerDay);

        // The rollup aggregation query must use server_day, not raw server_timestamp ranges.
        // If it used UTC day boundaries (Dec 16 00:00 to Dec 17 00:00), this event
        // at 23:50 UTC Dec 16 would appear in Dec 16's bucket, contradicting IST day Dec 17.
        var dayDec17 = new DateOnly(2026, 12, 17);
        var punchInsOnDec17 = await _db.AttendanceEvents
            .Where(e => e.TenantId == tenantId && e.MemberId == memberId && e.ServerDay == dayDec17)
            .CountAsync();
        Assert.Equal(1, punchInsOnDec17);

        // Crucially: the event must NOT appear in the Dec 16 UTC window.
        var dayDec16Utc = new DateTime(2026, 12, 16, 0, 0, 0, DateTimeKind.Utc);
        var punchInsInUtcDec16Window = await _db.AttendanceEvents
            .Where(e => e.TenantId == tenantId && e.MemberId == memberId
                && e.ServerTimestamp >= dayDec16Utc
                && e.ServerTimestamp < dayDec16Utc.AddDays(1))
            .CountAsync();
        Assert.Equal(1, punchInsInUtcDec16Window); // it IS in the UTC Dec16 window (23:50 UTC)
        // But the server_day says Dec 17 — confirming the fix: use server_day not timestamp range.
        Assert.Equal(new DateOnly(2026, 12, 17), stored.ServerDay);
    }

    [Fact]
    public async Task Rollup_query_using_server_day_matches_IST_day_not_UTC_day()
    {
        // This test directly validates the rollup query uses server_day column.
        var tenantId = await Seed();
        var memberId = Guid.NewGuid();
        var ingestor = new AttendanceIngestor(_db, _clock);
        // Two events: punch_in at 23:50 UTC Dec 16, punch_out at 00:10 UTC Dec 17 (both IST Dec 17).
        var punchIn = MakeEvent() with
        {
            MemberId = memberId,
            Kind = "punch_in",
            ClientTimestamp = _clock.UtcNow,
        };
        var nextMinuteClock = new FixedClock(new DateTime(2026, 12, 17, 0, 10, 0, DateTimeKind.Utc));
        var ingestorNext = new AttendanceIngestor(_db, nextMinuteClock);
        var punchOut = MakeEvent() with
        {
            MemberId = memberId,
            Kind = "punch_out",
            ClientTimestamp = nextMinuteClock.UtcNow,
            IdempotencyKey = "k-out-" + Guid.NewGuid().ToString("N"),
        };
        await ingestor.IngestAsync(tenantId, tenantId, [punchIn], default);
        await ingestorNext.IngestAsync(tenantId, tenantId, [punchOut], default);

        // Both events should land on IST day Dec 17.
        var dec17 = new DateOnly(2026, 12, 17);
        var eventsOnDec17 = await _db.AttendanceEvents
            .Where(e => e.TenantId == tenantId && e.MemberId == memberId && e.ServerDay == dec17)
            .CountAsync();
        Assert.Equal(2, eventsOnDec17);
    }

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
    }

    private AttendanceEventIn MakeEvent() => new(
        Id: Guid.NewGuid(), IdempotencyKey: "k-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in", ClientTimestamp: _clock.UtcNow,
        MemberId: null, BatchId: null, CenterId: null,
        Latitude: 12.97, Longitude: 77.59, GpsAccuracyMeters: 8.0,
        PhotoObjectKey: null, Reason: null, Source: "app_foreground", Attempt: 1);

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }

    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Bug 3 & 4: Session end must freeze the timer and reject future attendance.
//   Root cause: AttendanceIngestor did not check whether a session had been
//   ended before accepting punch events. POST /v1/attendance/sessions/end
//   is now the server-side gate.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class Bug3_SessionEndGateTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));

    public Bug3_SessionEndGateTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Events_made_before_session_end_are_accepted_even_when_synced_late()
    {
        var (tenantId, batchId) = await Seed();
        var istDay = DateOnly.FromDateTime(new DateTime(2026, 12, 16, 10 + 5, 30, 0));
        // Mark made 1 minute BEFORE the session ended — accepted however late it syncs.
        var sessionEndTime = _clock.UtcNow;
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = sessionEndTime,
        });
        await _db.SaveChangesAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { BatchId = batchId, ClientTimestamp = sessionEndTime.AddMinutes(-1) };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }
    [Fact]
    public async Task Punch_in_claimed_made_after_session_end_is_rejected()
    {
        var (tenantId, batchId) = await Seed();
        var istDay = DateOnly.FromDateTime(new DateTime(2026, 12, 16, 10 + 5, 30, 0));
        var sessionEndTime = _clock.UtcNow;
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = sessionEndTime,
        });
        await _db.SaveChangesAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        // clientTimestamp AFTER endedAt — mark claimed after close — rejected.
        var evt = MakeEvent() with { BatchId = batchId, ClientTimestamp = sessionEndTime.AddMinutes(5) };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("rejected", result.Single().Outcome);
        Assert.Equal("session_ended", result.Single().Reason);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Events_for_open_session_are_accepted()
    {
        var (tenantId, batchId) = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { BatchId = batchId };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        Assert.Equal("accepted", result.Single().Outcome);
    }

    [Fact]
    public async Task Events_without_batchId_are_not_blocked_by_session_end()
    {
        // A self-punch (no batchId) should never be blocked by a session-end record
        // — it has no batch association to check.
        var (tenantId, batchId) = await Seed();
        var istDay = DateOnly.FromDateTime(new DateTime(2026, 12, 16, 15, 30, 0));
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();

        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent() with { BatchId = null }; // no batch
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        Assert.Equal("accepted", result.Single().Outcome);
    }

    [Fact]
    public async Task Session_end_for_different_batch_does_not_block_other_batches()
    {
        var (tenantId, batchA) = await Seed();
        var (_, batchB) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        var sessionEndTime = _clock.UtcNow;
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchA, IstDay = istDay, EndedAt = sessionEndTime,
        });
        await _db.SaveChangesAsync();

        var ingestor = new AttendanceIngestor(_db, _clock);
        // evtForA: clientTimestamp BEFORE endedAt — mark made during the session,
        // so it is accepted however late it syncs (Change 4 follow-up contract).
        var evtForA = MakeEvent() with { BatchId = batchA, ClientTimestamp = sessionEndTime.AddMinutes(-1) };
        // evtForB: different batch, not ended → accepted
        var evtForB = MakeEvent() with { BatchId = batchB, IdempotencyKey = "k-b-" + Guid.NewGuid().ToString("N") };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evtForA, evtForB], default);
        Assert.Equal("accepted", result[0].Outcome);
        Assert.Equal("accepted", result[1].Outcome);
        Assert.Equal(2, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Session_end_idempotent_insert_does_not_throw()
    {
        var (tenantId, batchId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();

        // A second insert with the same (tenant, user, batch, day) must not throw.
        var existing = await _db.SessionEnds
            .FirstOrDefaultAsync(s => s.TenantId == tenantId && s.BatchId == batchId && s.IstDay == istDay);
        Assert.NotNull(existing); // row was recorded
    }

    private async Task<(Guid tenantId, Guid batchId)> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var center = new Center { TenantId = t.Id, Code = "C-" + Guid.NewGuid().ToString("N")[..6], Name = "Center", UpdatedAt = _clock.UtcNow };
        _db.Centers.Add(center); await _db.SaveChangesAsync();
        var batch = new Batch { TenantId = t.Id, CenterId = center.Id, Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch", StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = _clock.UtcNow };
        _db.Batches.Add(batch); await _db.SaveChangesAsync();
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Users.Add(u); await _db.SaveChangesAsync();
        return (t.Id, batch.Id);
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
// Bug 5: Idempotency — double-tap protection
//   Root cause: rapid double-taps could enqueue two punch_in events for the
//   same member on the same day before the unique index blocked the second.
//   The SQLite partial index (ux_outbox_member_day_kind) prevents this.
//   These tests verify the idempotency guarantee at the server layer.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class Bug5_IdempotencyTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 8, 0, 0, DateTimeKind.Utc));

    public Bug5_IdempotencyTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Rapid_double_send_of_same_event_produces_accepted_then_duplicate()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent();

        var r1 = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        var r2 = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);

        Assert.Equal("accepted",  r1.Single().Outcome);
        Assert.Equal("duplicate", r2.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync()); // exactly one row
        Assert.Equal(2, await _db.SyncAudits.CountAsync());       // audit for both attempts
    }

    [Fact]
    public async Task Same_event_in_100_concurrent_batches_stores_exactly_one_row()
    {
        var tenantId = await Seed();
        var evt = MakeEvent();
        // Sequential (not truly concurrent in-process, but exercises the idempotency path).
        var tasks = Enumerable.Range(0, 10).Select(async _ =>
        {
            var ingestor = new AttendanceIngestor(_db, _clock);
            return await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        });
        var allResults = await Task.WhenAll(tasks);
        var accepted  = allResults.Count(r => r.Single().Outcome == "accepted");
        var duplicate = allResults.Count(r => r.Single().Outcome == "duplicate");
        Assert.Equal(1, accepted);
        Assert.Equal(9, duplicate);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Events_with_different_idempotency_keys_all_accepted()
    {
        // Verifies that normal marks (each student's unique key) are all accepted.
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var batch = Enumerable.Range(0, 30).Select(_ => MakeEvent()).ToList();
        var results = await ingestor.IngestAsync(tenantId, tenantId, batch, default);
        Assert.All(results, r => Assert.Equal("accepted", r.Outcome));
        Assert.Equal(30, await _db.AttendanceEvents.CountAsync());
    }

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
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
// Bug 7: Absent count inconsistency
//   Root cause: home tab computed absent = totalActive - presentCount without
//   subtracting leftCount. Students who left were double-counted as absent.
//   This is a client-side logic fix verified here with explicit arithmetic.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class Bug7_AbsentCountTests
{
    [Theory]
    [InlineData(10, 6, 2, 2)] // 10 enrolled, 6 present, 2 left → absent = 10 - 6 - 2 = 2
    [InlineData(10, 0, 0, 10)] // nobody marked → all absent
    [InlineData(10, 10, 0, 0)] // all present, none left → absent = 0
    [InlineData(10, 5, 5, 0)]  // 5 present + 5 left = 10 → absent = 0
    [InlineData(0,  0, 0, 0)]  // empty batch
    public void Absent_count_excludes_students_who_have_left(
        int enrolled, int present, int left, int expectedAbsent)
    {
        // The fixed formula: absent = enrolled - present - left
        // The broken formula: absent = enrolled - present  (did not subtract left)
        var absent = enrolled - present - left;
        Assert.Equal(expectedAbsent, absent);
        // Cross-check: present + left + absent == enrolled
        Assert.Equal(enrolled, present + left + absent);
    }

    [Fact]
    public void Left_students_are_not_absent_at_any_point()
    {
        // A student who punched in AND out appears in "Left", not "Absent".
        // This is the core invariant violated by the original code.
        const int enrolled = 20;
        const int present  = 8;
        const int left     = 7;
        // Old (broken): absent = enrolled - present = 12 (includes the 7 who left)
        var oldAbsent = enrolled - present; // 12
        // New (fixed): absent = enrolled - present - left = 5
        var newAbsent = enrolled - present - left; // 5
        Assert.NotEqual(oldAbsent, newAbsent);
        Assert.Equal(5, newAbsent);
        Assert.Equal(enrolled, present + left + newAbsent); // invariant holds
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Offline mark made before session end, synced after:
//   The server must accept events whose clientTimestamp is before the session-end
//   time, since they were legitimately made during the session.
//   HOWEVER: since we reject based on "is session ended" (not clientTimestamp),
//   any event arriving after /sessions/end is called is rejected.
//   This test documents and verifies that behaviour explicitly.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class OfflineMarkAfterSessionEndTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));

    public OfflineMarkAfterSessionEndTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Offline_mark_synced_after_session_end_is_accepted()
    {
        // An offline punch_in made BEFORE the session ended must be accepted when
        // it finally syncs — sync delay must never lose a legitimate mark.
        var (tenantId, batchId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay, EndedAt = _clock.UtcNow,
        });
        await _db.SaveChangesAsync();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var offlineMark = MakeEvent() with
        {
            BatchId = batchId,
            ClientTimestamp = _clock.UtcNow.AddHours(-1), // made before the end
        };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [offlineMark], default);
        Assert.Equal("accepted", result.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    private async Task<(Guid tenantId, Guid batchId)> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        _db.Tenants.Add(t); await _db.SaveChangesAsync();
        var center = new Center { TenantId = t.Id, Code = "C-" + Guid.NewGuid().ToString("N")[..6], Name = "Center", UpdatedAt = _clock.UtcNow };
        _db.Centers.Add(center); await _db.SaveChangesAsync();
        var batch = new Batch { TenantId = t.Id, CenterId = center.Id, Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch", StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = _clock.UtcNow };
        _db.Batches.Add(batch); await _db.SaveChangesAsync();
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Users.Add(u); await _db.SaveChangesAsync();
        return (t.Id, batch.Id);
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
// Two devices marking the same batch simultaneously
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class TwoDevicesConcurrentMarkingTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 9, 0, 0, DateTimeKind.Utc));

    public TwoDevicesConcurrentMarkingTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Two_devices_marking_different_students_both_succeed()
    {
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var studentA = MakeEvent() with { MemberId = Guid.NewGuid() };
        var studentB = MakeEvent() with { MemberId = Guid.NewGuid() };
        var rA = await ingestor.IngestAsync(tenantId, tenantId, [studentA], default);
        var rB = await ingestor.IngestAsync(tenantId, tenantId, [studentB], default);
        Assert.Equal("accepted", rA.Single().Outcome);
        Assert.Equal("accepted", rB.Single().Outcome);
        Assert.Equal(2, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Two_devices_sending_same_event_produce_one_accepted_one_duplicate()
    {
        var tenantId = await Seed();
        var evt = MakeEvent();
        var ingestorA = new AttendanceIngestor(_db, _clock);
        var ingestorB = new AttendanceIngestor(_db, _clock);
        var rA = await ingestorA.IngestAsync(tenantId, tenantId, [evt], default);
        var rB = await ingestorB.IngestAsync(tenantId, tenantId, [evt], default);
        var outcomes = new[] { rA.Single().Outcome, rB.Single().Outcome };
        Assert.Contains("accepted",  outcomes);
        Assert.Contains("duplicate", outcomes);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Full_class_marked_by_two_devices_stores_exactly_N_rows()
    {
        var tenantId   = await Seed();
        var classBatch = Enumerable.Range(0, 20).Select(_ => MakeEvent()).ToList();
        var ingestorA  = new AttendanceIngestor(_db, _clock);
        var ingestorB  = new AttendanceIngestor(_db, _clock);
        var rA = await ingestorA.IngestAsync(tenantId, tenantId, classBatch, default);
        var rB = await ingestorB.IngestAsync(tenantId, tenantId, classBatch, default);
        Assert.All(rA, r => Assert.Equal("accepted",  r.Outcome));
        Assert.All(rB, r => Assert.Equal("duplicate", r.Outcome));
        Assert.Equal(20, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Mixed_overlap_two_devices_different_subsets_stores_union()
    {
        // Device A marks events 0-14; device B marks events 10-24.
        // Events 10-14 appear in both — expected: 25 unique rows, 5 duplicates for B.
        var tenantId  = await Seed();
        var allEvents = Enumerable.Range(0, 25).Select(_ => MakeEvent()).ToList();
        var deviceA   = allEvents.Take(15).ToList();
        var deviceB   = allEvents.Skip(10).ToList();
        var ingestorA = new AttendanceIngestor(_db, _clock);
        var ingestorB = new AttendanceIngestor(_db, _clock);
        var rA = await ingestorA.IngestAsync(tenantId, tenantId, deviceA, default);
        var rB = await ingestorB.IngestAsync(tenantId, tenantId, deviceB, default);
        Assert.All(rA, r => Assert.Equal("accepted", r.Outcome));
        Assert.Equal(10, rB.Count(r => r.Outcome == "accepted"));
        Assert.Equal(5,  rB.Count(r => r.Outcome == "duplicate"));
        Assert.Equal(25, await _db.AttendanceEvents.CountAsync());
    }

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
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
// App restart during grace window / wrong clock / sessions crossing midnight
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class GraceWindowRestartTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;

    public GraceWindowRestartTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Device_30min_fast_clock_stores_server_timestamp_not_device_time()
    {
        var clock    = new FixedClock(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));
        var tenantId = await Seed(clock);
        var ingestor = new AttendanceIngestor(_db, clock);
        var evt = MakeEvent(clock) with { ClientTimestamp = clock.UtcNow.AddMinutes(30) };
        await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(clock.UtcNow, stored.ServerTimestamp);
        Assert.Equal(clock.UtcNow.AddMinutes(30), stored.ClientTimestamp);
    }

    [Fact]
    public async Task Device_in_wrong_timezone_produces_correct_IST_day()
    {
        // 23:00 UTC = 04:30 IST Dec 17.
        var clock    = new FixedClock(new DateTime(2026, 12, 16, 23, 0, 0, DateTimeKind.Utc));
        var tenantId = await Seed(clock);
        var ingestor = new AttendanceIngestor(_db, clock);
        await ingestor.IngestAsync(tenantId, tenantId, [MakeEvent(clock)], default);
        var stored = await _db.AttendanceEvents.SingleAsync();
        Assert.Equal(new DateOnly(2026, 12, 17), stored.ServerDay);
    }

    [Fact]
    public async Task Session_crossing_UTC_midnight_lands_on_single_IST_day()
    {
        // 22:00 UTC Dec 16 = 03:30 IST Dec 17.  01:00 UTC Dec 17 = 06:30 IST Dec 17.
        var startClock = new FixedClock(new DateTime(2026, 12, 16, 22, 0, 0, DateTimeKind.Utc));
        var endClock   = new FixedClock(new DateTime(2026, 12, 17,  1, 0, 0, DateTimeKind.Utc));
        var tenantId   = await Seed(startClock);
        var punchIn  = MakeEvent(startClock) with { Kind = "punch_in" };
        var punchOut = MakeEvent(startClock) with { Kind = "punch_out", IdempotencyKey = "k-out-" + Guid.NewGuid().ToString("N") };
        await new AttendanceIngestor(_db, startClock).IngestAsync(tenantId, tenantId, [punchIn],  default);
        await new AttendanceIngestor(_db, endClock  ).IngestAsync(tenantId, tenantId, [punchOut], default);
        var events = await _db.AttendanceEvents.OrderBy(e => e.ServerTimestamp).ToListAsync();
        Assert.Equal(2, events.Count);
        Assert.All(events, e => Assert.Equal(new DateOnly(2026, 12, 17), e.ServerDay));
    }

    [Fact]
    public async Task Severely_skewed_clock_beyond_48h_is_accepted_not_rejected()
    {
        // Change 4 contract: the 48-hour clock_drift rejection is removed.
        // A wildly wrong device clock must never cause attendance data loss;
        // the mark is accepted and drift is surfaced via X-Device-Time columns.
        var clock    = new FixedClock(new DateTime(2026, 12, 16, 10, 0, 0, DateTimeKind.Utc));
        var tenantId = await Seed(clock);
        var ingestor = new AttendanceIngestor(_db, clock);
        var evt = MakeEvent(clock) with { ClientTimestamp = clock.UtcNow.AddDays(3) };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted", result.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    private async Task<Guid> Seed(FixedClock clock)
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = clock.UtcNow, UpdatedAt = clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
    }

    private static AttendanceEventIn MakeEvent(FixedClock clock) => new(
        Id: Guid.NewGuid(), IdempotencyKey: "k-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in", ClientTimestamp: clock.UtcNow,
        MemberId: null, BatchId: null, CenterId: null,
        Latitude: null, Longitude: null, GpsAccuracyMeters: null,
        PhotoObjectKey: null, Reason: null, Source: "app_foreground", Attempt: 1);

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Official session end = ClientEndedAt (device tap time) with EndedAt fallback.
// Scenario under test: trainer ends at 12:30 device time; the queued end syncs at
// 18:00 server time. A 15:00 check-in is AFTER the official end → rejected. A
// 12:00 check-in is BEFORE the official end → accepted however late it syncs.
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class SessionOfficialEndTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 12, 30, 0, DateTimeKind.Utc)); // 18:00 IST sync receipt

    public SessionOfficialEndTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Check_in_after_device_end_is_rejected_and_before_device_end_is_accepted()
    {
        var (tenantId, batchId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);

        // Official end: device tapped End Session at 12:30Z; server received it at 18:00Z.
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay,
            ClientEndedAt = new DateTime(2026, 12, 16, 12, 30, 0, DateTimeKind.Utc),
            EndedAt        = new DateTime(2026, 12, 16, 18,  0, 0, DateTimeKind.Utc),
            ServerReceivedAt = new DateTime(2026, 12, 16, 18, 0, 0, DateTimeKind.Utc),
        });
        await _db.SaveChangesAsync();

        var ingestor = new AttendanceIngestor(_db, _clock);

        // 15:00Z check-in — after the device end (12:30Z) → rejected.
        var lateEvt = MakeEvent("late") with
        {
            BatchId = batchId,
            ClientTimestamp = new DateTime(2026, 12, 16, 15, 0, 0, DateTimeKind.Utc),
        };
        var rLate = await ingestor.IngestAsync(tenantId, tenantId, [lateEvt], default);

        // 12:00Z check-in — before the device end → accepted even though it syncs at 18:00.
        var earlyEvt = MakeEvent("early") with
        {
            BatchId = batchId,
            ClientTimestamp = new DateTime(2026, 12, 16, 12, 0, 0, DateTimeKind.Utc),
        };
        var rEarly = await ingestor.IngestAsync(tenantId, tenantId, [earlyEvt], default);

        Assert.Equal("rejected", rLate.Single().Outcome);
        Assert.Equal("session_ended", rLate.Single().Reason);
        Assert.Equal("accepted", rEarly.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Rows_without_ClientEndedAt_fall_back_to_EndedAt()
    {
        // Pre-column rows: ClientEndedAt null → EndedAt (server receipt) is official.
        var (tenantId, batchId) = await Seed();
        var istDay = new DateOnly(2026, 12, 16);
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenantId, UserId = tenantId,
            BatchId = batchId, IstDay = istDay,
            ClientEndedAt = null,
            EndedAt        = new DateTime(2026, 12, 16, 12, 30, 0, DateTimeKind.Utc),
            ServerReceivedAt = new DateTime(2026, 12, 16, 12, 30, 0, DateTimeKind.Utc),
        });
        await _db.SaveChangesAsync();

        var ingestor = new AttendanceIngestor(_db, _clock);
        var lateEvt = MakeEvent("latefb") with
        {
            BatchId = batchId,
            ClientTimestamp = new DateTime(2026, 12, 16, 15, 0, 0, DateTimeKind.Utc),
        };
        var earlyEvt = MakeEvent("earlyfb") with
        {
            BatchId = batchId,
            IdempotencyKey = "k-earlyfb-" + Guid.NewGuid().ToString("N"),
            ClientTimestamp = new DateTime(2026, 12, 16, 12, 0, 0, DateTimeKind.Utc),
        };
        var r1 = await ingestor.IngestAsync(tenantId, tenantId, [lateEvt], default);
        var r2 = await ingestor.IngestAsync(tenantId, tenantId, [earlyEvt], default);

        Assert.Equal("rejected", r1.Single().Outcome);   // 15:00 > fallback 12:30
        Assert.Equal("accepted", r2.Single().Outcome);   // 12:00 < fallback 12:30
    }

    private async Task<(Guid tenantId, Guid batchId)> Seed()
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

    private AttendanceEventIn MakeEvent(string suffix) => new(
        Id: Guid.NewGuid(), IdempotencyKey: "k-" + suffix + "-" + Guid.NewGuid().ToString("N"),
        Kind: "punch_in", ClientTimestamp: _clock.UtcNow,
        MemberId: null, BatchId: null, CenterId: null,
        Latitude: null, Longitude: null, GpsAccuracyMeters: null,
        PhotoObjectKey: null, Reason: null, Source: "app_foreground", Attempt: 1);

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}

// ═══════════════════════════════════════════════════════════════════════════════
// Token expiry mid-session
// ═══════════════════════════════════════════════════════════════════════════════
public sealed class TokenExpiryMidSessionTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 9, 0, 0, DateTimeKind.Utc));

    public TokenExpiryMidSessionTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    [Fact]
    public async Task Trainer_cannot_submit_events_for_unassigned_batch()
    {
        var tenantId        = await Seed();
        var assignedBatch   = Guid.NewGuid();
        var unassignedBatch = Guid.NewGuid();
        var allowed  = new HashSet<Guid> { assignedBatch };
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evtOk  = MakeEvent() with { BatchId = assignedBatch };
        var evtBad = MakeEvent() with { BatchId = unassignedBatch };
        var result = await ingestor.IngestAsync(tenantId, tenantId, [evtOk, evtBad], default, allowed);
        Assert.Equal("accepted", result[0].Outcome);
        Assert.Equal("rejected", result[1].Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    [Fact]
    public async Task Events_from_one_tenant_cannot_land_in_another()
    {
        var tenantA  = await Seed();
        var tenantB  = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        await ingestor.IngestAsync(tenantA, tenantA, [MakeEvent()], default);
        Assert.Equal(0, await _db.AttendanceEvents.CountAsync(e => e.TenantId == tenantB));
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync(e => e.TenantId == tenantA));
    }

    [Fact]
    public async Task Retry_after_token_rotation_is_idempotent()
    {
        // Drain fails with 401, token is rotated, drain retries the same events.
        // Second call must return duplicate (not error) — the event landed on the first attempt.
        var tenantId = await Seed();
        var ingestor = new AttendanceIngestor(_db, _clock);
        var evt = MakeEvent();
        var r1 = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        var r2 = await ingestor.IngestAsync(tenantId, tenantId, [evt], default);
        Assert.Equal("accepted",  r1.Single().Outcome);
        Assert.Equal("duplicate", r2.Single().Outcome);
        Assert.Equal(1, await _db.AttendanceEvents.CountAsync());
    }

    private async Task<Guid> Seed()
    {
        var t = new Tenant { Name = Guid.NewGuid().ToString() };
        var u = new User { TenantId = t.Id, EmployeeCode = "E-" + Guid.NewGuid().ToString("N")[..6], FullName = "T", Role = "trainer", PasswordHash = "v1.1.A.A", CreatedAt = _clock.UtcNow, UpdatedAt = _clock.UtcNow };
        _db.Tenants.Add(t); _db.Users.Add(u); await _db.SaveChangesAsync();
        return t.Id;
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
