using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using ImageMagick;

namespace Timely.Api.Photos;

/// <summary>
/// Photo storage abstraction.
///
/// Upload flow (production + dev):
///   1. Mobile POSTs raw JPEG/PNG/WebP body to POST /v1/photos/upload/{eventId}
///   2. API converts to AVIF in memory (SixLabors.ImageSharp)
///   3. API stores at:
///        tenants/{tenantId}/batches/{batchCode}/{yyyy-MM-dd}/{eventId}.avif
///      where the date is the event's server-day (IST).
///   4. Returns the object key; caller patches AttendanceEvent.PhotoObjectKey.
///
/// View flow: GET /v1/photos/{eventId} → short-lived signed GET URL.
/// </summary>
public interface IPhotoService
{
    /// <summary>
    /// Convert <paramref name="imageStream"/> to AVIF and store it.
    /// Returns the permanent object key.
    /// </summary>
    Task<string> StoreAsync(
        Guid tenantId,
        Guid eventId,
        string batchCode,
        DateOnly serverDay,
        Stream imageStream,
        CancellationToken ct);

    /// <summary>Returns a short-lived GET URL for viewing a stored photo.</summary>
    Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct);

    /// <summary>Verifies the object exists.</summary>
    Task<bool> ExistsAsync(string objectKey, CancellationToken ct);
}

public sealed record PresignResult(string UploadUrl, string ObjectKey, DateTime ExpiresAt);

// ─── AVIF conversion helper ───────────────────────────────────────────────────

internal static class AvifConverter
{
    // Quality 60 on AVIF ≈ JPEG 85 quality at 30–50 % the file size.
    private const int Quality = 60;

    /// <summary>
    /// Reads any ImageMagick-supported format from <paramref name="source"/>,
    /// encodes as AVIF into <paramref name="destination"/>.
    /// </summary>
    public static async Task ConvertAsync(Stream source, Stream destination, CancellationToken ct)
    {
        // Read fully into memory first — Magick.NET requires a seekable stream.
        using var ms = new MemoryStream();
        await source.CopyToAsync(ms, ct);
        ms.Position = 0;

        using var image = new MagickImage(ms);
        image.Quality = Quality;
        image.Format = MagickFormat.Avif;
        // Strip EXIF/XMP to reduce size and avoid leaking device metadata.
        image.Strip();

        await image.WriteAsync(destination, MagickFormat.Avif, ct);
    }
}

// ─── Object-key path builder ─────────────────────────────────────────────────

internal static class PhotoKey
{
    /// <summary>
    /// Canonical storage path:
    ///   tenants/{tenantId}/batches/{batchCode}/{yyyy-MM-dd}/{eventId}.avif
    ///
    /// Keeping batch code in the path makes it trivial to list/export all
    /// photos for a batch directly from the S3 console or a bulk-download script.
    /// </summary>
    public static string Build(Guid tenantId, string batchCode, DateOnly day, Guid eventId)
    {
        // Sanitise batch code so it is safe as a path segment.
        var safeCode = string.Concat(batchCode
            .ToUpperInvariant()
            .Select(c => char.IsLetterOrDigit(c) || c == '-' || c == '_' ? c : '_'));

        return $"tenants/{tenantId}/batches/{safeCode}/{day:yyyy-MM-dd}/{eventId}.avif";
    }
}

// ─── Supabase REST Storage Implementation ────────────────────────────────────
// Uses Supabase's native Storage REST API instead of the S3-compatible API.
// The S3 compat API requires rotating access keys from the dashboard; the
// REST API accepts the service_role JWT directly — simpler and never expires.
//
// Upload:   POST /storage/v1/object/{bucket}/{key}
// View URL: GET  /storage/v1/object/sign/{bucket}/{key}  (returns signed URL)

