using System.Text.Json;
using StockLab.Domain.Events;

namespace StockLab.Infrastructure.Events;

public sealed class OutboxMessage
{
    public Guid EventId { get; private init; }
    public string EventType { get; private init; } = null!;
    public string Body { get; private init; } = null!;
    public DateTime OccurredAtUtc { get; private init; }
    public DateTime? PublishedAtUtc { get; set; }
    public DateTime NextAttemptUtc { get; set; }
    public int Failures { get; set; }

    private OutboxMessage() { }

    public static OutboxMessage Create<T>(Guid id, DateTime occurredAtUtc, T data) where T : IDomainEvent
    {
        if (id == Guid.Empty || occurredAtUtc.Kind != DateTimeKind.Utc)
            throw new ArgumentException("Events require an ID and a UTC timestamp.");

        var envelope = new EventEnvelope<T>(id, typeof(T).Name, 1, occurredAtUtc, data);
        return new OutboxMessage
        {
            EventId = id,
            EventType = envelope.EventType,
            Body = JsonSerializer.Serialize(envelope, JsonSerializerOptions.Web),
            OccurredAtUtc = occurredAtUtc,
            NextAttemptUtc = occurredAtUtc
        };
    }
}
