using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;
using Timely.Api.Domain;

namespace Timely.Api.Push;

public sealed record RegisterTokenRequest(string DeviceToken, string Platform);

public static class DeviceTokenEndpoints
{
    public static void MapDeviceTokenEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/push").RequireAuthorization().WithTags("push");

        group.MapPost("/register", async (RegisterTokenRequest req, ClaimsPrincipal principal,
            AppDbContext db, CancellationToken ct) =>
        {
            if (string.IsNullOrWhiteSpace(req.DeviceToken))
                return Results.BadRequest(new { error = "deviceToken required" });
            if (req.Platform is not "android" and not "ios")
                return Results.BadRequest(new { error = "platform must be android or ios" });

            var userId = GetUserId(principal);
            var tenantId = GetTenantId(principal);
            var existing = await db.DeviceTokens.SingleOrDefaultAsync(
                t => t.TenantId == tenantId && t.UserId == userId && t.Token == req.DeviceToken, ct);
            if (existing is null)
            {
                db.DeviceTokens.Add(new DeviceToken
                {
                    TenantId = tenantId, UserId = userId,
                    Token = req.DeviceToken, Platform = req.Platform,
                    RegisteredAt = DateTime.UtcNow, Active = true,
                });
            }
            else
            {
                existing.Active = true;
                existing.RegisteredAt = DateTime.UtcNow;
            }
            await db.SaveChangesAsync(ct);
            return Results.Ok(new { registered = true });
        });

        group.MapDelete("/register", async (string deviceToken, ClaimsPrincipal principal,
            AppDbContext db, CancellationToken ct) =>
        {
            var userId = GetUserId(principal);
            var tenantId = GetTenantId(principal);
            var existing = await db.DeviceTokens.SingleOrDefaultAsync(
                t => t.TenantId == tenantId && t.UserId == userId && t.Token == deviceToken, ct);
            if (existing is not null) { existing.Active = false; await db.SaveChangesAsync(ct); }
            return Results.NoContent();
        });
    }

    private static Guid GetUserId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue(ClaimTypes.NameIdentifier) ?? p.FindFirstValue("sub")
            ?? throw new InvalidOperationException("missing sub claim"));

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant")
            ?? throw new InvalidOperationException("missing tenant claim"));
}
