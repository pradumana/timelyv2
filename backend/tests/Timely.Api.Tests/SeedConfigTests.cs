using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Timely.Api.Data;
using Timely.Api.Infra;
using Xunit;

namespace Timely.Api.Tests;

/// <summary>
/// Verifies that Seed.RunAsync fails fast when required passwords are absent
/// or empty, and succeeds when they are properly supplied.
/// </summary>
public sealed class SeedConfigTests : IDisposable
{
    private readonly SqliteConnection _conn = new("DataSource=:memory:");

    public SeedConfigTests() => _conn.Open();

    // ── Failing cases ────────────────────────────────────────────────────────

    [Fact]
    public async Task Throws_when_TrainerPassword_is_absent()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]       = "true",
            ["Seed:AdminPassword"] = "Admin#StrongEnough1",
            // Seed:TrainerPassword deliberately absent
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => Seed.RunAsync(BuildDb(), new Pbkdf2PasswordHasher(), config, default));

        Assert.Contains("Seed:TrainerPassword", ex.Message);
    }

    [Fact]
    public async Task Throws_when_AdminPassword_is_absent()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#StrongEnough1",
            // Seed:AdminPassword deliberately absent
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => Seed.RunAsync(BuildDb(), new Pbkdf2PasswordHasher(), config, default));

        Assert.Contains("Seed:AdminPassword", ex.Message);
    }

    [Fact]
    public async Task Throws_when_TrainerPassword_is_empty_string()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "",        // empty — same as the appsettings.json sentinel
            ["Seed:AdminPassword"]    = "Admin#StrongEnough1",
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => Seed.RunAsync(BuildDb(), new Pbkdf2PasswordHasher(), config, default));

        Assert.Contains("Seed:TrainerPassword", ex.Message);
    }

    [Fact]
    public async Task Throws_when_AdminPassword_is_empty_string()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#StrongEnough1",
            ["Seed:AdminPassword"]    = "",        // empty sentinel
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => Seed.RunAsync(BuildDb(), new Pbkdf2PasswordHasher(), config, default));

        Assert.Contains("Seed:AdminPassword", ex.Message);
    }

    [Fact]
    public async Task Throws_when_TrainerPassword_is_whitespace()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "   ",
            ["Seed:AdminPassword"]    = "Admin#StrongEnough1",
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(
            () => Seed.RunAsync(BuildDb(), new Pbkdf2PasswordHasher(), config, default));

        Assert.Contains("Seed:TrainerPassword", ex.Message);
    }

    // ── Passing cases ────────────────────────────────────────────────────────

    [Fact]
    public async Task Succeeds_and_creates_TRAINER01_when_passwords_are_supplied()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#StrongEnough1",
            ["Seed:AdminPassword"]    = "Admin#StrongEnough2",
        });
        var db = BuildDb();

        // Must not throw.
        await Seed.RunAsync(db, new Pbkdf2PasswordHasher(), config, default);

        Assert.True(await db.Users.AnyAsync(u => u.EmployeeCode == "TRAINER01"));
        Assert.True(await db.Users.AnyAsync(u => u.EmployeeCode == "ADMIN01"));
    }

    [Fact]
    public async Task Password_hash_stored_is_not_the_plaintext()
    {
        var config = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#StrongEnough1",
            ["Seed:AdminPassword"]    = "Admin#StrongEnough2",
        });
        var db = BuildDb();
        await Seed.RunAsync(db, new Pbkdf2PasswordHasher(), config, default);

        var trainer = await db.Users.SingleAsync(u => u.EmployeeCode == "TRAINER01");
        // Hash must not be the raw password.
        Assert.NotEqual("Trainer#StrongEnough1", trainer.PasswordHash);
        // Hash must start with the v1 PBKDF2 prefix.
        Assert.StartsWith("v1.", trainer.PasswordHash);
    }

    [Fact]
    public async Task Second_run_syncs_new_password_without_duplicating_users()
    {
        var config1 = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#First1",
            ["Seed:AdminPassword"]    = "Admin#First1",
        });
        var db = BuildDb();
        await Seed.RunAsync(db, new Pbkdf2PasswordHasher(), config1, default);

        var hashAfterFirst = (await db.Users.SingleAsync(u => u.EmployeeCode == "TRAINER01")).PasswordHash;

        // Second run with a rotated password.
        var config2 = Config(new Dictionary<string, string?> {
            ["Seed:Enabled"]          = "true",
            ["Seed:TrainerPassword"]  = "Trainer#Second1",
            ["Seed:AdminPassword"]    = "Admin#Second1",
        });
        await Seed.RunAsync(db, new Pbkdf2PasswordHasher(), config2, default);

        var trainer = await db.Users.SingleAsync(u => u.EmployeeCode == "TRAINER01");
        // Still exactly one TRAINER01 row.
        Assert.Equal(1, await db.Users.CountAsync(u => u.EmployeeCode == "TRAINER01"));
        // Password hash updated.
        Assert.NotEqual(hashAfterFirst, trainer.PasswordHash);
    }

    // ── Helpers ──────────────────────────────────────────────────────────────

    private AppDbContext BuildDb()
    {
        var opts = new DbContextOptionsBuilder<AppDbContext>()
            .UseSqlite(_conn)
            .Options;
        var db = new AppDbContext(opts);
        db.Database.EnsureCreated();
        return db;
    }

    private static IConfiguration Config(Dictionary<string, string?> values) =>
        new ConfigurationBuilder().AddInMemoryCollection(values).Build();

    public void Dispose()
    {
        _conn.Close();
        _conn.Dispose();
    }
}
