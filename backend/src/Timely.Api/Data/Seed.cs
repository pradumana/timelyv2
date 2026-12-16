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
                FullName = "Seeded Trainer",
                Role = "trainer",
                PasswordHash = hasher.Hash(config["Seed:TrainerPassword"] ?? "Trainer#123"),
                CreatedAt = DateTime.UtcNow,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Users.Add(trainer);

            var center = new Center
            {
                TenantId = tenant.Id, Code = "CTR-01", Name = "Seeded Center",
                Latitude = 12.9716, Longitude = 77.5946, GeofenceRadiusMeters = 250,
                UpdatedAt = DateTime.UtcNow,
            };
            db.Centers.Add(center);
            await db.SaveChangesAsync(ct);

            var batch = new Batch
            {
                TenantId = tenant.Id, Code = "BT-2026A", Name = "Seeded Batch",
                CenterId = center.Id, StartsOn = DateOnly.FromDateTime(DateTime.UtcNow), UpdatedAt = DateTime.UtcNow,
            };
            db.Batches.Add(batch);
            await db.SaveChangesAsync(ct);

            db.Members.AddRange(Enumerable.Range(1, 5).Select(i => new Member
            {
                TenantId = tenant.Id,
                Code = $"MEM-{i:000}",
                FirstName = "Student",
                LastName = i.ToString(),
                BatchId = batch.Id,
                Status = "active",
                UpdatedAt = DateTime.UtcNow,
            }));
            await db.SaveChangesAsync(ct);

            // Assign the seeded trainer to the seeded batch so the trainer
            // JWT contains the batch ID and all scope checks pass on first run.
            if (!await db.TrainerBatches.AnyAsync(tb => tb.TrainerId == trainer.Id && tb.BatchId == batch.Id, ct))
            {
                db.TrainerBatches.Add(new TrainerBatch
                {
                    TenantId = tenant.Id,
                    TrainerId = trainer.Id,
                    BatchId = batch.Id,
                    AssignedAt = DateTime.UtcNow,
                });
                await db.SaveChangesAsync(ct);
            }
        }
    }
}
