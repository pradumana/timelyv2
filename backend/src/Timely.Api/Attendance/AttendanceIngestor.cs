using Microsoft.EntityFrameworkCore;
using Npgsql;
using System.Data;
using System.Text;
using Timely.Api.Data;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Attendance;

public sealed record IngestedEvent(Guid Id, string IdempotencyKey, string Outcome, DateTime ServerTimestamp, string? Reason = null);

/// <summary>
/// Idempotent, high-concurrency ingestion core.
///
/// Fast path (Postgres / production):
///   One INSERT … ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING id, idempotency_key
///   per batch + one bulk INSERT INTO sync_audits.
///   No EF change-tracker, no per-event round trips, no application-level lock contention.
///   100 concurrent trainers each sending 50-event batches → each request is one write
///   statement; Postgres serialises conflicts at the index level.
///
/// Fallback path (SQLite / dev smoke):
///   EF-based upsert identical to the original single-event loop, used only when the
///   database provider does not support raw SQL parameter arrays.
///
/// Outcome per event: accepted | duplicate | rejected.
/// </summary>
public sealed class AttendanceIngestor(AppDbContext db, IClock clock)
{
    private static readonly HashSet<string> AllowedKinds =
        new(["punch_in", "punch_out"], StringComparer.OrdinalIgnoreCase);
    private static readonly HashSet<string> AllowedSources =
        new(["app_foreground", "headless_sync", "background_fetch", "web"], StringComparer.OrdinalIgnoreCase);

    // Warn on clock drift > 5 minutes so ops can identify phones with wrong clocks.
    // Events are NEVER rejected for clock reasons — offline delay must not cause data loss.
    private static readonly TimeSpan ClockDriftWarnThreshold  = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan ClockDriftSuspectThreshold = TimeSpan.FromMinutes(5); // same gate for the flag

    // IST = UTC+5:30. Attendance days are business days in India Standard Time.
    private static DateTime ToIst(DateTime utc) => utc.AddMinutes(330);

    /// <summary>
    /// Forces a client-supplied DateTime into a true UTC instant. JSON binding can
    /// yield Kind=Local with timezone-shifted ticks (converter without RoundtripKind)
    /// or Kind=Unspecified carrying UTC ticks; both are normalised here so the
    /// session-end gate and stored value compare true instants.
    /// </summary>
    private static DateTime AsUtc(DateTime dt) => dt.Kind switch
    {
        DateTimeKind.Utc   => dt,
        DateTimeKind.Local => dt.ToUniversalTime(),
        _                  => DateTime.SpecifyKind(dt, DateTimeKind.Utc),
    };

    public async Task<List<IngestedEvent>> IngestAsync(
        Guid tenantId, Guid userId,
        IReadOnlyList<AttendanceEventIn>? events,
        CancellationToken ct,
        HashSet<Guid>? allowedBatchIds = null,
        DateTime? deviceTimeAtUpload = null)   // from X-Device-Time header; null = header absent
    {
        var batch = events ?? [];
        if (batch.Count == 0) return [];

        var serverTs = clock.UtcNow;
        var istDay = DateOnly.FromDateTime(ToIst(serverTs));
        // IST days covered by this payload: the server's day plus each event's
        // client-timestamp day, so offline chunks spanning midnight still see the
        // session-end rows and earlier punch-ins written under the client's day.
        var clientDayList = batch
            .Select(e => DateOnly.FromDateTime(ToIst(AsUtc(e.ClientTimestamp))))
            .Append(istDay)
            .Distinct()
            .ToList();

        // Pre-load ended sessions for all batch IDs in this payload so we can
        // check per-event without a DB round-trip per event.
        var payloadBatchIds = batch
            .Where(e => e.BatchId.HasValue)
            .Select(e => e.BatchId!.Value)
            .Distinct()
            .ToList();
        // Map batchId → endedAt so the ingestor can reject only punch_in events
        // whose clientTimestamp is AFTER the official session end. The official
        // end is the device end time (ClientEndedAt) recorded when the trainer
        // tapped End Session; EndedAt (server receipt) is the fallback for rows
        // written before that column existed. Marks made BEFORE the official end
        // are always accepted, however late they sync — offline trainers must
        // never lose attendance data.
        Dictionary<Guid, DateTime> sessionEndTimes = [];
        if (payloadBatchIds.Count > 0)
        {
            var ended = await db.SessionEnds
                .Where(s => s.TenantId == tenantId
                    && payloadBatchIds.Contains(s.BatchId)
                    && clientDayList.Contains(s.IstDay))
                .Select(s => new { s.BatchId, s.ClientEndedAt, s.EndedAt })
                .ToListAsync(ct);
            sessionEndTimes = ended.ToDictionary(s => s.BatchId, s => s.ClientEndedAt ?? s.EndedAt);
        }

        // Pre-load existing punch_in events for today so we can detect conflicts
        // (two trainers marking the same student from different offline phones).
        var memberIdsInPayload = batch
            .Where(e => e.MemberId.HasValue && e.Kind?.ToLowerInvariant() == "punch_in")
            .Select(e => e.MemberId!.Value)
            .Distinct().ToList();
        HashSet<Guid> alreadyMarkedToday = [];
        if (memberIdsInPayload.Count > 0)
        {
            var existing = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId
                    && e.Kind == "punch_in"
                    && clientDayList.Contains(e.ServerDay)
                    && memberIdsInPayload.Contains(e.MemberId!.Value)
                    && e.UserId != userId) // different trainer
                .Select(e => e.MemberId!.Value)
                .ToListAsync(ct);
            alreadyMarkedToday = existing.ToHashSet();
        }

