using System.Security.Claims;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;

namespace Timely.Api.Photos;

public sealed record PresignRequest(Guid EventId, string ContentType = "image/jpeg");
public sealed record PresignResponse(string UploadUrl, string ObjectKey, DateTime ExpiresAt);
public sealed record ConfirmRequest(Guid EventId, string ObjectKey);

public static class PhotoEndpoints
{
    public static void MapPhotoEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/photos").RequireAuthorization().WithTags("photos");

        // 1. Mobile requests a presigned upload URL.
        group.MapPost("/presign", async (PresignRequest req, ClaimsPrincipal principal,
            IPhotoService photos, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            if (!IsValidContentType(req.ContentType))
                return Results.BadRequest(new { error = "contentType must be image/jpeg or image/png" });
            var result = await photos.CreateUploadUrlAsync(tenantId, req.EventId, req.ContentType, ct);
            return Results.Ok(new PresignResponse(result.UploadUrl, result.ObjectKey, result.ExpiresAt));
        });

        // 2. After the mobile client uploads, it confirms with the object key.
        //    We verify the object exists and patch the attendance event row.
        group.MapPost("/confirm", async (ConfirmRequest req, ClaimsPrincipal principal,
            AppDbContext db, IPhotoService photos, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            if (!await photos.ExistsAsync(req.ObjectKey, ct))
                return Results.UnprocessableEntity(new { error = "photo not found in object storage — upload before confirming" });

            var evt = await db.AttendanceEvents.SingleOrDefaultAsync(
                e => e.TenantId == tenantId && e.Id == req.EventId, ct);
            if (evt is null) return Results.NotFound();
            if (evt.PhotoObjectKey == req.ObjectKey)
                return Results.Ok(new { message = "already confirmed" });

            evt.PhotoObjectKey = req.ObjectKey;
            await db.SaveChangesAsync(ct);
            return Results.Ok(new { objectKey = req.ObjectKey });
        });

        // 3. Signed view URL for displaying a photo in the app or dashboard.
        group.MapGet("/{eventId:guid}", async (Guid eventId, ClaimsPrincipal principal,
            AppDbContext db, IPhotoService photos, CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var key = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId && e.Id == eventId)
                .Select(e => e.PhotoObjectKey)
                .SingleOrDefaultAsync(ct);
            if (key is null) return Results.NotFound();
            var url = await photos.CreateViewUrlAsync(key, ct);
            return Results.Ok(new { viewUrl = url });
        });

        // 4. Local-dev upload receiver (never registered in production).
        app.MapPut("/v1/photos/local-upload/{**key}", async (string key, HttpRequest request,
            IConfiguration config) =>
        {
            var provider = config["Photos:Provider"] ?? "local";
            if (!provider.Equals("local", StringComparison.OrdinalIgnoreCase))
                return Results.NotFound();
            var root = config["Photos:LocalRoot"] ?? "/tmp/timely-photos";
            var decoded = Uri.UnescapeDataString(key);
            var path = Path.Combine(root, decoded.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await using var fs = File.OpenWrite(path);
            await request.Body.CopyToAsync(fs);
            return Results.Ok();
        }).WithTags("photos");

        // 5. Local-dev view handler.
        app.MapGet("/v1/photos/local-view/{**key}", async (string key, IConfiguration config) =>
        {
            var provider = config["Photos:Provider"] ?? "local";
            if (!provider.Equals("local", StringComparison.OrdinalIgnoreCase))
                return Results.NotFound();
            var root = config["Photos:LocalRoot"] ?? "/tmp/timely-photos";
            var decoded = Uri.UnescapeDataString(key);
            var path = Path.Combine(root, decoded.Replace('/', Path.DirectorySeparatorChar));
            if (!File.Exists(path)) return Results.NotFound();
            return Results.File(await File.ReadAllBytesAsync(path), "image/jpeg");
        }).WithTags("photos");
    }

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));

    private static bool IsValidContentType(string ct) =>
        ct is "image/jpeg" or "image/png" or "image/webp";
}