public sealed class SupabaseRestPhotoOptions
{
    /// <summary>e.g. https://xkubwdzgklbkhmilovop.supabase.co</summary>
    public string ProjectUrl { get; set; } = "";
    /// <summary>The service_role JWT from Supabase Project Settings → API.</summary>
    public string ServiceRoleKey { get; set; } = "";
    public string Bucket { get; set; } = "timely-photos";
    /// <summary>Signed URL TTL in seconds. Default 86400 (24 h).</summary>
    public int SignedUrlTtlSeconds { get; set; } = 86_400;
}

public sealed class SupabaseRestPhotoService(
    SupabaseRestPhotoOptions options,
    ILogger<SupabaseRestPhotoService> log) : IPhotoService
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(60) };

    public async Task<string> StoreAsync(
        Guid tenantId, Guid eventId, string batchCode, DateOnly serverDay,
        Stream imageStream, CancellationToken ct)
    {
        var key = PhotoKey.Build(tenantId, batchCode, serverDay, eventId);

        // Convert to AVIF in memory, then upload.
        await using var avifStream = new MemoryStream();
        await AvifConverter.ConvertAsync(imageStream, avifStream, ct);
        avifStream.Position = 0;
        var bytes = avifStream.ToArray();

        // PUT to Supabase Storage REST API (upsert=true makes it idempotent).
        var url = $"{options.ProjectUrl}/storage/v1/object/{options.Bucket}/{key}";
        using var req = new HttpRequestMessage(HttpMethod.Post, url);
        req.Headers.Add("Authorization", $"Bearer {options.ServiceRoleKey}");
        req.Headers.Add("x-upsert", "true");
        req.Content = new ByteArrayContent(bytes);
        req.Content.Headers.ContentType =
            new System.Net.Http.Headers.MediaTypeHeaderValue("image/avif");

        using var resp = await Http.SendAsync(req, ct);
        if (!resp.IsSuccessStatusCode)
        {
            var body = await resp.Content.ReadAsStringAsync(ct);
            throw new InvalidOperationException(
                $"Supabase storage upload failed: HTTP {(int)resp.StatusCode} — {body}");
        }

        log.LogInformation("stored photo {Key} ({Bytes} bytes avif)", key, bytes.Length);
        return key;
    }

    public async Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct)
    {
        // POST to the sign endpoint to get a short-lived URL.
        var url = $"{options.ProjectUrl}/storage/v1/object/sign/{options.Bucket}/{objectKey}";
        using var req = new HttpRequestMessage(HttpMethod.Post, url);
        req.Headers.Add("Authorization", $"Bearer {options.ServiceRoleKey}");
        req.Content = new StringContent(
            System.Text.Json.JsonSerializer.Serialize(new { expiresIn = options.SignedUrlTtlSeconds }),
            System.Text.Encoding.UTF8, "application/json");

        using var resp = await Http.SendAsync(req, ct);
        resp.EnsureSuccessStatusCode();
        var json = await resp.Content.ReadFromJsonAsync<SignedUrlResponse>(ct);
        return $"{options.ProjectUrl}/storage/v1{json!.SignedUrl}";
    }

    public async Task<bool> ExistsAsync(string objectKey, CancellationToken ct)
    {
        var url = $"{options.ProjectUrl}/storage/v1/object/info/{options.Bucket}/{objectKey}";
        using var req = new HttpRequestMessage(HttpMethod.Get, url);
        req.Headers.Add("Authorization", $"Bearer {options.ServiceRoleKey}");
        using var resp = await Http.SendAsync(req, ct);
        return resp.IsSuccessStatusCode;
    }

    private sealed record SignedUrlResponse(
        [property: System.Text.Json.Serialization.JsonPropertyName("signedURL")]
        string SignedUrl);
}

// ─── S3 Implementation (kept for self-hosted / non-Supabase deployments) ─────

public sealed class S3PhotoService(S3PhotoOptions options, ILogger<S3PhotoService> log) : IPhotoService
{
    private static readonly TimeSpan ViewTtl = TimeSpan.FromHours(24);