        // ── Step 1: validate + de-dup within the payload ──────────────────────
        var outcomes = new string[batch.Count];
        var reasons  = new string?[batch.Count];
        var ackTs = new DateTime[batch.Count];
        var accepted = new List<(int Index, AttendanceEventIn Event, int DriftSecs, bool IsSuspicious, DateOnly Day)>(batch.Count);
        var seenKeys = new HashSet<string>(StringComparer.Ordinal);

        for (var i = 0; i < batch.Count; i++)
        {
            var e = batch[i];
            // Normalise every client timestamp to a true UTC instant up-front so
            // drift logging, the session-end gate, storage, and audit comparisons
            // all operate on real instants regardless of JSON binding quirks.
            e = e with { ClientTimestamp = AsUtc(e.ClientTimestamp) };
            ackTs[i] = serverTs;

            // Normalise kind/source to lowercase so "Punch_In" or "App_Foreground"
            // from non-standard clients are accepted rather than silently rejected.
            var normKind   = e.Kind?.ToLowerInvariant() ?? string.Empty;
            var normSource = e.Source?.ToLowerInvariant() ?? string.Empty;

            // Compute clock drift from X-Device-Time header (deviceTimeAtUpload), not
            // from ClientTimestamp. ClientTimestamp may be hours old if the device was
            // offline — that is not clock error. deviceTimeAtUpload is the device's
            // current time at the moment it sent this HTTP request, so the difference
            // from serverTs is pure clock error with no offline duration mixed in.
            // Events are NEVER rejected for clock reasons; drift is recorded for ops.
            int driftSecs = 0;
            bool isSuspicious = false;
            if (deviceTimeAtUpload.HasValue)
            {
                driftSecs   = (int)Math.Abs((deviceTimeAtUpload.Value - serverTs).TotalSeconds);
                isSuspicious = driftSecs > (int)ClockDriftSuspectThreshold.TotalSeconds;
            }

            // Log a warning so ops can identify phones with wrong clocks.
            if (isSuspicious)
            {
                Console.WriteLine(
                    $"[Ingestor] clock suspicious: event {e.Id} member {e.MemberId} " +
                    $"drift={driftSecs}s device={deviceTimeAtUpload:O} server={serverTs:O}");
            }

            if (e.Id == Guid.Empty
                || string.IsNullOrWhiteSpace(e.IdempotencyKey)
                || !AllowedKinds.Contains(normKind)
                || !AllowedSources.Contains(normSource))
            {
                outcomes[i] = "rejected";
                reasons[i]  = "invalid_payload";
            }
            // Trainer sending an event for a batch they are not assigned to.
            else if (allowedBatchIds is not null
                && e.BatchId.HasValue
                && !allowedBatchIds.Contains(e.BatchId.Value))
            {
                outcomes[i] = "rejected";
                reasons[i]  = "batch_not_assigned"; // recoverable after token refresh
            }
            // Session-end gate: rejects only punch_in events whose clientTimestamp
            // is AFTER the session end (a mark claimed to be made after close).
            // punch_out events are always accepted, and punch_in events made before
            // the session ended are always accepted however late they sync —
            // offline trainers must never lose marks.
            else if (normKind == "punch_in"
                && e.BatchId.HasValue
                && sessionEndTimes.TryGetValue(e.BatchId.Value, out var endedAt)
                && e.ClientTimestamp > endedAt)
            {
                outcomes[i] = "rejected";
                reasons[i]  = "session_ended";
            }
            else if (!seenKeys.Add(e.IdempotencyKey!))
            {
                outcomes[i] = "duplicate";
            }
            else
            {
                outcomes[i] = "pending";
                // Log a conflict warning when another trainer already marked this
                // student today — both records are kept; the audit trail shows the history.
                if (normKind == "punch_in"
                    && e.MemberId.HasValue
                    && alreadyMarkedToday.Contains(e.MemberId.Value))
                {
                    reasons[i] = "conflict_other_trainer_marked";
                    // Note: outcome stays "pending" (accepted) — we keep both marks.
                    // The admin dashboard can query sync_audits for reason=conflict_other_trainer_marked.
                }
                // Store normalised strings so DB values are always lowercase.
                // Carry drift info so the fast-path INSERT can persist it.
                // Tap day for THIS event: the rollup row, the session gate, and
                // conflict detection all key off this value, so a mark tapped
                // before midnight IST and synced after midnight stays on the
                // tap's business day.
                var evDay = DateOnly.FromDateTime(ToIst(e.ClientTimestamp));
                accepted.Add((i, e with { Kind = normKind, Source = normSource },
                              driftSecs, isSuspicious, evDay));
            }
        }

