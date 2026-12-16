using Microsoft.EntityFrameworkCore;
using Timely.Api.Domain;

namespace Timely.Api.Data;

public sealed class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public DbSet<Tenant> Tenants => Set<Tenant>();
    public DbSet<User> Users => Set<User>();
    public DbSet<RefreshToken> RefreshTokens => Set<RefreshToken>();
    public DbSet<Center> Centers => Set<Center>();
    public DbSet<Batch> Batches => Set<Batch>();
    public DbSet<Member> Members => Set<Member>();
    public DbSet<TrainerBatch> TrainerBatches => Set<TrainerBatch>();
    public DbSet<AttendanceEvent> AttendanceEvents => Set<AttendanceEvent>();
    public DbSet<AttendanceDay> AttendanceDays => Set<AttendanceDay>();
    public DbSet<SyncAudit> SyncAudits => Set<SyncAudit>();
    public DbSet<DeviceToken> DeviceTokens => Set<DeviceToken>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<Tenant>().HasIndex(t => t.Name).IsUnique();

        b.Entity<User>(e =>
        {
            e.HasIndex(u => new { u.TenantId, u.EmployeeCode }).IsUnique();
            e.Property(u => u.Role).HasMaxLength(16);
        });

        b.Entity<RefreshToken>(e =>
        {
            e.HasIndex(r => r.TokenHash).IsUnique();
            e.HasIndex(r => r.ExpiresAt);
        });

        b.Entity<Center>(e =>
        {
            e.HasIndex(c => new { c.TenantId, c.Code }).IsUnique();
            e.HasIndex(c => c.UpdatedAt);
        });

        b.Entity<Batch>(e =>
        {
            e.HasIndex(x => new { x.TenantId, x.Code }).IsUnique();
            e.HasIndex(x => x.UpdatedAt);
            e.HasOne<Center>().WithMany().HasForeignKey(x => x.CenterId);
        });

        b.Entity<Member>(e =>
        {
            e.HasIndex(x => new { x.TenantId, x.Code }).IsUnique();
            e.HasIndex(x => x.UpdatedAt);
            e.HasIndex(x => new { x.TenantId, x.BatchId });
            e.HasOne<Batch>().WithMany().HasForeignKey(x => x.BatchId);
        });

        b.Entity<TrainerBatch>(e =>
        {
            // A trainer may only be actively assigned to a batch once at a time.
            // RemovedAt IS NULL means active; allow re-assignment after removal.
            e.HasIndex(x => new { x.TenantId, x.TrainerId, x.BatchId }).IsUnique()
                .HasFilter("\"RemovedAt\" IS NULL");   // partial index: Postgres syntax
            e.HasIndex(x => new { x.TenantId, x.TrainerId }); // fast lookup of all batches for a trainer
            e.HasOne<User>().WithMany().HasForeignKey(x => x.TrainerId);
            e.HasOne<Batch>().WithMany().HasForeignKey(x => x.BatchId);
        });

        b.Entity<AttendanceEvent>(e =>
        {
            // Replay-proof ingestion: a retried chunk can never create a second fact.
            e.HasIndex(x => new { x.TenantId, x.IdempotencyKey }).IsUnique();
            e.HasIndex(x => new { x.TenantId, x.UserId, x.ServerTimestamp });
            e.HasIndex(x => new { x.TenantId, x.MemberId, x.ServerDay });
            e.Property(x => x.Kind).HasMaxLength(16);
            e.Property(x => x.Source).HasMaxLength(24);
        });

        b.Entity<AttendanceDay>(e =>
        {
            e.HasKey(x => new { x.TenantId, x.MemberId, x.Day });
        });

        b.Entity<SyncAudit>().HasIndex(a => a.At);

        b.Entity<DeviceToken>(e =>
        {
            e.HasIndex(d => new { d.TenantId, d.Token }).IsUnique();
            e.HasIndex(d => new { d.TenantId, d.UserId });
            e.Property(d => d.Platform).HasMaxLength(8);
        });
    }
}
