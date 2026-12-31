using System.Text;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;
using Sentry;
using Timely.Api.Admin;
using Timely.Api.Attendance;
using Timely.Api.Auth;
using Timely.Api.Data;
using Timely.Api.Infra;
using Timely.Api.Photos;
using Timely.Api.Push;
using Timely.Api.Sync;
using Timely.Api.Workers;

var builder = WebApplication.CreateBuilder(args);

// ── Sentry ───────────────────────────────────────────────────────────────────
// DSN is read from Sentry__Dsn env var. When absent (dev) Sentry is a no-op.
// Never put the DSN in appsettings.json or any committed file.
var sentryDsn = builder.Configuration["Sentry:Dsn"] ?? string.Empty;
builder.WebHost.UseSentry(o =>
{
    o.Dsn = sentryDsn;
    o.Environment = builder.Environment.EnvironmentName;
    o.TracesSampleRate = builder.Environment.IsProduction() ? 0.1 : 1.0;
    // Keep request bodies small in error reports — bodies may contain credentials.
    o.MaxRequestBodySize = Sentry.Extensibility.RequestSize.None;
    // Keep breadcrumb volume manageable.
    o.MaxBreadcrumbs = 20;
    // Don't capture PII (IP addresses, user emails).
    o.SendDefaultPii = false;

    // Scrub events that contain both "token" and "password" strings.
    // Belt-and-suspenders guard on top of SendDefaultPii=false.
    o.SetBeforeSend((e, _) =>
    {
        var msg = e.Message?.Message ?? string.Empty;
        if (msg.Contains("token", StringComparison.OrdinalIgnoreCase)
            && msg.Contains("password", StringComparison.OrdinalIgnoreCase))
            return null;
        return e;
    });
});

// Allow multipart form uploads up to 20 MB (15 MB image + multipart overhead).
// This covers the photo upload endpoint which uses FormData from React Native.
builder.Services.Configure<Microsoft.AspNetCore.Http.Features.FormOptions>(o =>
{
    o.MultipartBodyLengthLimit = 20 * 1024 * 1024; // 20 MB
});

// Production provider: PostgreSQL (Npgsql). Dev smoke runs may select SQLite via
// Database:Provider=sqlite to exercise the API without a database server.
var provider = builder.Configuration["Database:Provider"] ?? "npgsql";
builder.Services.AddDbContext<AppDbContext>(o =>
{
    if (provider.Equals("sqlite", StringComparison.OrdinalIgnoreCase))
        o.UseSqlite(builder.Configuration.GetConnectionString("Sqlite") ?? "Data Source=timely-smoke.db");
    else
        o.UseNpgsql(builder.Configuration.GetConnectionString("Default"));
});

builder.Services.AddSingleton<IClock, SystemClock>();
builder.Services.AddSingleton<IPasswordHasher, Pbkdf2PasswordHasher>();

var tokenOptions = builder.Configuration.GetSection("Auth").Get<TokenOptions>()
    ?? throw new InvalidOperationException("Auth configuration missing");
if (tokenOptions.SigningKey.Length < 32
    || (tokenOptions.SigningKey.StartsWith("CHANGE_ME", StringComparison.Ordinal)
        && !builder.Environment.IsDevelopment()))
{
    throw new InvalidOperationException("Auth:SigningKey must be a real secret of at least 32 characters");
}
builder.Services.AddSingleton(tokenOptions);
builder.Services.AddSingleton<TokenService>();
builder.Services.AddScoped<AttendanceIngestor>();

// ── CORS for the web dashboard ───────────────────────────────────────────────
var corsOrigins = (builder.Configuration["Cors:Origins"]
    ?? "http://localhost:5173,http://127.0.0.1:5173")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

var allowAll = corsOrigins.Contains("*");
builder.Services.AddCors(o => o.AddDefaultPolicy(p =>
{
    if (allowAll)
    {
        p.AllowAnyOrigin().AllowAnyHeader().AllowAnyMethod();
    }
    else
    {
        p.WithOrigins(corsOrigins)
         .SetIsOriginAllowedToAllowWildcardSubdomains()
         .AllowAnyHeader()
         .AllowAnyMethod();
    }
}));

// ── Photo storage ────────────────────────────────────────────────────────────
var photoProvider = builder.Configuration["Photos:Provider"] ?? "local";

// Auto-detect Supabase: if Provider=s3 but the ServiceUrl contains supabase.co,
// use the REST API automatically — the S3 compat keys rotate and expire, but
// the service_role JWT (from Photos:Supabase:ServiceRoleKey) never does.
var s3ServiceUrl = builder.Configuration["Photos:S3:ServiceUrl"] ?? "";
var isSupabaseS3 = s3ServiceUrl.Contains("supabase.co", StringComparison.OrdinalIgnoreCase);