        if (accepted.Count > 0)
        {
            // ── Step 2: try the fast Postgres path ────────────────────────────
            var inserted = await TryNativeUpsertAsync(tenantId, userId, serverTs, accepted, ct);

            if (inserted is not null)
            {
                // inserted = set of idempotency keys that actually got a new row
                foreach (var (idx, e, _, _, _) in accepted)
                    outcomes[idx] = inserted.Contains(e.IdempotencyKey!) ? "accepted" : "duplicate";
            }
            else
            {
                // ── Fallback: SQLite / unknown provider ───────────────────────
                await EfFallbackAsync(tenantId, userId, serverTs, accepted, outcomes, ackTs, ct);
            }
        }

        // ── Step 3: bulk-insert audit rows ────────────────────────────────────
        await WriteAuditsAsync(tenantId, batch, outcomes, reasons, serverTs, ct);

        // ── Build response ────────────────────────────────────────────────────
        var results = new List<IngestedEvent>(batch.Count);
        for (var i = 0; i < batch.Count; i++)
        {
            results.Add(new IngestedEvent(
                batch[i].Id,
                batch[i].IdempotencyKey ?? string.Empty,
                outcomes[i] == "pending" ? "accepted" : outcomes[i],
                ackTs[i] == default ? serverTs : ackTs[i],
                reasons[i]));
        }
        return results;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Postgres fast path: single INSERT … ON CONFLICT DO NOTHING RETURNING
    // Returns the set of idempotency keys that were newly inserted, or null if
    // this provider does not support the raw SQL approach.
    // ──────────────────────────────────────────────────────────────────────────
    private async Task<HashSet<string>?> TryNativeUpsertAsync(
        Guid tenantId, Guid userId, DateTime serverTs,
        List<(int Index, AttendanceEventIn Event, int DriftSecs, bool IsSuspicious, DateOnly Day)> accepted,
        CancellationToken ct)
    {
        // Only run on Npgsql — SQLite does not support $n parameters or the
        // same RETURNING syntax.
        if (!db.Database.IsNpgsql()) return null;

        // Build parameterised VALUES list.
        // Columns: id, tenant_id, user_id, member_id, batch_id, center_id,
        //          kind, client_timestamp, server_timestamp, server_day,
        //          latitude, longitude, gps_accuracy_meters, photo_object_key,
        //          reason, source, idempotency_key, created_at,
        //          clock_drift_seconds, is_clock_suspicious
        const int ColCount = 20;
        var sb = new StringBuilder(512);
        sb.Append(
            "INSERT INTO attendance_events " +
            "(id,tenant_id,user_id,member_id,batch_id,center_id," +
            "kind,client_timestamp,server_timestamp,server_day," +
            "latitude,longitude,gps_accuracy_meters,photo_object_key," +
            "reason,source,idempotency_key,created_at," +
            "clock_drift_seconds,is_clock_suspicious) VALUES ");

        var parms = new List<NpgsqlParameter>(accepted.Count * ColCount);
        for (var r = 0; r < accepted.Count; r++)
        {
            var (_, e, driftSecs, isSuspicious, evDay) = accepted[r];
            var b = r * ColCount;
            if (r > 0) sb.Append(',');
            sb.Append($"(@p{b+1},@p{b+2},@p{b+3},@p{b+4},@p{b+5},@p{b+6}," +
                      $"@p{b+7},@p{b+8},@p{b+9},@p{b+10}," +
                      $"@p{b+11},@p{b+12},@p{b+13},@p{b+14}," +
                      $"@p{b+15},@p{b+16},@p{b+17},@p{b+18}," +
                      $"@p{b+19},@p{b+20})");

            parms.AddRange([
                new NpgsqlParameter($"p{b+1}",  e.Id),
                new NpgsqlParameter($"p{b+2}",  tenantId),
                new NpgsqlParameter($"p{b+3}",  userId),
                new NpgsqlParameter($"p{b+4}",  (object?)e.MemberId ?? DBNull.Value),
                new NpgsqlParameter($"p{b+5}",  (object?)e.BatchId  ?? DBNull.Value),
                new NpgsqlParameter($"p{b+6}",  (object?)e.CenterId ?? DBNull.Value),
                new NpgsqlParameter($"p{b+7}",  e.Kind),
                new NpgsqlParameter($"p{b+8}",  e.ClientTimestamp),
                new NpgsqlParameter($"p{b+9}",  serverTs),
                new NpgsqlParameter($"p{b+10}", evDay),
                new NpgsqlParameter($"p{b+11}", (object?)e.Latitude          ?? DBNull.Value),
                new NpgsqlParameter($"p{b+12}", (object?)e.Longitude         ?? DBNull.Value),
                new NpgsqlParameter($"p{b+13}", (object?)e.GpsAccuracyMeters ?? DBNull.Value),
                new NpgsqlParameter($"p{b+14}", (object?)e.PhotoObjectKey    ?? DBNull.Value),
                new NpgsqlParameter($"p{b+15}", (object?)e.Reason            ?? DBNull.Value),
                new NpgsqlParameter($"p{b+16}", e.Source),
                new NpgsqlParameter($"p{b+17}", e.IdempotencyKey!),
                new NpgsqlParameter($"p{b+18}", serverTs),
                new NpgsqlParameter($"p{b+19}", driftSecs),
                new NpgsqlParameter($"p{b+20}", isSuspicious),
            ]);
        }

        sb.Append(
            " ON CONFLICT (tenant_id, idempotency_key) DO NOTHING" +
            " RETURNING idempotency_key");

        var inserted = new HashSet<string>(StringComparer.Ordinal);
        var conn = db.Database.GetDbConnection();

        // Guard: only open the connection if it isn't already open (EF may hold it open
        // across a transaction). We track whether we opened it so we only close it if we did.
        var weOpenedConn = conn.State != ConnectionState.Open;
        if (weOpenedConn) await conn.OpenAsync(ct);
        try
        {
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = sb.ToString();
            foreach (var p in parms)
                cmd.Parameters.Add(p);

            await using var reader = await cmd.ExecuteReaderAsync(ct);
            while (await reader.ReadAsync(ct))
                inserted.Add(reader.GetString(0));
        }
        finally
        {
            if (weOpenedConn) await conn.CloseAsync();
        }

        await NotifyRollupAsync(tenantId, accepted
            .Where(a => inserted.Contains(a.Event.IdempotencyKey!))
            .Select(a => (a.Event.MemberId ?? userId, a.Day))
            .ToList(), ct);

        return inserted;
    }

