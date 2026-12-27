using System.Security.Claims;
using ImageMagick;
using Microsoft.EntityFrameworkCore;
using Timely.Api.Data;

namespace Timely.Api.Photos;

public static class PhotoEndpoints
{
    // Max body size for a photo upload: 15 MB (before AVIF conversion, raw JPEG/PNG).
    private const long MaxUploadBytes = 15 * 1024 * 1024;

    // Accepted MIME types for the raw upload.
    // HEIC/HEIF added for iOS devices with "High Efficiency" camera format enabled.
    // The app normalises to JPEG before upload (expo-image-manipulator), so HEIC
    // should be rare in production — but we accept it here as a defence-in-depth
    // fallback in case the client-side normalisation fails.
    private static readonly HashSet<string> AllowedContentTypes =
        new(["image/jpeg", "image/jpg", "image/png", "image/webp", "image/heic", "image/heif"],
            StringComparer.OrdinalIgnoreCase);

    public static void MapPhotoEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/v1/photos").RequireAuthorization().WithTags("photos");

        // ── POST /v1/photos/upload/{eventId} ─────────────────────────────────
        // Accepts both:
        //   • multipart/form-data  with a "photo" field  (new React Native path)
        //   • raw image body                             (legacy / direct HTTP clients)
        //
        // Converts to AVIF, stores at:
        //   tenants/{tid}/batches/{batchCode}/{date}/{eventId}.avif
        // Patches attendance_events.photo_object_key.
        // Idempotent: re-uploading for the same event overwrites and re-patches.
        group.MapPost("/upload/{eventId:guid}", async (
            Guid eventId,
            HttpRequest request,
            ClaimsPrincipal principal,
            AppDbContext db,
            IPhotoService photos,
            CancellationToken ct) =>
        {
            // ── Determine effective content type and read the image stream ────
            Stream imageStream;
            string effectiveContentType;

            var rawContentType = request.ContentType ?? string.Empty;
            var baseContentType = rawContentType.Split(';')[0].Trim();

            if (baseContentType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase))
            {
                // React Native FormData path: read the "photo" field from the form.
                IFormFile? file = null;
                try
                {
                    var form = await request.ReadFormAsync(ct);
                    file = form.Files.GetFile("photo");
                }
                catch
                {
                    return Results.BadRequest(new { error = "Could not read multipart form data" });
                }

                if (file is null)
                    return Results.BadRequest(new { error = "multipart field 'photo' is required" });

                if (file.Length > MaxUploadBytes)
                    return Results.StatusCode(413);

                effectiveContentType = file.ContentType?.Split(';')[0].Trim() ?? "image/jpeg";
                if (!AllowedContentTypes.Contains(effectiveContentType))
                    return Results.BadRequest(new { error = "Content-Type must be image/jpeg, image/png, image/webp, image/heic, or image/heif" });

                imageStream = file.OpenReadStream();
            }
            else
            {
                // Raw body path: legacy / direct HTTP clients.
                if (!AllowedContentTypes.Contains(baseContentType))
                    return Results.BadRequest(new { error = "Content-Type must be image/jpeg, image/png, image/webp, image/heic, or image/heif" });

                if (request.ContentLength > MaxUploadBytes)
                    return Results.StatusCode(413);

                imageStream = new LimitedStream(request.Body, MaxUploadBytes);
            }

            var (tenantId, _) = PrincipalIds(principal);

            // ── Load the event row to get batchCode + serverDay ──────────────
            var row = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId && e.Id == eventId)
                .Select(e => new { e.BatchId, e.ServerDay })
                .SingleOrDefaultAsync(ct);

            if (row is null)
                return Results.NotFound(new { error = "attendance event not found" });

            string batchCode;
            if (row.BatchId.HasValue)
            {
                batchCode = await db.Batches
                    .Where(b => b.TenantId == tenantId && b.Id == row.BatchId.Value)
                    .Select(b => b.Code)
                    .SingleOrDefaultAsync(ct) ?? "trainer-uploads";
            }
            else
            {
                // No batch context — group under trainer-uploads instead of UNKNOWN
                // so photos remain attributable via the event id.
                batchCode = "trainer-uploads";
            }