if (photoProvider.Equals("supabase", StringComparison.OrdinalIgnoreCase) || isSupabaseS3)
{
    // Supabase REST API path — works with both explicit "supabase" provider
    // and auto-detected "s3" pointing at a supabase.co endpoint.
    var projectUrl = builder.Configuration["Photos:Supabase:ProjectUrl"]
        ?? (isSupabaseS3 ? s3ServiceUrl.Split("/storage")[0] : "");
    var serviceKey = builder.Configuration["Photos:Supabase:ServiceRoleKey"] ?? "";
    if (string.IsNullOrEmpty(serviceKey))
        throw new InvalidOperationException(
            "Photos:Supabase:ServiceRoleKey is required for Supabase storage");
    var sbOpts = new SupabaseRestPhotoOptions
    {
        ProjectUrl     = projectUrl,
        ServiceRoleKey = serviceKey,
        Bucket         = builder.Configuration["Photos:Supabase:Bucket"]
                      ?? builder.Configuration["Photos:S3:Bucket"]
                      ?? "timely-photos",
    };
    builder.Services.AddSingleton(sbOpts);
    builder.Services.AddSingleton<IPhotoService, SupabaseRestPhotoService>();
}
else if (photoProvider.Equals("s3", StringComparison.OrdinalIgnoreCase))
{
    var s3Opts = builder.Configuration.GetSection("Photos:S3").Get<S3PhotoOptions>() ?? new();
    builder.Services.AddSingleton(s3Opts);
    builder.Services.AddSingleton<IPhotoService, S3PhotoService>();
}
else
{
    builder.Services.AddSingleton<IPhotoService, LocalPhotoService>();
}

// ── Push notifications ───────────────────────────────────────────────────────
var fcmEnabled = !string.IsNullOrEmpty(builder.Configuration["Push:Fcm:CredentialJson"])
    || builder.Configuration.GetValue<bool>("Push:Fcm:UseApplicationDefault");
if (fcmEnabled)
{
    var fcmOpts = builder.Configuration.GetSection("Push:Fcm").Get<FcmOptions>() ?? new();
    builder.Services.AddSingleton(fcmOpts);
    builder.Services.AddSingleton<IPushService, FcmPushService>();
}
else
{
    builder.Services.AddSingleton<IPushService, NoOpPushService>();
}

builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer(o =>
    {
        // Keep short claim names (role, sub, tenant, batches) as-is so
        // ClaimsPrincipal.FindFirstValue("role") works without URI mapping.
        o.MapInboundClaims = false;
        o.TokenValidationParameters = new TokenValidationParameters
        {
            ValidIssuer = tokenOptions.Issuer,
            ValidAudience = tokenOptions.Audience,
            IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(tokenOptions.SigningKey)),
            ClockSkew = TimeSpan.FromSeconds(30),
            ValidateIssuerSigningKey = true,
        };
    });
builder.Services.AddAuthorization();

builder.Services.AddHostedService<DayRollupWorker>();
builder.Services.AddHostedService<PushWorker>();

builder.Services.AddEndpointsApiExplorer();
builder.Services.AddHealthChecks();
builder.Services.ConfigureHttpJsonOptions(o =>
{
    o.SerializerOptions.Converters.Add(new Timely.Api.Infra.UtcDateTimeConverter());
    o.SerializerOptions.Converters.Add(new Timely.Api.Infra.UtcNullableDateTimeConverter());
});

var app = builder.Build();

app.UseCors();

// ── X-Request-ID ─────────────────────────────────────────────────────────────
// App sends X-Request-ID on every request (see app/src/api/client.ts).
// Echo it on the response and attach it to the active Sentry transaction so
// every error can be correlated to the specific mobile request.
app.Use(async (ctx, next) =>
{
    var reqId = ctx.Request.Headers["X-Request-ID"].FirstOrDefault();
    if (!string.IsNullOrEmpty(reqId))
    {
        ctx.Response.Headers["X-Request-ID"] = reqId;
        SentrySdk.ConfigureScope(s => s.SetTag("request_id", reqId));
    }
    await next(ctx);
});

app.UseSentryTracing();
app.UseAuthentication();
app.UseAuthorization();

app.MapAuthEndpoints();
app.MapReferenceEndpoints();
app.MapAttendanceEndpoints();
app.MapSessionEndpoints();
app.MapPhotoEndpoints();
app.MapDeviceTokenEndpoints();
app.MapAdminEndpoints();
app.MapUploadEndpoints();
app.MapHealthChecks("/health");

// ── Sentry test endpoint (dev / staging only) ────────────────────────────────
// Hit GET /sentry-test to verify the DSN and event pipeline.
// Disabled unless Sentry:EnableTestEndpoint=true (never set in production).
if (builder.Configuration.GetValue<bool>("Sentry:EnableTestEndpoint"))
{
    app.MapGet("/sentry-test", () =>
    {
        SentrySdk.CaptureMessage("Timely API Sentry test — if you see this, the DSN works.",
            SentryLevel.Info);
        throw new InvalidOperationException("Timely API: intentional test error for Sentry — ignore.");
    }).WithTags("sentry");
}

// Auto-seed: runs on startup when Seed:Enabled is not explicitly "false".
// Seed.RunAsync is idempotent — it checks for existing data before inserting
// anything, so this is safe on every restart when enabled. When disabled
// (Render production sets Seed__Enabled=false), seeding is skipped entirely,
// which also means a missing Seed__TrainerPassword can never crash boot.
if (!string.Equals(
        builder.Configuration["Seed:Enabled"],
        "false", StringComparison.OrdinalIgnoreCase))
{
    using var scope = app.Services.CreateScope();
    var db     = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    var hasher = scope.ServiceProvider.GetRequiredService<IPasswordHasher>();
    await Seed.RunAsync(db, hasher, builder.Configuration, default);
}

app.Run();

// Required by WebApplicationFactory<Program> in integration tests.
public partial class Program { }
