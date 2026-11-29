namespace StockLab.Domain.Entities;

public sealed class UserSessionRevocation
{
    public Guid UserId { get; set; }
    public Guid SessionId { get; set; }
    public DateTime RetainUntilUtc { get; set; }
}
