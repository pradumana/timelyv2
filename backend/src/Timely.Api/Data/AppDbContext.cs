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
    public DbSet<RollupQueue> RollupQueue => Set<RollupQueue>();
    public DbSet<DeviceToken> DeviceTokens => Set<DeviceToken>();
    public DbSet<SessionEnd> SessionEnds => Set<SessionEnd>();
    public DbSet<SessionStart> SessionStarts => Set<SessionStart>();
    public DbSet<AttendanceCorrection> AttendanceCorrections => Set<AttendanceCorrection>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        // Map PascalCase entity/property names to the snake_case table/column
        // names created by backend/db/schema.sql (Postgres convention).
        // Must run before individual entity configs so their index names are
        // also snake_cased.
        foreach (var entity in b.Model.GetEntityTypes())
        {
            entity.SetTableName(ToSnakeCase(entity.GetTableName()!));
            foreach (var prop in entity.GetProperties())
                prop.SetColumnName(ToSnakeCase(prop.GetColumnName()));
            foreach (var key in entity.GetKeys())
                key.SetName(ToSnakeCase(key.GetName()!));
            foreach (var fk in entity.GetForeignKeys())
                if (fk.GetConstraintName() is { } fkName)
                    fk.SetConstraintName(ToSnakeCase(fkName));
            foreach (var idx in entity.GetIndexes())
                if (idx.GetDatabaseName() is { } idxName)
                    idx.SetDatabaseName(ToSnakeCase(idxName));
        }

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
            e.HasOne(x => x.Center).WithMany().HasForeignKey(x => x.CenterId);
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
            // removed_at IS NULL = active; allow re-assignment after removal.
            e.HasIndex(x => new { x.TenantId, x.TrainerId, x.BatchId }).IsUnique()
                .HasFilter("removed_at IS NULL");  // snake_case column in partial index
            e.HasIndex(x => new { x.TenantId, x.TrainerId });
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
            // Range scans for the admin attendance report (tenant + day window)
            // without scanning every member-day row in the tenant.
            e.HasIndex(x => new { x.TenantId, x.Day });
        });

        b.Entity<RollupQueue>(e =>
        {
            // Raw SQL in AttendanceIngestor/DayRollupWorker addresses this table
            // as "rollup_queue" with columns tenant_id/member_id/day — keep the
            // snake-case mapping loop out of the name by fixing it here first.
            e.ToTable("rollup_queue");
            e.Property(x => x.Id).ValueGeneratedOnAdd();
            e.HasIndex(x => new { x.TenantId, x.MemberId, x.Day }).IsUnique();
        });

        b.Entity<SyncAudit>().HasIndex(a => a.At);

        b.Entity<DeviceToken>(e =>
        {
            e.HasIndex(d => new { d.TenantId, d.Token }).IsUnique();
            e.HasIndex(d => new { d.TenantId, d.UserId });
            e.Property(d => d.Platform).HasMaxLength(8);
        });

        b.Entity<SessionEnd>(e =>
        {
            // One session-end per trainer per batch per IST day.
            e.HasIndex(x => new { x.TenantId, x.UserId, x.BatchId, x.IstDay }).IsUnique();
            e.HasIndex(x => new { x.TenantId, x.BatchId, x.IstDay });
        });

        b.Entity<SessionStart>(e =>
        {
            // First write wins — no two start records for the same batch on the same IST day.
            e.HasIndex(x => new { x.TenantId, x.BatchId, x.IstDay }).IsUnique();
            // For AutoCloseFinalisedSessionsAsync: find all open past sessions efficiently.
            e.HasIndex(x => new { x.TenantId, x.IstDay });
        });

        b.Entity<AttendanceCorrection>(e =>
        {
            // Edit history is append-only; the index serves the per-member-day
            // history lookup used by the admin dashboard.
            e.HasIndex(x => new { x.TenantId, x.MemberId, x.Day });
            e.Property(x => x.Reason).HasMaxLength(256);
        });
    }

    // Converts PascalCase / camelCase to snake_case.
    // e.g. "AttendanceEvents" -> "attendance_events", "TenantId" -> "tenant_id"
    private static string ToSnakeCase(string name)
    {
        var sb = new System.Text.StringBuilder(name.Length + 4);
        for (var i = 0; i < name.Length; i++)
        {
            var c = name[i];
            if (char.IsUpper(c) && i > 0)
                sb.Append('_');
            sb.Append(char.ToLowerInvariant(c));
        }
        return sb.ToString();
    }
}
