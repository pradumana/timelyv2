using Microsoft.EntityFrameworkCore;
using System.Collections.Concurrent;
using System.Security.Claims;
using Timely.Api.Data;
using Timely.Api.Infra;

namespace Timely.Api.Auth;

public sealed record LoginRequest(string EmployeeCode, string Password);
public sealed record RefreshRequest(string? RefreshToken);
public sealed record AuthResponse(string AccessToken, DateTime AccessTokenExpiresAt, string RefreshToken,
    bool MustChangePassword = false);
public sealed record ChangePasswordRequest(string? CurrentPassword, string? NewPassword);

public static class AuthEndpoints
{
    // Burned on unknown logins so response timing does not reveal account existence.
    private static readonly string DummyHash = new Pbkdf2PasswordHasher().Hash("no-such-user");

    // Simple in-process rate limiter: (employeeCode → list of FAILED attempt timestamps).
    // Only failed logins are counted — a successful login clears the counter.
    // In-process only — resets on restart. Adequate for single-process deployment.
    // Replace with a distributed cache (Redis, etc.) for multi-instance.
    private static readonly ConcurrentDictionary<string, List<DateTime>> FailedAttempts = new();
    private const int MaxAttempts = 20;
    private static readonly TimeSpan Window = TimeSpan.FromMinutes(15);

    private static bool IsRateLimited(string employeeCode, DateTime now)
    {
        var list = FailedAttempts.GetOrAdd(employeeCode, _ => new List<DateTime>());
        lock (list)
        {
            list.RemoveAll(t => now - t > Window);
            return list.Count >= MaxAttempts;
        }
    }

    private static void RecordFailure(string employeeCode, DateTime now)
    {
        var list = FailedAttempts.GetOrAdd(employeeCode, _ => new List<DateTime>());
        lock (list) { list.Add(now); }
    }

    private static void ClearAttempts(string employeeCode)
    {
        if (FailedAttempts.TryGetValue(employeeCode, out var list))
            lock (list) { list.Clear(); }
    }

    public static void MapAuthEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/auth").WithTags("auth");

        group.MapPost("/login", async (LoginRequest req, AppDbContext db, IPasswordHasher hasher,
            TokenService tokens, IClock clock, CancellationToken ct) =>
        {
            var now = clock.UtcNow;

            // Rate-limit before any DB work so a lockout is cheap.
            if (IsRateLimited(req.EmployeeCode ?? string.Empty, now))
                return Results.StatusCode(429); // Too Many Requests

            var user = await db.Users
                .Where(u => u.EmployeeCode == req.EmployeeCode && !string.IsNullOrEmpty(u.PasswordHash))
                .OrderBy(u => u.TenantId)
                .FirstOrDefaultAsync(ct);
            var password = req.Password ?? string.Empty;
            if (user is null || !hasher.Verify(password, user.PasswordHash))
            {
                _ = hasher.Verify(password, DummyHash);
                RecordFailure(req.EmployeeCode ?? string.Empty, now);
                return Results.Unauthorized();
            }

            // Successful login — clear the rate-limit counter so a legitimate user
            // isn't locked out after their account was targeted.
            ClearAttempts(req.EmployeeCode ?? string.Empty);

            var batchIds = await AssignedBatchIdsAsync(db, user.TenantId, user.Id, user.Role, ct);

            var refresh = tokens.NewRefreshToken();
            db.RefreshTokens.Add(new Domain.RefreshToken
            {
                TenantId = user.TenantId, UserId = user.Id,
                TokenHash = tokens.HashToken(refresh),
                ExpiresAt = tokens.RefreshExpiry, CreatedAt = now,
            });
            await db.SaveChangesAsync(ct);

            var (access, expires) = tokens.CreateAccessToken(
                user.TenantId, user.Id, user.Role, user.EmployeeCode, batchIds, user.MustChangePassword);
            return Results.Ok(new AuthResponse(access, expires, refresh, user.MustChangePassword));
        });

