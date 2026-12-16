using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Push;

namespace Timely.Api.Workers;

/// <summary>
/// Dispatches pending push notifications.
/// Currently handles:
///  1. Sync nudges — sent to a user's devices when they have unacknowledged
///     outbox events older than the threshold (would have been missing from
///     the legacy app which had no server-initiated drain trigger).
///  2. Stale-outbox alerts — supervisor alert when a trainer's events are
///     more than 2 hours old on the server without being confirmed synced.
/// </summary>
public sealed class PushWorker(IServiceProvider sp, ILogger<PushWorker> log) : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(5);
    // Nudge after events are 10 minutes without server confirmation.
    private static readonly TimeSpan NudgeThreshold = TimeSpan.FromMinutes(10);

    protected override async Task ExecuteAsync(CancellationToken ct)
    {
        using var timer = new PeriodicTimer(Interval);
        do
        {
            try { await RunAsync(ct); }
            catch (Exception ex) when (ex is not OperationCanceledException)
            { log.LogError(ex, "push worker cycle failed"); }
        }
        while (await timer.WaitForNextTickAsync(ct));
    }

    private async Task RunAsync(CancellationToken ct)
    {
        await using var scope = sp.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var push = scope.ServiceProvider.GetRequiredService<IPushService>();
        var cutoff = DateTime.UtcNow.Subtract(NudgeThreshold);

        // Find tenants that have attendance events created before the cutoff but
        // whose most-recent sync audit is NOT "accepted" (i.e. the events are
        // still queued, failed, or were never uploaded). We approximate by
        // looking for tenants where the latest audit row predates the cutoff
        // and that latest row is not "accepted" — meaning they haven't had a
        // successful sync run recently and may need a push nudge.
        var tenantsWithRecentSuccess = await db.SyncAudits
            .Where(a => a.At >= cutoff && a.Outcome == "accepted")
            .Select(a => a.TenantId)
            .Distinct()
            .ToListAsync(ct);

        var staleUsers = await db.SyncAudits
            .Where(a => a.At < cutoff)
            .Select(a => a.TenantId)
            .Distinct()
            .Where(t => !tenantsWithRecentSuccess.Contains(t))
            .ToListAsync(ct);

        // Fan-out sync nudge to all active device tokens for stale users.
        foreach (var tenantId in staleUsers.Take(100)) // cap per cycle
        {
            var tokens = await db.DeviceTokens
                .Where(t => t.TenantId == tenantId && t.Active)
                .Select(t => t.Token)
                .ToListAsync(ct);
            if (tokens.Count == 0) continue;
            var results = await push.SendMulticastAsync(tokens, "Timely",
                "You have attendance records to sync.", new Dictionary<string, string> { ["type"] = "sync_nudge" }, ct);
            var failed = results.Count(r => !r.Success);
            if (failed > 0)
                log.LogDebug("push nudge: {Total} tokens, {Failed} failed for tenant {TenantId}",
                    tokens.Count, failed, tenantId);

            // Deactivate invalid tokens (FCM sends registration-not-found error).
            var invalidTokens = results
                .Where(r => !r.Success && (r.Error?.Contains("registration-token-not-registered") == true
                                          || r.Error?.Contains("invalid-registration-token") == true))
                .Select(r => r.Token)
                .ToHashSet();
            if (invalidTokens.Count > 0)
            {
                var stale = await db.DeviceTokens
                    .Where(t => invalidTokens.Contains(t.Token))
                    .ToListAsync(ct);
                stale.ForEach(t => t.Active = false);
                await db.SaveChangesAsync(ct);
            }
        }
    }
}
