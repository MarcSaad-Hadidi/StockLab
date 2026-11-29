namespace StockLab.Application.Interfaces;

public interface IUserSessionService
{
    Task<bool> IsCurrentAsync(Guid userId, Guid sessionId, long sessionVersion, CancellationToken cancellationToken);
    Task RevokeAsync(Guid userId, Guid sessionId, DateTime retainUntilUtc, CancellationToken cancellationToken);
}
