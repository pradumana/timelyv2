using Amazon;
using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;

namespace Timely.Api.Photos;

/// <summary>
/// Photo storage abstraction. Production uses S3-compatible object storage
/// (AWS, MinIO, Cloudflare R2). The dev/test path uses the local filesystem
/// so the API can smoke-test without cloud credentials.
/// </summary>
public interface IPhotoService
{
    /// <summary>
    /// Returns a presigned PUT URL the mobile client can upload to directly.
    /// The returned <c>objectKey</c> must be stored on the AttendanceEvent row.
    /// </summary>
    Task<PresignResult> CreateUploadUrlAsync(Guid tenantId, Guid eventId, string contentType, CancellationToken ct);

    /// <summary>Returns a short-lived GET URL for viewing a photo.</summary>
    Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct);

    /// <summary>Verifies the object exists (called after client confirms upload).</summary>
    Task<bool> ExistsAsync(string objectKey, CancellationToken ct);
}

public sealed record PresignResult(string UploadUrl, string ObjectKey, DateTime ExpiresAt);

// ─── S3 Implementation ───────────────────────────────────────────────────────

public sealed class S3PhotoService(S3PhotoOptions options, ILogger<S3PhotoService> log) : IPhotoService
{
    private static readonly TimeSpan UploadTtl = TimeSpan.FromMinutes(10);
    private static readonly TimeSpan ViewTtl = TimeSpan.FromMinutes(60);

    private AmazonS3Client CreateClient() => new(
        new BasicAWSCredentials(options.AccessKey, options.SecretKey),
        new AmazonS3Config
        {
            ServiceURL = options.ServiceUrl,
            RegionEndpoint = string.IsNullOrEmpty(options.ServiceUrl)
                ? RegionEndpoint.GetBySystemName(options.Region)
                : null,
            ForcePathStyle = options.ForcePathStyle,
        });

    public async Task<PresignResult> CreateUploadUrlAsync(Guid tenantId, Guid eventId, string contentType, CancellationToken ct)
    {
        var key = $"tenants/{tenantId}/events/{eventId}/photo.jpg";
        using var client = CreateClient();
        var req = new GetPreSignedUrlRequest
        {
            BucketName = options.Bucket,
            Key = key,
            Verb = HttpVerb.PUT,
            Expires = DateTime.UtcNow.Add(UploadTtl),
            ContentType = contentType,
        };
        var url = client.GetPreSignedURL(req);
        log.LogDebug("presigned upload url issued for {Key}", key);
        await Task.CompletedTask;
        return new PresignResult(url, key, DateTime.UtcNow.Add(UploadTtl));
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
    private readonly string _root = config["Photos:LocalRoot"] ?? "/tmp/timely-photos";

    public Task<PresignResult> CreateUploadUrlAsync(Guid tenantId, Guid eventId, string contentType, CancellationToken ct)
    {
        var key = $"tenants/{tenantId}/events/{eventId}/photo.jpg";
        // Use the key directly in the URL — the {**key} catchall route captures slashes natively.
        var url = $"{config["Photos:LocalBaseUrl"] ?? "http://localhost:5050"}/v1/photos/local-upload/{key}";
        return Task.FromResult(new PresignResult(url, key, DateTime.UtcNow.AddMinutes(10)));
    }

    public Task<string> CreateViewUrlAsync(string objectKey, CancellationToken ct)
    {
        var url = $"{config["Photos:LocalBaseUrl"] ?? "http://localhost:5050"}/v1/photos/local-view/{objectKey}";
        return Task.FromResult(url);
    }

    public Task<bool> ExistsAsync(string objectKey, CancellationToken ct)
    {
        var path = Path.Combine(_root, objectKey.Replace('/', Path.DirectorySeparatorChar));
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
    public string ServiceUrl { get; set; } = ""; // empty = real AWS; set to MinIO/R2 endpoint
    public bool ForcePathStyle { get; set; } = false;
}
