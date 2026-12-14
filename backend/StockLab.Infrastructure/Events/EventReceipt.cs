using System.ComponentModel.DataAnnotations;

namespace StockLab.Infrastructure.Events;

// Deliberately retain only delivery metadata. Business consumers use their own subscriptions.
public sealed class EventReceipt
{
    [Key]
    public Guid EventId { get; init; }
    [MaxLength(64)]
    public required string EventType { get; init; }
    [MaxLength(64)]
    public required string BodyHash { get; init; }
    public DateTime ReceivedAtUtc { get; init; }
}
