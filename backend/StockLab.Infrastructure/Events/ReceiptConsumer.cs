using System.Security.Cryptography;
using System.Text.Json;
using Azure.Messaging.ServiceBus;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using StockLab.Domain.Events;
using StockLab.Infrastructure.Persistence;

namespace StockLab.Infrastructure.Events;

internal sealed class ReceiptConsumer(
    StockLabDbContext db, ServiceBusReceiver receiver, TimeProvider clock, ILogger<ReceiptConsumer> logger)
{
    private static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true
    };

    internal async Task ConsumeAsync(ServiceBusReceivedMessage message, CancellationToken cancellationToken)
    {
        if (!Guid.TryParseExact(message.MessageId, "D", out var id) || id == Guid.Empty || !IsValid(message, id))
        {
            await receiver.DeadLetterMessageAsync(message, "InvalidDomainEvent", cancellationToken: cancellationToken);
            return;
        }

        var hash = Convert.ToHexString(SHA256.HashData(message.Body.ToMemory().Span));
        bool conflict;
        try
        {
            var receipt = await db.DomainEventReceipts.AsNoTracking().SingleOrDefaultAsync(x => x.EventId == id, cancellationToken);
            conflict = receipt != null && receipt.BodyHash != hash;
            if (receipt == null)
            {
                db.DomainEventReceipts.Add(new EventReceipt
                {
                    EventId = id, EventType = message.Subject, BodyHash = hash, ReceivedAtUtc = clock.GetUtcNow().UtcDateTime
                });
                await db.SaveChangesAsync(cancellationToken);
            }
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            logger.LogWarning("Could not record event {EventId} ({ErrorType}). Abandoning delivery.", id, error.GetType().Name);
            await receiver.AbandonMessageAsync(message, cancellationToken: cancellationToken);
            return;
        }

        if (conflict)
            await receiver.DeadLetterMessageAsync(message, "ConflictingEventId", cancellationToken: cancellationToken);
        else
            await receiver.CompleteMessageAsync(message, cancellationToken);
    }

    private static bool IsValid(ServiceBusReceivedMessage message, Guid id)
    {
        T? Read<T>() where T : class, IDomainEvent
        {
            var envelope = JsonSerializer.Deserialize<EventEnvelope<T>>(message.Body.ToMemory().Span, Options);
            return envelope is { SchemaVersion: 1, OccurredAtUtc.Kind: DateTimeKind.Utc }
                && envelope.EventId == id && envelope.EventType == message.Subject ? envelope.Data : null;
        }

        try
        {
            return message.Subject switch
            {
                nameof(TradeExecuted) => Read<TradeExecuted>() is { Quantity: > 0, ExecutionPrice: > 0 } trade
                    && trade.TradeId == id,
                nameof(AiTradeExecuted) => Read<AiTradeExecuted>() is { Quantity: > 0, ExecutionPrice: > 0 } ai
                    && ai.TradeId == id,
                nameof(PriceAlertTriggered) => Read<PriceAlertTriggered>() is { TriggeredPrice: > 0 } alert
                    && alert.AlertId != Guid.Empty,
                nameof(ModelRetrained) => Read<ModelRetrained>() is { ModelName.Length: > 0, ModelVersion.Length: > 0 } model
                    && model.TrainingRunId == id,
                _ => false
            };
        }
        catch (JsonException) { return false; }
    }
}
