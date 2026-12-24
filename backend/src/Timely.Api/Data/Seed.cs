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

        if (!await db.Users.AnyAsync(u => u.TenantId == tenant.Id && u.EmployeeCode == "TRAINER01", ct))
        {
            var trainer = new User
            {
                TenantId = tenant.Id,
                EmployeeCode = "TRAINER01",
                FullName = "Ravi Kumar",
                Role = "trainer",
                PasswordHash = hasher.Hash(config["Seed:TrainerPassword"] ?? "Trainer#123"),
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Users.Add(trainer);

            var center = new Center
            {
                TenantId = tenant.Id, Code = "CTR-01", Name = "Anudip Bangalore",
                Latitude = 12.9716, Longitude = 77.5946, GeofenceRadiusMeters = 250,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Centers.Add(center);
            await db.SaveChangesAsync(ct);

            // ── 3 batches ──────────────────────────────────────────────────────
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
    }
}