    private AmazonS3Client CreateClient() => new(
        new BasicAWSCredentials(options.AccessKey, options.SecretKey),
        new AmazonS3Config
        {
            ServiceURL = string.IsNullOrEmpty(options.ServiceUrl) ? null : options.ServiceUrl,
            RegionEndpoint = string.IsNullOrEmpty(options.ServiceUrl)
                ? RegionEndpoint.GetBySystemName(options.Region)
                : null,
            ForcePathStyle = options.ForcePathStyle,
        });

    public async Task<string> StoreAsync(
        Guid tenantId, Guid eventId, string batchCode, DateOnly serverDay,
        Stream imageStream, CancellationToken ct)
    {
        var key = PhotoKey.Build(tenantId, batchCode, serverDay, eventId);

        await using var avifStream = new MemoryStream();
        await AvifConverter.ConvertAsync(imageStream, avifStream, ct);
        avifStream.Position = 0;

        using var client = CreateClient();
        var req = new PutObjectRequest
        {
            BucketName = options.Bucket,
            Key = key,
            InputStream = avifStream,
            ContentType = "image/avif",
            Metadata = { ["x-amz-meta-event-id"] = eventId.ToString() },
        };
        await client.PutObjectAsync(req, ct);

        log.LogInformation("stored photo {Key} ({Bytes} bytes avif)", key, avifStream.Length);
        return key;
    }

    public async Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct)
    {
        using var client = CreateClient();
        var req = new GetPreSignedUrlRequest
        {
            BucketName = options.Bucket,
            Key = objectKey,
            Verb = HttpVerb.GET,
            Expires = DateTime.UtcNow.Add(ViewTtl),
        };
        await Task.CompletedTask;
        return client.GetPreSignedURL(req);
    }

    public async Task<bool> ExistsAsync(string objectKey, CancellationToken ct)
    {
        using var client = CreateClient();
        try
        {
            await client.GetObjectMetadataAsync(options.Bucket, objectKey, ct);
            return true;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return false;
        }
    }
}

// ─── Local Filesystem Implementation (dev / test) ────────────────────────────

public sealed class LocalPhotoService(IConfiguration config) : IPhotoService
{
    private string Root => config["Photos:LocalRoot"] ?? "/tmp/timely-photos";
    private string BaseUrl => config["Photos:LocalBaseUrl"] ?? "http://localhost:5050";

    public async Task<string> StoreAsync(
        Guid tenantId, Guid eventId, string batchCode, DateOnly serverDay,
        Stream imageStream, CancellationToken ct)
    {
        var key = PhotoKey.Build(tenantId, batchCode, serverDay, eventId);
        var path = Path.Combine(Root, key.Replace('/', Path.DirectorySeparatorChar));
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);

        await using var avifStream = new MemoryStream();
        await AvifConverter.ConvertAsync(imageStream, avifStream, ct);
        avifStream.Position = 0;

        await using var fs = File.OpenWrite(path);
        await avifStream.CopyToAsync(fs, ct);
        return key;
    }

    public Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct) =>
        Task.FromResult($"{BaseUrl}/v1/photos/local-view/{objectKey}");

    public Task<bool> ExistsAsync(string objectKey, CancellationToken ct)
    {
        var path = Path.Combine(Root, objectKey.Replace('/', Path.DirectorySeparatorChar));
        return Task.FromResult(File.Exists(path));
    }
}

// ─── Options ─────────────────────────────────────────────────────────────────

public sealed class S3PhotoOptions
{
    public string Bucket { get; set; } = "timely-photos";
    public string AccessKey { get; set; } = "";
    public string SecretKey { get; set; } = "";
    public string Region { get; set; } = "ap-south-1";
    public string ServiceUrl { get; set; } = "";
    public bool ForcePathStyle { get; set; } = false;
}