        group.MapPost("/refresh", async (RefreshRequest req, AppDbContext db, TokenService tokens,
            IClock clock, CancellationToken ct) =>
        {
            var refreshToken = req.RefreshToken;
            if (string.IsNullOrWhiteSpace(refreshToken))
                return Results.BadRequest(new { error = "refreshToken required" });

            var hash = tokens.HashToken(refreshToken);
            var stored = await db.RefreshTokens
                .SingleOrDefaultAsync(r => r.TokenHash == hash && !r.Revoked && r.ExpiresAt > clock.UtcNow, ct);
            if (stored is null) return Results.Unauthorized();

            var user = await db.Users.FindAsync([stored.UserId], ct);
            if (user is null) return Results.Unauthorized();

            // Re-read batch assignments at every rotation so a reassignment takes
            // effect within one token lifetime (15 min) without requiring re-login.
            var batchIds = await AssignedBatchIdsAsync(db, user.TenantId, user.Id, user.Role, ct);

            stored.Revoked = true;
            var next = tokens.NewRefreshToken();
            db.RefreshTokens.Add(new Domain.RefreshToken
            {
                TenantId = user.TenantId, UserId = user.Id,
                TokenHash = tokens.HashToken(next),
                ExpiresAt = tokens.RefreshExpiry, CreatedAt = clock.UtcNow,
            });
            await db.SaveChangesAsync(ct);

            var (access, expires) = tokens.CreateAccessToken(
                user.TenantId, user.Id, user.Role, user.EmployeeCode, batchIds, user.MustChangePassword);
            return Results.Ok(new AuthResponse(access, expires, next, user.MustChangePassword));
        });

        // ── Change password ─────────────────────────────────────────────────────
        // Clears the must-change flag, stores only the PBKDF2 hash of the new
        // password, revokes every refresh token (including the caller's), and
        // returns a fresh token pair so the client session continues seamlessly.
        group.MapPost("/change-password", async (ChangePasswordRequest req, ClaimsPrincipal principal,
            AppDbContext db, IPasswordHasher hasher, TokenService tokens,
            IClock clock, CancellationToken ct) =>
        {
            var tenantId = Guid.Parse(principal.FindFirstValue("tenant")
                ?? throw new InvalidOperationException("missing tenant claim"));
            var userId   = Guid.Parse(principal.FindFirstValue(ClaimTypes.NameIdentifier)
                ?? principal.FindFirstValue("sub")
                ?? throw new InvalidOperationException("missing sub claim"));

            var user = await db.Users
                .SingleOrDefaultAsync(u => u.TenantId == tenantId && u.Id == userId, ct);
            if (user is null) return Results.Unauthorized();

            var current = req?.CurrentPassword ?? string.Empty;
            var next    = req?.NewPassword    ?? string.Empty;
            if (!hasher.Verify(current, user.PasswordHash))
                return Results.BadRequest(new { error = "current password is incorrect" });
            if (next.Length < 8)
                return Results.BadRequest(new { error = "new password must be at least 8 characters" });
            if (next == current)
                return Results.BadRequest(new { error = "new password must differ from the current one" });

            user.PasswordHash        = hasher.Hash(next);
            user.MustChangePassword = false;
            user.UpdatedAt           = clock.UtcNow;

            var batchIds = await AssignedBatchIdsAsync(db, user.TenantId, user.Id, user.Role, ct);

            // Every existing refresh token is revoked — old ones protected the
            // temporary password and must not survive the change.
            var stale = await db.RefreshTokens
                .Where(t => t.TenantId == tenantId && t.UserId == userId && !t.Revoked)
                .ToListAsync(ct);
            foreach (var t in stale) t.Revoked = true;

            var refresh = tokens.NewRefreshToken();
            db.RefreshTokens.Add(new Domain.RefreshToken
            {
                TenantId = user.TenantId, UserId = user.Id,
                TokenHash = tokens.HashToken(refresh),
                ExpiresAt = tokens.RefreshExpiry, CreatedAt = clock.UtcNow,
            });
            await db.SaveChangesAsync(ct);

            var (access, expires) = tokens.CreateAccessToken(
                user.TenantId, user.Id, user.Role, user.EmployeeCode, batchIds, false);
            return Results.Ok(new AuthResponse(access, expires, refresh, false));
        }).RequireAuthorization();

        group.MapPost("/logout", async (string? refreshToken, AppDbContext db, TokenService tokens,
            CancellationToken ct) =>
        {
            if (!string.IsNullOrWhiteSpace(refreshToken))
            {
                var hash = tokens.HashToken(refreshToken);
                var stored = await db.RefreshTokens.SingleOrDefaultAsync(r => r.TokenHash == hash, ct);
                if (stored is not null) { stored.Revoked = true; await db.SaveChangesAsync(ct); }
            }
            return Results.NoContent();
        }).RequireAuthorization();
    }

    /// <summary>
    /// Returns the active assigned batch IDs for a trainer.
    /// Admins and members get an empty list (they use role-level access instead).
    /// </summary>
    internal static async Task<List<Guid>> AssignedBatchIdsAsync(
        AppDbContext db, Guid tenantId, Guid userId, string role, CancellationToken ct)
    {
        if (!string.Equals(role, "trainer", StringComparison.OrdinalIgnoreCase))
            return [];

        return await db.TrainerBatches
            .Where(tb => tb.TenantId == tenantId && tb.TrainerId == userId && tb.RemovedAt == null)
            .Select(tb => tb.BatchId)
            .ToListAsync(ct);
    }
}
