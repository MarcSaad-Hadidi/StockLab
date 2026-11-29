using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using StockLab.Domain.Entities;

namespace StockLab.Infrastructure.Persistence.Configurations;

public sealed class PriceAlertMonitoringStateConfiguration : IEntityTypeConfiguration<PriceAlertMonitoringState>
{
    public void Configure(EntityTypeBuilder<PriceAlertMonitoringState> builder)
    {
        builder.ToTable("PriceAlertMonitoringStates");
        builder.HasKey(state => state.PriceAlertId);
        builder.Property(state => state.PriceAlertId).ValueGeneratedNever();
        builder.Property(state => state.AlertVersion).HasColumnType("varbinary(8)");
        builder.Property(state => state.Status).HasConversion<string>().HasColumnType("varchar(16)");
        builder.Property(state => state.Reason).HasConversion<string>().HasColumnType("varchar(24)");
        builder.HasOne(state => state.PriceAlert)
            .WithOne(alert => alert.MonitoringState)
            .HasForeignKey<PriceAlertMonitoringState>(state => state.PriceAlertId)
            .OnDelete(DeleteBehavior.NoAction);
    }
}
