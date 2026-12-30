using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Attendance;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;
using Timely.Api.Workers;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// The attendance rule, exercised end-to-end through the same compute the
/// rollup worker and admin corrections use (DayRollupWorker.ComputeMemberDayAsync),
/// plus pure-calculator boundary tests. Every case from the rule spec is here:
///
///   14:59 arrival · 15:00 arrival · 16:00 arrival · early arrival
///   arrival after class end · early leave · no check-out · absent
///   offline sync (device timestamp, late arrival at the server)
///   two phones marking the same student · timetable changed after the session
///   no timetable at all
/// </summary>
public sealed class AttendanceRuleTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");
    private readonly AppDbContext _db;
    private readonly FixedClock _clock = new(new DateTime(2026, 12, 16, 12, 0, 0, DateTimeKind.Utc));

    // Class window: 09:30–12:30 IST on 2026-12-16 = 04:00–07:00 UTC (180 minutes).
    private static readonly DateOnly Day = new(2026, 12, 16);
    private static readonly DateTime Start = new(2026, 12, 16, 4, 0, 0, DateTimeKind.Utc);
    private static readonly DateTime End   = new(2026, 12, 16, 7, 0, 0, DateTimeKind.Utc);

    public AttendanceRuleTests()
    {
        _conn.Open();
        _db = new AppDbContext(new DbContextOptionsBuilder<AppDbContext>().UseSqlite(_conn).Options);
        _db.Database.EnsureCreated();
    }

    // ── Pure calculator boundaries ─────────────────────────────────────────────

    [Fact]
    public void Arrival_at_14m59s_is_inside_grace_and_counts_as_start()
    {
        var r = Calc(Start.AddMinutes(14).AddSeconds(59), End);
        Assert.Equal(0, r.LateMinutes);
        Assert.Equal(100, r.Percentage);
    }

    [Fact]
    public void Arrival_at_exactly_15m_is_late_by_15_whole_minutes()
    {
        var r = Calc(Start.AddMinutes(15), End);
        Assert.Equal(15, r.LateMinutes);
        Assert.Equal(Math.Round((180 - 15) * 100.0 / 180, 2), r.Percentage); // 165/180
    }

    [Fact]
    public void Arrival_at_16m_is_late_by_exactly_16_minutes()
    {
        var r = Calc(Start.AddMinutes(16), End);
        Assert.Equal(16, r.LateMinutes);
        Assert.Equal(Math.Round((180 - 16) * 100.0 / 180, 2), r.Percentage);
    }

    [Fact]
    public void Early_arrival_before_start_is_on_time_full_credit()
    {
        var r = Calc(Start.AddMinutes(-20), End);
        Assert.Equal(0, r.LateMinutes);
        Assert.Equal(100, r.Percentage);
    }

    [Fact]
    public void Arrival_after_class_end_is_zero_percent()
    {
        var r = Calc(End.AddMinutes(5), End);
        Assert.Equal(0, r.CountedMinutes);
        Assert.True(r.Percentage <= 1); // counted clamped to ~0
    }

    [Fact]
    public void Early_leave_discounts_whole_minutes_before_end()
    {
        var r = Calc(Start, End.AddMinutes(-30)); // departs 30 min before end
        Assert.Equal(30, r.EarlyLeaveMinutes);
        Assert.Equal(Math.Round(150 * 100.0 / 180, 2), r.Percentage);
    }

    [Fact]
    public void No_checkout_counts_full_till_end_and_sets_admin_flag()
    {
        var r = Calc(Start, null);
        Assert.Equal(0, r.EarlyLeaveMinutes);
        Assert.Equal(100, r.Percentage);
        Assert.True(r.MissingCheckout);
    }

    [Fact]
    public void Absent_is_zero_percent_even_when_a_window_exists()
    {
        var r = AttendancePercentage.Compute(new AttendancePercentage.Input(
            Start, End, null, null, null, null));
        Assert.True(r.Absent);
        Assert.Equal(0, r.Percentage);
    }

    [Fact]
    public void No_timetable_and_no_session_gives_full_credit()
    {
        var r = AttendancePercentage.Compute(new AttendancePercentage.Input(
            null, null, null, null, Start.AddMinutes(3), null));
        Assert.False(r.Absent);
        Assert.Equal(100, r.Percentage);
        Assert.True(r.MissingCheckout);
    }

    private static AttendancePercentage.Result Calc(DateTime arrival, DateTime? departure) =>
        AttendancePercentage.Compute(new AttendancePercentage.Input(Start, End, null, null, arrival, departure));

    // ── Rollup-level (events → attendance_days) ───────────────────────────────

    [Fact]
    public async Task Offline_sync_uses_device_tap_time_not_server_receipt()
    {
        var (tenant, batch, member) = await SeedAsync(scheduledStart: new TimeOnly(9, 30), scheduledEnd: new TimeOnly(12, 30));
        // Tap at 09:34 IST (04:04 UTC) but the phone syncs hours later — server
        // receipt is 12:00 UTC. The rule must use the tap time → on time.
        AddEvent(tenant, batch, member, "punch_in",
            client: Start.AddMinutes(4), server: _clock.UtcNow);
        AddEvent(tenant, batch, member, "punch_out",
            client: End, server: _clock.UtcNow);

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.Equal(Start.AddMinutes(4), day.FirstIn); // real tap time kept
        Assert.Equal(0, day.LateMinutes);
        Assert.Equal(100, day.Percentage);
        Assert.Equal("present", day.Status);
    }

    [Fact]
    public async Task Two_phones_collapse_to_earliest_in_and_latest_out()
    {
        var (tenant, batch, member) = await SeedAsync(new TimeOnly(9, 30), new TimeOnly(12, 30));
        // Phone A marks at 09:34 IST; Phone B (offline, stale mark) claims 09:20 IST.
        AddEvent(tenant, batch, member, "punch_in", Start.AddMinutes(4), _clock.UtcNow);
        AddEvent(tenant, batch, member, "punch_in", Start.AddMinutes(20), _clock.UtcNow);
        // Two outs — latest wins.
        AddEvent(tenant, batch, member, "punch_out", End.AddMinutes(-10), _clock.UtcNow);
        AddEvent(tenant, batch, member, "punch_out", End, _clock.UtcNow);

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.Equal(Start.AddMinutes(4), day.FirstIn);
        Assert.Equal(End, day.LastOut);
        Assert.Equal(100, day.Percentage);
    }

    [Fact]
    public async Task Timetable_snapshot_wins_over_later_timetable_edit()
    {
        var (tenant, batch, member) = await SeedAsync(new TimeOnly(9, 30), new TimeOnly(12, 30));
        // Session started under the 09:30–12:30 timetable — snapshot captured.
        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenant, UserId = tenant, BatchId = batch, IstDay = Day,
            ClientStartedAt = Start, ServerReceivedAt = Start,
            ScheduledStartUtc = Start, ScheduledEndUtc = End,
        });
        await _db.SaveChangesAsync();

        // Admin then moves the timetable to 08:00–11:00 IST.
        var b = await _db.Batches.SingleAsync(x => x.Id == batch);
        b.ScheduledStartTime = new TimeOnly(8, 0);
        b.ScheduledEndTime = new TimeOnly(11, 0);
        await _db.SaveChangesAsync();

        // Student arrives 16 minutes after the OLD scheduled start → late by 16
        // under the snapshot, on time under the edited timetable.
        AddEvent(tenant, batch, member, "punch_in", Start.AddMinutes(16), _clock.UtcNow);

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.Equal(16, day.LateMinutes);
        Assert.Equal(Math.Round((180 - 16) * 100.0 / 180, 2), day.Percentage);
    }

    [Fact]
    public async Task No_timetable_falls_back_to_session_times()
    {
        var (tenant, batch, member) = await SeedAsync(scheduledStart: null, scheduledEnd: null);
        var sessStart = Start.AddMinutes(30);   // trainer actually started 10:00 IST
        var sessEnd   = End;                    // ended 12:30 IST → 150-minute window
        _db.SessionStarts.Add(new SessionStart
        {
            TenantId = tenant, UserId = tenant, BatchId = batch, IstDay = Day,
            ClientStartedAt = sessStart, ServerReceivedAt = sessStart,
        });
        _db.SessionEnds.Add(new SessionEnd
        {
            TenantId = tenant, UserId = tenant, BatchId = batch, IstDay = Day,
            EndedAt = sessEnd, ClientEndedAt = sessEnd, ServerReceivedAt = sessEnd,
        });
        await _db.SaveChangesAsync();

        // Arrival 30 minutes after the session start → 30 late over a 150-minute window.
        AddEvent(tenant, batch, member, "punch_in", sessStart.AddMinutes(30), _clock.UtcNow);
        AddEvent(tenant, batch, member, "punch_out", sessEnd, _clock.UtcNow);

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.Equal(30, day.LateMinutes);
        Assert.Equal(Math.Round((150 - 30) * 100.0 / 150, 2), day.Percentage);
    }

    [Fact]
    public async Task Missing_checkout_marks_partial_and_flags_for_admin()
    {
        var (tenant, batch, member) = await SeedAsync(new TimeOnly(9, 30), new TimeOnly(12, 30));
        AddEvent(tenant, batch, member, "punch_in", Start.AddMinutes(2), _clock.UtcNow);
        // No punch_out at all.

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.True(day.MissingCheckout);
        Assert.Equal(100, day.Percentage); // full till end
        Assert.Equal("partial", day.Status);
        Assert.Null(day.LastOut);
    }

    [Fact]
    public async Task Absent_member_day_is_zero_percent()
    {
        var (tenant, batch, member) = await SeedAsync(new TimeOnly(9, 30), new TimeOnly(12, 30));
        // No events for this member today.

        var day = await DayRollupWorker.ComputeMemberDayAsync(_db, _clock, tenant, member, Day, _clock.UtcNow);

        Assert.Equal("absent", day.Status);
        Assert.Equal(0, day.Percentage);
        Assert.Equal(0, day.CountedMinutes);
    }

    // ── Seeding helpers ───────────────────────────────────────────────────────

    private void AddEvent(Guid tenant, Guid batch, Guid member, string kind, DateTime client, DateTime server)
    {
        _db.AttendanceEvents.Add(new AttendanceEvent
        {
            Id = Guid.NewGuid(), TenantId = tenant, UserId = tenant,
            MemberId = member, BatchId = batch,
            Kind = kind,
            ClientTimestamp = client, ServerTimestamp = server,
            ServerDay = DateOnly.FromDateTime(server),
            Source = "app_foreground",
            IdempotencyKey = "k-" + Guid.NewGuid().ToString("N"),
            CreatedAt = server,
        });
        _db.SaveChanges();
    }

    private async Task<(Guid tenant, Guid batch, Guid member)> SeedAsync(TimeOnly? scheduledStart, TimeOnly? scheduledEnd)
    {
        var tenant = new Tenant { Name = "t-" + Guid.NewGuid().ToString("N") };
        _db.Tenants.Add(tenant);
        await _db.SaveChangesAsync();

        var center = new Center
        {
            TenantId = tenant.Id, Code = "C-" + Guid.NewGuid().ToString("N")[..6],
            Name = "Ctr", UpdatedAt = _clock.UtcNow,
        };
        _db.Centers.Add(center);
        await _db.SaveChangesAsync();

        var batch = new Batch
        {
            TenantId = tenant.Id, CenterId = center.Id,
            Code = "B-" + Guid.NewGuid().ToString("N")[..6], Name = "Batch",
            StartsOn = new DateOnly(2026, 1, 1), UpdatedAt = _clock.UtcNow,
            ScheduledStartTime = scheduledStart, ScheduledEndTime = scheduledEnd,
        };
        _db.Batches.Add(batch);
        await _db.SaveChangesAsync();

        var member = new Member
        {
            TenantId = tenant.Id, Code = "M-" + Guid.NewGuid().ToString("N")[..6],
            FirstName = "S", BatchId = batch.Id, Status = "active",
            UpdatedAt = _clock.UtcNow,
        };
        _db.Members.Add(member);
        await _db.SaveChangesAsync();

        return (tenant.Id, batch.Id, member.Id);
    }

    public void Dispose() { _db.Dispose(); _conn.Dispose(); }
    private sealed class FixedClock(DateTime now) : IClock { public DateTime UtcNow => now; }
}
