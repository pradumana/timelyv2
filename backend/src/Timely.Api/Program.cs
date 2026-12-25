using System.Text;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.EntityFrameworkCore;
using Microsoft.IdentityModel.Tokens;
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
// Origins come from config ("Cors:Origins" / CORS__ORIGINS env) as a comma-
// separated list. Defaults cover the Vite dev server; production sets the
// deployed dashboard origin(s). Without this the website cannot call the API
// cross-origin at all.
var corsOrigins = (builder.Configuration["Cors:Origins"]
    ?? "http://localhost:5173,http://127.0.0.1:5173")
    .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
builder.Services.AddCors(o => o.AddDefaultPolicy(p => p
    .WithOrigins(corsOrigins)
    .SetIsOriginAllowedToAllowWildcardSubdomains()
    .AllowAnyHeader()
    .AllowAnyMethod()));

// ── Photo storage ────────────────────────────────────────────────────────────
var photoProvider = builder.Configuration["Photos:Provider"] ?? "local";
if (photoProvider.Equals("s3", StringComparison.OrdinalIgnoreCase))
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
app.UseAuthentication();
app.UseAuthorization();

app.MapAuthEndpoints();
app.MapReferenceEndpoints();
app.MapAttendanceEndpoints();
app.MapPhotoEndpoints();
app.MapDeviceTokenEndpoints();
app.MapAdminEndpoints();
app.MapHealthChecks("/health");

// Auto-seed: always runs on startup but Seed.RunAsync is idempotent —
// it checks for existing data before inserting anything, so this is safe
// on every restart. Removes the need to set Seed:Enabled in production.
{
    using var scope = app.Services.CreateScope();
    var db     = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    var hasher = scope.ServiceProvider.GetRequiredService<IPasswordHasher>();
    await Seed.RunAsync(db, hasher, builder.Configuration, default);
}

app.Run();
