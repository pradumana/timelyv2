using Microsoft.EntityFrameworkCore;
using Timely.Api.Domain;
using Timely.Api.Infra;

namespace Timely.Api.Data;

public static class Seed
{
    public static async Task RunAsync(AppDbContext db, IPasswordHasher hasher, IConfiguration config, CancellationToken ct)
    {
        await db.Database.EnsureCreatedAsync(ct);

        var tenant = await db.Tenants.FirstOrDefaultAsync(ct);
        if (tenant is null)
        {
            tenant = new Tenant { Name = "Anudip Foundation" };
            db.Tenants.Add(tenant);
            await db.SaveChangesAsync(ct);
        }

        // ── Accounts ────────────────────────────────────────────────────────────
        // TRAINER01 powers the mobile app smoke flow; ADMIN01 powers the web
        // dashboard. Both are ensured on every startup: created when missing,
        // password re-synced when config changes. Reference-data seeding below
        // runs only once (guarded by TRAINER01's first creation) so restarts
        // never duplicate batches/members/assignments.
        var adminPassword = config["Seed:AdminPassword"];
        if (string.IsNullOrWhiteSpace(adminPassword))
            throw new InvalidOperationException(
                "Seed:AdminPassword is required when Seed:Enabled=true. " +
                "Set the environment variable Seed__AdminPassword on the server " +
                "and do not add a default value here.");

        var admin = await EnsureUserAsync(db, hasher, tenant.Id,
            employeeCode: config["Seed:AdminEmployeeCode"] ?? "ADMIN01",
            fullName: "Timely Admin",
            role: "admin",
            password: adminPassword, ct);

        var trainerPassword = config["Seed:TrainerPassword"];
        if (string.IsNullOrWhiteSpace(trainerPassword))
            throw new InvalidOperationException(
                "Seed:TrainerPassword is required when Seed:Enabled=true. " +
                "Set the environment variable Seed__TrainerPassword on the server " +
                "and do not add a default value here.");
        var trainer = await db.Users
            .FirstOrDefaultAsync(u => u.TenantId == tenant.Id && u.EmployeeCode == "TRAINER01", ct);

        var seedReferenceData = trainer is null
            && !await db.Batches.AnyAsync(b => b.TenantId == tenant.Id, ct);
        if (trainer is not null)
        {
            // Always sync the password so a config change takes effect on restart.
            trainer.PasswordHash = hasher.Hash(trainerPassword);
            trainer.UpdatedAt = DateTime.UtcNow;
        }
        else
        {
            trainer = new User
            {
                TenantId = tenant.Id,
                EmployeeCode = "TRAINER01",
                FullName = "Pradyuman Sharma",
                Role = "trainer",
                PasswordHash = hasher.Hash(trainerPassword),
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Users.Add(trainer);
        }
        await db.SaveChangesAsync(ct);
        _ = admin;

        if (!seedReferenceData)
            return; // reference data already exists — restarts must not duplicate it

        // ── Centers, batches, students, assignments ─────────────────────────────
        var center = new Center
        {
            TenantId = tenant.Id, Code = "CTR-01", Name = "Anudip Bangalore",
            Latitude = 12.9716, Longitude = 77.5946, GeofenceRadiusMeters = 250,
            UpdatedAt = DateTime.UtcNow,
        };
        db.Centers.Add(center);
        await db.SaveChangesAsync(ct);

        // ── 3 batches ──────────────────────────────────────────────────────────
        var batchDefs = new[]
        {
            (Code: "BT-2026A", Name: "Web Development 2026 A", StartOffset: -60),
            (Code: "BT-2026B", Name: "Data Analytics 2026 B",  StartOffset: -30),
            (Code: "BT-2026C", Name: "Digital Marketing 2026 C", StartOffset: -10),
        };

        var today = DateOnly.FromDateTime(DateTime.UtcNow);

        // Student first/last names for realistic dummy data
        string[] firstNames = ["Aarav", "Priya", "Rohit", "Sneha", "Arjun",
                                "Deepika", "Vikram", "Anjali", "Rahul", "Meena"];
        string[] lastNames  = ["Sharma", "Patel", "Singh", "Reddy", "Nair",
                                "Iyer",   "Gupta", "Verma", "Joshi", "Pillai"];

        int memberSeq = 1;
        foreach (var (Code, Name, StartOffset) in batchDefs)
        {
            var batch = new Batch
            {
                TenantId = tenant.Id,
                Code = Code,
                Name = Name,
                CenterId = center.Id,
                StartsOn = today.AddDays(StartOffset),
                UpdatedAt = DateTime.UtcNow,
            };
            db.Batches.Add(batch);
            await db.SaveChangesAsync(ct);

            // 10 members per batch
            for (int i = 0; i < 10; i++)
            {
                db.Members.Add(new Member
                {
                    TenantId = tenant.Id,
                    Code = $"STU-{memberSeq:000}",
                    FirstName = firstNames[i],
                    LastName = lastNames[i],
                    BatchId = batch.Id,
                    Status = "active",
                    UpdatedAt = DateTime.UtcNow,
                });
                memberSeq++;
            }
            await db.SaveChangesAsync(ct);

            // Assign trainer to every batch
            db.TrainerBatches.Add(new TrainerBatch
            {
                TenantId = tenant.Id,
                TrainerId = trainer.Id,
                BatchId = batch.Id,
                AssignedAt = DateTime.UtcNow,
            });
        }
        await db.SaveChangesAsync(ct);
    }

    private static async Task<User> EnsureUserAsync(AppDbContext db, IPasswordHasher hasher,
        Guid tenantId, string employeeCode, string fullName, string role, string password, CancellationToken ct)
    {
        var user = await db.Users
            .FirstOrDefaultAsync(u => u.TenantId == tenantId && u.EmployeeCode == employeeCode, ct);
        if (user is null)
        {
            user = new User
            {
                TenantId = tenantId,
                EmployeeCode = employeeCode,
                FullName = fullName,
                Role = role,
                PasswordHash = hasher.Hash(password),
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Users.Add(user);
        }
        else
        {
            // Keep the password in sync with config so rotation survives restarts.
            user.Role = role;
            user.PasswordHash = hasher.Hash(password);
            user.UpdatedAt = DateTime.UtcNow;
        }
        await db.SaveChangesAsync(ct);
        return user;
    }
}
