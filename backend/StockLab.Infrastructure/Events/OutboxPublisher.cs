using Azure.Messaging.ServiceBus;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using StockLab.Infrastructure.Persistence;

namespace StockLab.Infrastructure.Events;

internal sealed class OutboxPublisher(
    StockLabDbContext db, ServiceBusSender sender, TimeProvider clock, ILogger<OutboxPublisher> logger)
{
    internal async Task PublishAsync(CancellationToken cancellationToken)
    {
        var now = clock.GetUtcNow().UtcDateTime;
        var batch = await db.DomainEventOutbox.AsNoTracking()
            .Where(row => row.PublishedAtUtc == null && row.NextAttemptUtc <= now)
            .OrderBy(row => row.NextAttemptUtc).ThenBy(row => row.EventId)
            .Take(50).ToListAsync(cancellationToken);

        foreach (var row in batch)
        {
            // A conditional claim lets other replicas skip this row. A crash releases it on expiry.
            var lease = clock.GetUtcNow().UtcDateTime.AddMinutes(2);
            var unpublished = db.DomainEventOutbox.Where(x => x.EventId == row.EventId && x.PublishedAtUtc == null);
            var claimed = await unpublished.Where(x => x.NextAttemptUtc == row.NextAttemptUtc)
                .ExecuteUpdateAsync(update => update.SetProperty(x => x.NextAttemptUtc, lease), cancellationToken);
            if (claimed == 0) continue;

            var owned = unpublished.Where(x => x.NextAttemptUtc == lease);
            try
            {
                await sender.SendMessageAsync(new ServiceBusMessage(row.Body)
                {
                    MessageId = row.EventId.ToString(),
                    Subject = row.EventType,
                    ContentType = "application/json"
                }, cancellationToken);
            }
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                var delay = TimeSpan.FromSeconds(Math.Min(900, 10 * (1 << Math.Min(row.Failures, 7))));
                var retry = clock.GetUtcNow().UtcDateTime.Add(delay);
                await owned.ExecuteUpdateAsync(update => update
                    .SetProperty(x => x.Failures, x => x.Failures + 1)
                    .SetProperty(x => x.NextAttemptUtc, retry), cancellationToken);
                logger.LogWarning("Event {EventId} send failed ({ErrorType}). Retrying after {RetryUtc}.",
                    row.EventId, error.GetType().Name, retry);
                continue;
            }

            // A crash here can replay the same message ID. Receivers must be idempotent.
            var published = clock.GetUtcNow().UtcDateTime;
            await owned.ExecuteUpdateAsync(update => update.SetProperty(x => x.PublishedAtUtc, published), cancellationToken);
        }
    }
}