    // ──────────────────────────────────────────────────────────────────────────
    // EF fallback (SQLite / dev). One SaveChanges per event; safe but slower.
    // Each event is added and saved individually so a duplicate-key exception on
    // one row cannot silently discard other events that were already tracked in
    // the ChangeTracker. The ChangeTracker is cleared only after a failed Save
    // so the next iteration starts clean.
    // ──────────────────────────────────────────────────────────────────────────
    private async Task EfFallbackAsync(
        Guid tenantId, Guid userId, DateTime serverTs,
        List<(int Index, AttendanceEventIn Event, int DriftSecs, bool IsSuspicious, DateOnly Day)> accepted,
        string[] outcomes, DateTime[] ackTs, CancellationToken ct)
    {
        foreach (var (idx, e, driftSecs, isSuspicious, evDay) in accepted)
        {
            var existingTs = await db.AttendanceEvents
                .Where(x => x.TenantId == tenantId
                    && (x.IdempotencyKey == e.IdempotencyKey || x.Id == e.Id))
                .Select(x => (DateTime?)x.ServerTimestamp)
                .FirstOrDefaultAsync(ct);

            if (existingTs is not null)
            {
                outcomes[idx] = "duplicate";
                ackTs[idx] = existingTs.Value;
                continue;
            }

            // Add and immediately save so the ChangeTracker never accumulates
            // multiple unsaved entities. A race-induced DbUpdateException on this
            // single entity only requires clearing this one addition — not an
            // entire batch of previously-saved events.
            db.AttendanceEvents.Add(new AttendanceEvent
            {
                Id = e.Id, TenantId = tenantId, UserId = userId,
                MemberId = e.MemberId, BatchId = e.BatchId, CenterId = e.CenterId,
                Kind = e.Kind,
                ClientTimestamp = e.ClientTimestamp,
                ServerTimestamp = serverTs,
                ServerDay = evDay,
                Latitude = e.Latitude, Longitude = e.Longitude, GpsAccuracyMeters = e.GpsAccuracyMeters,
                PhotoObjectKey = e.PhotoObjectKey, Reason = e.Reason, Source = e.Source,
                IdempotencyKey = e.IdempotencyKey!,
                CreatedAt = serverTs,
                ClockDriftSeconds = driftSecs,
                IsClockSuspicious = isSuspicious,
            });
            outcomes[idx] = "accepted";

            try
            {
                await db.SaveChangesAsync(ct);
                // Queue rollup for the tap's business day.
                await NotifyRollupAsync(tenantId, [(e.MemberId ?? userId, evDay)], ct);
            }
            catch (DbUpdateException)
            {
                // Remove only the entity we just added, then mark as duplicate.
                // Prior events that were already saved are unaffected.
                db.ChangeTracker.Clear();
                outcomes[idx] = "duplicate";
            }
        }
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Bulk-insert audit rows in one SaveChanges rather than per-event.
    // ──────────────────────────────────────────────────────────────────────────
    private async Task WriteAuditsAsync(
        Guid tenantId, IReadOnlyList<AttendanceEventIn> batch,
        string[] outcomes, string?[] reasons, DateTime serverTs, CancellationToken ct)
    {
        for (var i = 0; i < batch.Count; i++)
        {
            db.SyncAudits.Add(new SyncAudit
            {
                TenantId = tenantId,
                EventId = batch[i].Id,
                IdempotencyKey = batch[i].IdempotencyKey ?? string.Empty,
                Attempt = batch[i].Attempt,
                Outcome = outcomes[i] == "pending" ? "accepted" : outcomes[i],
                HttpStatus = 200,
                Reason = reasons[i],
                At = serverTs,
            });
        }
        await db.SaveChangesAsync(ct);
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Queue (member_id, day) pairs for the rollup worker. Uses the mapped
    // RollupQueue DbSet so it works identically on Postgres and SQLite — raw
    // SQL parameter typing differs per provider and previously left the
    // SQLite dev path with no rollups at all. The unique (tenant, member, day)
    // index makes duplicate queue entries impossible, so retries are free.
    // ──────────────────────────────────────────────────────────────────────────
    private async Task NotifyRollupAsync(
        Guid tenantId,
        List<(Guid SubjectId, DateOnly Day)> pairs,
        CancellationToken ct)
    {
        if (pairs.Count == 0) return;
        foreach (var (subjectId, day) in pairs.Distinct())
        {
            db.RollupQueue.Add(new RollupQueue
            {
                TenantId = tenantId,
                MemberId = subjectId,
                Day = day,
            });
        }

        try
        {
            await db.SaveChangesAsync(ct);
        }
        catch (DbUpdateException)
        {
            // A concurrent request queued the same member-day first. Retry row
            // by row so one unique-index violation cannot discard the others.
            db.ChangeTracker.Clear();
            foreach (var (subjectId, day) in pairs.Distinct())
            {
                db.RollupQueue.Add(new RollupQueue
                {
                    TenantId = tenantId,
                    MemberId = subjectId,
                    Day = day,
                });
                try { await db.SaveChangesAsync(ct); }
                catch (DbUpdateException) { db.ChangeTracker.Clear(); }
            }
        }
    }
}
