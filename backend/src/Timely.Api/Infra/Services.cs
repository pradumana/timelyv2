using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using System.Text;
using Microsoft.IdentityModel.Tokens;

namespace Timely.Api.Infra;

/// <summary>Testable clock abstraction; production uses UTC now.</summary>
public interface IClock
{
    DateTime UtcNow { get; }
}

public sealed class SystemClock : IClock
{
    public DateTime UtcNow => DateTime.UtcNow;
}

public interface IPasswordHasher
{
    string Hash(string password);
    bool Verify(string password, string stored);
}

/// <summary>PBKDF2-SHA256, 210k iterations, per-password salt. No external dependency.</summary>
public sealed class Pbkdf2PasswordHasher : IPasswordHasher
{
    private const int Iterations = 210_000, SaltSize = 16, KeySize = 32;

    public string Hash(string password)
    {
        var salt = RandomNumberGenerator.GetBytes(SaltSize);
        var key = Rfc2898DeriveBytes.Pbkdf2(password, salt, Iterations, HashAlgorithmName.SHA256, KeySize);
        return $"v1.{Iterations}.{Convert.ToBase64String(salt)}.{Convert.ToBase64String(key)}";
    }

    public bool Verify(string password, string stored)
    {
        var parts = stored.Split('.');
        if (parts.Length != 4 || parts[0] != "v1" || !int.TryParse(parts[1], out var iter)) return false;
        var salt = Convert.FromBase64String(parts[2]);
        var expected = Convert.FromBase64String(parts[3]);
        var actual = Rfc2898DeriveBytes.Pbkdf2(password, salt, iter, HashAlgorithmName.SHA256, expected.Length);
        return CryptographicOperations.FixedTimeEquals(actual, expected);
    }
}

public sealed class TokenOptions
{
    public string Issuer { get; set; } = "timely-api";
    public string Audience { get; set; } = "timely-clients";
    public string SigningKey { get; set; } = "";
    public int AccessTokenMinutes { get; set; } = 15;
    public int RefreshTokenDays { get; set; } = 14;
}

public sealed class TokenService(TokenOptions options, IClock clock)
{
    private static readonly TimeSpan ClockSkew = TimeSpan.FromSeconds(30);

    public (string Token, DateTime ExpiresAt) CreateAccessToken(
        Guid tenantId, Guid userId, string role, string employeeCode,
        IReadOnlyList<Guid>? assignedBatchIds = null,
        bool mustChangePassword = false)
    {
        var now = clock.UtcNow;
        var expires = now.AddMinutes(options.AccessTokenMinutes);
        var claims = new List<Claim>
        {
            new(JwtRegisteredClaimNames.Sub, userId.ToString()),
            new("tenant", tenantId.ToString()),
            new("role", role),
            new("emp", employeeCode),
        };
        if (mustChangePassword)
            claims.Add(new Claim("pwdchg", "1"));
        // Encode each assigned batch id as a separate claim so standard JWT
        // libraries return them as a list when multiple are present.
        if (assignedBatchIds is { Count: > 0 })
        {
            foreach (var batchId in assignedBatchIds)
                claims.Add(new Claim("batches", batchId.ToString()));
        }
        var creds = new SigningCredentials(
            new SymmetricSecurityKey(Encoding.UTF8.GetBytes(options.SigningKey)),
            SecurityAlgorithms.HmacSha256);
        var jwt = new JwtSecurityToken(options.Issuer, options.Audience, claims,
            notBefore: now, expires: expires, signingCredentials: creds);
        return (new JwtSecurityTokenHandler().WriteToken(jwt), expires);
    }

    public TokenValidationParameters ValidationParameters => new()
    {
        ValidIssuer = options.Issuer,
        ValidAudience = options.Audience,
        IssuerSigningKey = new SymmetricSecurityKey(Encoding.UTF8.GetBytes(options.SigningKey)),
        ClockSkew = ClockSkew,
        ValidateIssuerSigningKey = true,
    };

    public string NewRefreshToken() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    public string HashToken(string token)
        => Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    public DateTime RefreshExpiry => clock.UtcNow.AddDays(options.RefreshTokenDays);
}