            // ── Convert to AVIF and store ────────────────────────────────────
            string objectKey;
            try
            {
                objectKey = await photos.StoreAsync(
                    tenantId, eventId, batchCode, row.ServerDay, imageStream, ct);
            }
            catch (InvalidOperationException ex) when (ex.Message.Contains("exceeds maximum"))
            {
                // LimitedStream overflow on the raw-body path.
                return Results.StatusCode(413);
            }
            catch (MagickException)
            {
                return Results.BadRequest(new { error = "uploaded file is not a recognised image format" });
            }
            finally
            {
                await imageStream.DisposeAsync();
            }

            // ── Patch attendance_events row ──────────────────────────────────
            await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId && e.Id == eventId)
                .ExecuteUpdateAsync(s => s.SetProperty(e => e.PhotoObjectKey, objectKey), ct);

            return Results.Ok(new { objectKey });
        });

        // ── GET /v1/photos/{eventId} ──────────────────────────────────────────
        // Returns a short-lived signed URL to view the stored AVIF.
        group.MapGet("/{eventId:guid}", async (
            Guid eventId,
            ClaimsPrincipal principal,
            AppDbContext db,
            IPhotoService photos,
            CancellationToken ct) =>
        {
            var tenantId = GetTenantId(principal);
            var key = await db.AttendanceEvents
                .Where(e => e.TenantId == tenantId && e.Id == eventId)
                .Select(e => e.PhotoObjectKey)
                .SingleOrDefaultAsync(ct);

            if (key is null)
                return Results.NotFound(new { error = "no photo attached to this event" });

            var url = await photos.CreateViewUrlAsync(key, ct);
            return Results.Ok(new { viewUrl = url });
        });

        // ── Local-dev view handler ────────────────────────────────────────────
        app.MapGet("/v1/photos/local-view/{**key}", async (
            string key,
            IConfiguration config) =>
        {
            var provider = config["Photos:Provider"] ?? "local";
            if (!provider.Equals("local", StringComparison.OrdinalIgnoreCase))
                return Results.NotFound();

            var root = config["Photos:LocalRoot"] ?? "/tmp/timely-photos";
            var decoded = Uri.UnescapeDataString(key);
            var path = Path.Combine(root, decoded.Replace('/', Path.DirectorySeparatorChar));

            if (!File.Exists(path)) return Results.NotFound();
            return Results.File(await File.ReadAllBytesAsync(path), "image/avif");
        }).WithTags("photos");
    }

    // ── helpers ───────────────────────────────────────────────────────────────

    private static Guid GetTenantId(ClaimsPrincipal p) =>
        Guid.Parse(p.FindFirstValue("tenant") ?? throw new InvalidOperationException("missing tenant claim"));

    private static (Guid tenantId, Guid userId) PrincipalIds(ClaimsPrincipal p)
    {
        var tenant = GetTenantId(p);
        var user = Guid.Parse(
            p.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? p.FindFirstValue("sub")
            ?? throw new InvalidOperationException("missing sub claim"));
        return (tenant, user);
    }
}

// ─── LimitedStream ────────────────────────────────────────────────────────────
// Wraps a stream and throws if the caller reads past the limit.
// Used on the raw-body upload path only. The multipart path uses IFormFile
// which enforces its own size limit via Kestrel's form options.

internal sealed class LimitedStream(Stream inner, long limit) : Stream
{
    private long _read;

    public override bool CanRead  => true;
    public override bool CanSeek  => false;
    public override bool CanWrite => false;
    public override long Length   => throw new NotSupportedException();
    public override long Position
    {
        get => throw new NotSupportedException();
        set => throw new NotSupportedException();
    }

    private int Clamp(int requested)
    {
        var allowed = (int)Math.Min(requested, limit - _read);
        if (allowed <= 0) throw new InvalidOperationException("Upload exceeds maximum allowed size.");
        return allowed;
    }

    public override int Read(byte[] buffer, int offset, int count)
    {
        var n = inner.Read(buffer, offset, Clamp(count));
        _read += n;
        return n;
    }

    public override async Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken ct)
    {
        var n = await inner.ReadAsync(buffer, offset, Clamp(count), ct);
        _read += n;
        return n;
    }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken ct = default)
    {
        var allowed = (int)Math.Min(buffer.Length, limit - _read);
        if (allowed <= 0) throw new InvalidOperationException("Upload exceeds maximum allowed size.");
        var n = await inner.ReadAsync(buffer[..allowed], ct);
        _read += n;
        return n;
    }

    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}
