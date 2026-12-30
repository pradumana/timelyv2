namespace Timely.Api.Attendance;

/// <summary>
/// Pure attendance-rule calculator. No database, no clock — everything it needs
/// arrives as arguments, so every boundary in the rule is unit-testable.
///
/// RULE (single source of truth for app, admin report, and rollups):
///   • Start = the scheduled class start.
///   • Arrival before start + 15:00 counts as the start time → 100% for arrival.
///   • From 15:00 onwards, late = whole minutes since start (arrival at
///     start+16:00 → late = 16).
///   • Early leave = whole minutes from the student's last out to the
///     scheduled end.
///   • Counted = scheduled − late − early leave, clamped to 0..scheduled.
///   • Percentage = counted / scheduled × 100, clamped to 0..100.
///   • No check-out → counted till the end, MissingCheckout = true (admin flag).
///   • Absent → 0%.
///
/// Window resolution (why the inputs exist):
///   scheduled start/end  — batch timetable snapshotted at session start, so a
///                          later timetable edit never rewrites a past day.
///   session start/end    — fallback when the batch has no timetable.
///   arrival/departure    — fallback when neither timetable nor session exists;
///                          such a day counts as full attendance.
/// </summary>
public static class AttendancePercentage
{
    /// <summary>Grace window after class start. Arrival inside it counts as on time.</summary>
    public static readonly TimeSpan Grace = TimeSpan.FromMinutes(15);

    public sealed record Input(
        DateTime? ScheduledStartUtc,
        DateTime? ScheduledEndUtc,
        DateTime? SessionStartUtc,
        DateTime? SessionEndUtc,
        DateTime? ArrivalUtc,      // earliest punch_in (device clock — the real tap)
        DateTime? DepartureUtc);   // latest punch_out, null when the student never checked out

    public sealed record Result(
        bool Absent,
        int LateMinutes,
        int EarlyLeaveMinutes,
        int CountedMinutes,
        int ScheduledMinutes,
        double Percentage,
        bool MissingCheckout,
        DateTime? EffectiveStartUtc,
        DateTime? EffectiveEndUtc);

    public static Result Compute(Input input)
    {
        var arrival = AsUtc(input.ArrivalUtc);

        // Absent = no In mark at all → 0% regardless of anything else.
        if (arrival is null)
            return new Result(true, 0, 0, 0, 0, 0, false, null, null);

        // Class window: timetable first, session times as fallback.
        var start = AsUtc(input.ScheduledStartUtc) ?? AsUtc(input.SessionStartUtc);
        var end   = AsUtc(input.ScheduledEndUtc)   ?? AsUtc(input.SessionEndUtc);

        // No timetable and no session rows → the arrival itself defines the day.
        if (start is null || end is null || end <= start)
        {
            // Full credit: the day has no scheduled duration to discount from.
            return new Result(false, 0, 0, 0, 0, 100, input.DepartureUtc is null, arrival, end ?? arrival);
        }

        var scheduledMinutes = (int)Math.Floor((end.Value - start.Value).TotalMinutes);
        if (scheduledMinutes <= 0)
            return new Result(false, 0, 0, 0, 0, 100, input.DepartureUtc is null, start, end);

        // ── Late ────────────────────────────────────────────────────────────
        // Arrival inside the grace window counts as the start (late = 0);
        // from start+15:00 exactly, late = whole minutes since start, so an
        // arrival at start+16:00 yields late = 16 and at start+15:00 yields 15.
        var delta = arrival.Value - start.Value;
        var lateMinutes = delta < Grace
            ? 0
            : (int)Math.Floor(delta.TotalMinutes);
        if (lateMinutes < 0) lateMinutes = 0; // arrival before class start = on time

        // ── Early leave ─────────────────────────────────────────────────────
        // No check-out → full till the end and flagged for admin follow-up.
        var departure = AsUtc(input.DepartureUtc);
        bool missingCheckout;
        int earlyLeaveMinutes;
        if (departure is null)
        {
            missingCheckout = true;
            earlyLeaveMinutes = 0;
        }
        else
        {
            missingCheckout = false;
            earlyLeaveMinutes = departure.Value >= end.Value
                ? 0
                : (int)Math.Floor((end.Value - departure.Value).TotalMinutes);
            if (earlyLeaveMinutes < 0) earlyLeaveMinutes = 0;
        }

        // ── Counted + percentage ───────────────────────────────────────────
        var counted = scheduledMinutes - lateMinutes - earlyLeaveMinutes;
        if (counted < 0) counted = 0;
        if (counted > scheduledMinutes) counted = scheduledMinutes;

        var pct = Math.Round(counted * 100.0 / scheduledMinutes, 2, MidpointRounding.AwayFromZero);
        if (pct < 0) pct = 0;
        if (pct > 100) pct = 100;

        return new Result(false, lateMinutes, earlyLeaveMinutes, counted,
            scheduledMinutes, pct, missingCheckout, start, end);
    }

    private static DateTime? AsUtc(DateTime? dt) =>
        dt is null ? null : SessionEndpoints.NormalizeUtc(dt.Value);
}
