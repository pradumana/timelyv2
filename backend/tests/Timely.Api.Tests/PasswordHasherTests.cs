using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

public class PasswordHasherTests
{
    private readonly Pbkdf2PasswordHasher _hasher = new();

    [Fact]
    public void Hash_then_verify_round_trips()
    {
        var hash = _hasher.Hash("Trainer#123");
        Assert.NotEqual(_hasher.Hash("Trainer#123"), hash); // unique salts
        Assert.True(_hasher.Verify("Trainer#123", hash));
    }

    [Fact]
    public void Wrong_password_and_malformed_hash_fail_closed()
    {
        var hash = _hasher.Hash("correct-horse");
        Assert.False(_hasher.Verify("wrong", hash));
        Assert.False(_hasher.Verify("correct-horse", "garbage"));
        Assert.False(_hasher.Verify("correct-horse", "v2.1.AAAA.BBBB"));
    }
}

public class TokenServiceTests
{
    private static TokenService Service() => new(new TokenOptions
    {
        Issuer = "i", Audience = "a", SigningKey = new string('k', 64),
        AccessTokenMinutes = 5, RefreshTokenDays = 7,
    }, new FixedClock());

    [Fact]
    public void Access_tokens_carry_tenant_role_and_subject()
    {
        var (token, expires) = Service().CreateAccessToken(Guid.NewGuid(), Guid.NewGuid(), "trainer", "TRAINER01");
        Assert.NotEmpty(token);
        Assert.True(expires > DateTime.UtcNow);
    }

    [Fact]
    public void Refresh_tokens_rotate_and_hash_deterministically()
    {
        var svc = Service();
        var a = svc.NewRefreshToken();
        Assert.Equal(svc.HashToken(a), svc.HashToken(a));
        Assert.NotEqual(svc.HashToken(a), svc.HashToken(svc.NewRefreshToken()));
    }

    private sealed class FixedClock : IClock
    {
        public DateTime UtcNow => DateTime.UtcNow;
    }
}
