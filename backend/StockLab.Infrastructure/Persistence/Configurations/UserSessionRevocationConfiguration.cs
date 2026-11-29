using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using StockLab.Domain.Entities;

namespace StockLab.Infrastructure.Persistence.Configurations;

public sealed class UserSessionRevocationConfiguration : IEntityTypeConfiguration<UserSessionRevocation>
{
    public void Configure(EntityTypeBuilder<UserSessionRevocation> builder)
    {
        builder.ToTable("UserSessionRevocations");
        builder.HasKey(revocation => new { revocation.UserId, revocation.SessionId });
        builder.HasIndex(revocation => revocation.RetainUntilUtc);
        builder.HasOne<User>().WithMany().HasForeignKey(revocation => revocation.UserId).OnDelete(DeleteBehavior.NoAction);
    }
}
