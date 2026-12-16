using FirebaseAdmin;
using FirebaseAdmin.Messaging;
using Google.Apis.Auth.OAuth2;

namespace Timely.Api.Push;

/// <summary>
/// Push notification abstraction.
/// Production: Firebase Cloud Messaging (FCM) which covers both Android and
/// iOS via APNs integration.
/// Dev/test: no-op implementation so the API never fails due to missing credentials.
/// </summary>
public interface IPushService
{
    /// <summary>Sends a data-only "sync nudge" to a device token.</summary>
    Task<PushResult> SendSyncNudgeAsync(string deviceToken, CancellationToken ct);

    /// <summary>Sends a visible notification (e.g. mandatory-update prompt).</summary>
    Task<PushResult> SendNotificationAsync(string deviceToken, string title, string body,
        Dictionary<string, string>? data, CancellationToken ct);

    /// <summary>Fan-out to multiple tokens; returns per-token results.</summary>
    Task<IReadOnlyList<PushResult>> SendMulticastAsync(IReadOnlyList<string> tokens, string title,
        string body, Dictionary<string, string>? data, CancellationToken ct);
}

public sealed record PushResult(string Token, bool Success, string? Error);

// ─── FCM Implementation ───────────────────────────────────────────────────────

public sealed class FcmPushService(FcmOptions opts, ILogger<FcmPushService> log) : IPushService
{
    private static readonly SemaphoreSlim _init = new(1, 1);
    private static bool _ready;

    private async Task EnsureInitializedAsync()
    {
        if (_ready) return;
        await _init.WaitAsync();
        try
        {
            if (_ready) return;
            if (FirebaseApp.DefaultInstance is null)
            {
                var app = FirebaseApp.Create(new AppOptions
                {
                    Credential = string.IsNullOrWhiteSpace(opts.CredentialJson)
                        ? await GoogleCredential.GetApplicationDefaultAsync()
                        : GoogleCredential.FromJson(opts.CredentialJson),
                });
                log.LogInformation("Firebase app initialized: {Name}", app.Name);
            }
            _ready = true;
        }
        finally { _init.Release(); }
    }

    public async Task<PushResult> SendSyncNudgeAsync(string deviceToken, CancellationToken ct)
    {
        await EnsureInitializedAsync();
        try
        {
            var msg = new Message
            {
                Token = deviceToken,
                Data = new Dictionary<string, string> { ["type"] = "sync_nudge", ["ts"] = DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString() },
                Android = new AndroidConfig { Priority = Priority.High, CollapseKey = "sync_nudge" },
                Apns = new ApnsConfig { Headers = new Dictionary<string, string> { ["apns-push-type"] = "background", ["apns-priority"] = "5", ["apns-collapse-id"] = "sync_nudge" } },
            };
            await FirebaseMessaging.DefaultInstance.SendAsync(msg, ct);
            return new PushResult(deviceToken, true, null);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "sync nudge failed for token {Token}", deviceToken[..Math.Min(16, deviceToken.Length)]);
            return new PushResult(deviceToken, false, ex.Message);
        }
    }

    public async Task<PushResult> SendNotificationAsync(string deviceToken, string title, string body,
        Dictionary<string, string>? data, CancellationToken ct)
    {
        await EnsureInitializedAsync();
        try
        {
            var msg = new Message
            {
                Token = deviceToken,
                Notification = new Notification { Title = title, Body = body },
                Data = data ?? new Dictionary<string, string>(),
                Android = new AndroidConfig { Priority = Priority.High },
            };
            await FirebaseMessaging.DefaultInstance.SendAsync(msg, ct);
            return new PushResult(deviceToken, true, null);
        }
        catch (Exception ex)
        {
            log.LogWarning(ex, "notification failed for token {Token}", deviceToken[..Math.Min(16, deviceToken.Length)]);
            return new PushResult(deviceToken, false, ex.Message);
        }
    }

    public async Task<IReadOnlyList<PushResult>> SendMulticastAsync(IReadOnlyList<string> tokens, string title,
        string body, Dictionary<string, string>? data, CancellationToken ct)
    {
        if (tokens.Count == 0) return [];
        await EnsureInitializedAsync();

        // FCM multicast limit: 500 tokens per call.
        var results = new List<PushResult>(tokens.Count);
        foreach (var chunk in tokens.Chunk(500))
        {
            var msg = new MulticastMessage
            {
                Tokens = [.. chunk],
                Notification = new Notification { Title = title, Body = body },
                Data = data ?? new Dictionary<string, string>(),
                Android = new AndroidConfig { Priority = Priority.High },
            };
            var resp = await FirebaseMessaging.DefaultInstance.SendEachForMulticastAsync(msg, ct);
            for (var i = 0; i < resp.Responses.Count; i++)
            {
                var r = resp.Responses[i];
                results.Add(new PushResult(chunk[i], r.IsSuccess, r.Exception?.Message));
            }
        }
        return results;
    }
}

// ─── No-op (dev/test) ────────────────────────────────────────────────────────

public sealed class NoOpPushService(ILogger<NoOpPushService> log) : IPushService
{
    public Task<PushResult> SendSyncNudgeAsync(string deviceToken, CancellationToken ct)
    {
        log.LogDebug("[noop push] sync nudge → {Token}", deviceToken[..Math.Min(12, deviceToken.Length)]);
        return Task.FromResult(new PushResult(deviceToken, true, null));
    }

    public Task<PushResult> SendNotificationAsync(string deviceToken, string title, string body,
        Dictionary<string, string>? data, CancellationToken ct)
    {
        log.LogDebug("[noop push] notification '{Title}' → {Token}", title, deviceToken[..Math.Min(12, deviceToken.Length)]);
        return Task.FromResult(new PushResult(deviceToken, true, null));
    }

    public Task<IReadOnlyList<PushResult>> SendMulticastAsync(IReadOnlyList<string> tokens, string title,
        string body, Dictionary<string, string>? data, CancellationToken ct)
    {
        log.LogDebug("[noop push] multicast '{Title}' → {Count} tokens", title, tokens.Count);
        return Task.FromResult<IReadOnlyList<PushResult>>([..tokens.Select(t => new PushResult(t, true, null))]);
    }
}

// ─── Options ────────────────────────────────────────────────────────────────

public sealed class FcmOptions
{
    /// <summary>Base64-encoded or raw service account JSON. Leave empty to use ADC.</summary>
    public string CredentialJson { get; set; } = "";
}
