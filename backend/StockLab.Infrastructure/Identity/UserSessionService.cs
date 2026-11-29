using Microsoft.EntityFrameworkCore;
using StockLab.Application.Interfaces;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.Persistence;

namespace StockLab.Infrastructure.Identity;

public sealed class UserSessionService(StockLabDbContext dbContext) : IUserSessionService
{
    public Task<bool> IsCurrentAsync(Guid userId, Guid sessionId, long sessionVersion, CancellationToken cancellationToken) =>
        dbContext.Users.AsNoTracking().AnyAsync(user => user.Id == userId && user.SessionVersion == sessionVersion
            && !dbContext.UserSessionRevocations.Any(revocation => revocation.UserId == user.Id && revocation.SessionId == sessionId),
            cancellationToken);

    public async Task RevokeAsync(Guid userId, Guid sessionId, DateTime retainUntilUtc, CancellationToken cancellationToken)
    {
        // JWT lifetime validation uses wall-clock UTC. Keep active revocations regardless of query time.
        var now = DateTime.UtcNow;
        await dbContext.UserSessionRevocations.Where(revocation => revocation.RetainUntilUtc < now)
            .ExecuteDeleteAsync(cancellationToken);
        var revocation = new UserSessionRevocation
        {
            UserId = userId,
            SessionId = sessionId,
            RetainUntilUtc = retainUntilUtc
        };
        dbContext.UserSessionRevocations.Add(revocation);
        try
        {
            await dbContext.SaveChangesAsync(cancellationToken);
        }
        catch (DbUpdateException)
        {
            // Concurrent logout requests can both pass bearer validation before either inserts the row.
            dbContext.Entry(revocation).State = EntityState.Detached;
            if (!await dbContext.UserSessionRevocations.AsNoTracking()
                    .AnyAsync(row => row.UserId == userId && row.SessionId == sessionId, cancellationToken))
                throw;
        }
    }
}
