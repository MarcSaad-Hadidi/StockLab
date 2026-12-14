using Azure.Messaging.ServiceBus;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using StockLab.Domain.Events;
using StockLab.Infrastructure.Events;
using StockLab.Infrastructure.Persistence;

namespace StockLab.UnitTests.Events;

public sealed class ServiceBusTests
{
    [Fact]
    public void Disabled_configuration_needs_no_azure_or_database_access()
    {
        var services = new ServiceCollection();
        services.AddDomainEventBus(new ConfigurationBuilder().Build());
        Assert.Empty(services);
    }

    [Theory]
    [InlineData("")]
    [InlineData("https://example.servicebus.windows.net")]
    [InlineData("Endpoint=sb://example.servicebus.windows.net/")]
    [InlineData("other.example.org")]
    public void Enabled_configuration_requires_a_namespace_host(string host)
    {
        var configuration = new ConfigurationManager
        {
            ["ServiceBus:Enabled"] = "true",
            ["ServiceBus:FullyQualifiedNamespace"] = host
        };
        Assert.Throws<InvalidOperationException>(() => new ServiceCollection().AddDomainEventBus(configuration));
    }

    [Fact]
    public async Task Receiver_accepts_all_four_producer_contracts_and_publisher_respects_active_leases()
    {
        await using var db = await DatabaseAsync();
        var sender = new Sender();
        var receiver = new Receiver();
        var id = Guid.NewGuid();
        var ai = Guid.NewGuid();
        var portfolio = Guid.NewGuid();
        var user = Guid.NewGuid();
        var now = DateTime.UtcNow;
        var leased = Event();
        leased.NextAttemptUtc = now.AddMinutes(1);
        db.DomainEventOutbox.AddRange(
            OutboxMessage.Create(id, now, new TradeExecuted(id, Guid.NewGuid(), portfolio, user,
                "AAPL", "BUY", 0.1m, 200m, 20m, "USD")),
            OutboxMessage.Create(ai, now, new AiTradeExecuted(ai, Guid.NewGuid(), portfolio, Guid.NewGuid(),
                "MSFT", "SELL", 1m, 100m, 100m, "USD")),
            OutboxMessage.Create(Guid.NewGuid(), now, new PriceAlertTriggered(Guid.NewGuid(), user, "AAPL",
                "USD", "Above", 150m, 160m, DateTimeOffset.UtcNow)),
            Event(), leased);
        await db.SaveChangesAsync();
        await PublishAsync(db, sender);
        foreach (var sent in sender.Messages)
            await ConsumeAsync(db, receiver, Received(sent));

        Assert.Equal(4, receiver.Completed);
        Assert.Equal(4, await db.DomainEventReceipts.Select(x => x.EventType).Distinct().CountAsync());
        Assert.Equal(leased.EventId, (await db.DomainEventOutbox.SingleAsync(x => x.PublishedAtUtc == null)).EventId);
    }

    [Fact]
    public async Task Round_trip_commits_before_completion_and_redelivery_is_idempotent()
    {
        await using var db = await DatabaseAsync();
        var sender = new Sender();
        var receiver = new Receiver { FailCompletion = true };
        var row = Event();
        db.DomainEventOutbox.Add(row);
        await db.SaveChangesAsync();
        await PublishAsync(db, sender);
        await PublishAsync(db, sender);
        var sent = Assert.Single(sender.Messages);
        Assert.Equal(row.EventId.ToString(), sent.MessageId);
        Assert.Equal("ModelRetrained", sent.Subject);
        Assert.Equal(row.Body, sent.Body.ToString());
        Assert.NotNull((await db.DomainEventOutbox.AsNoTracking().SingleAsync()).PublishedAtUtc);

        var incoming = Received(sent);
        await Assert.ThrowsAsync<TimeoutException>(() => ConsumeAsync(db, receiver, incoming));
        Assert.Equal(row.EventId, (await db.DomainEventReceipts.SingleAsync()).EventId);
        receiver.FailCompletion = false;
        await ConsumeAsync(db, receiver, incoming);
        Assert.Equal(1, receiver.Completed);
        Assert.Equal(1, await db.DomainEventReceipts.CountAsync());
        await ConsumeAsync(db, receiver, Received(sent, row.Body.Replace("v1", "v2")));
        Assert.Equal(1, receiver.DeadLettered);
    }

    [Fact]
    public async Task Failed_send_backs_off_without_blocking_the_next_event_and_reuses_the_id()
    {
        await using var db = await DatabaseAsync();
        var sender = new Sender { FailOnce = true };
        db.DomainEventOutbox.AddRange(Event(), Event());
        await db.SaveChangesAsync();
        await PublishAsync(db, sender);
        var pending = await db.DomainEventOutbox.AsNoTracking().SingleAsync(x => x.PublishedAtUtc == null);
        Assert.Equal(1, pending.Failures);
        Assert.True(pending.NextAttemptUtc > DateTime.UtcNow);
        Assert.Single(sender.Messages);
        await db.DomainEventOutbox.ExecuteUpdateAsync(update => update.SetProperty(x => x.NextAttemptUtc, DateTime.UtcNow.AddMinutes(-1)));
        await PublishAsync(db, sender);
        Assert.Equal(pending.EventId.ToString(), sender.Messages.Last().MessageId);
        Assert.False(await db.DomainEventOutbox.AnyAsync(x => x.PublishedAtUtc == null));
    }

    [Fact]
    public async Task Invalid_envelopes_are_dead_lettered_and_storage_failures_are_abandoned()
    {
        await using var db = await DatabaseAsync();
        var receiver = new Receiver();
        var row = Event();
        var sent = new ServiceBusMessage(row.Body) { Subject = row.EventType, MessageId = row.EventId.ToString() };
        await ConsumeAsync(db, receiver, Received(sent, "{"));
        await ConsumeAsync(db, receiver, Received(sent, row.Body.Replace("\"schemaVersion\":1", "\"schemaVersion\":2")));
        await ConsumeAsync(db, receiver, Received(sent, row.Body.Replace("modelVersion", "ignored")));
        await ConsumeAsync(db, receiver, Received(sent, row.Body.Replace(row.EventId.ToString(), Guid.NewGuid().ToString())));
        Assert.Equal(4, receiver.DeadLettered);
        Assert.False(await db.DomainEventReceipts.AnyAsync());

        await db.Database.ExecuteSqlRawAsync("DROP TABLE DomainEventReceipts");
        await ConsumeAsync(db, receiver, Received(sent));
        Assert.Equal(1, receiver.Abandoned);
        Assert.Equal(0, receiver.Completed);
    }

    private static OutboxMessage Event()
    {
        var id = Guid.NewGuid();
        return OutboxMessage.Create(id, DateTime.UtcNow.AddSeconds(-1), new ModelRetrained(Guid.NewGuid(), id, "rf", "v1"));
    }

    private static async Task<StockLabDbContext> DatabaseAsync()
    {
        var db = new StockLabDbContext(new DbContextOptionsBuilder<StockLabDbContext>().UseSqlite("Data Source=:memory:").Options);
        await db.Database.OpenConnectionAsync();
        await db.Database.EnsureCreatedAsync();
        return db;
    }

    private static ServiceBusReceivedMessage Received(ServiceBusMessage message, string? body = null) =>
        ServiceBusModelFactory.ServiceBusReceivedMessage(body: body == null ? message.Body : BinaryData.FromString(body),
            messageId: message.MessageId, subject: message.Subject);

    private static Task PublishAsync(StockLabDbContext db, Sender sender) =>
        new OutboxPublisher(db, sender, TimeProvider.System, NullLogger<OutboxPublisher>.Instance).PublishAsync(default);

    private static Task ConsumeAsync(StockLabDbContext db, Receiver receiver, ServiceBusReceivedMessage message) =>
        new ReceiptConsumer(db, receiver, TimeProvider.System, NullLogger<ReceiptConsumer>.Instance).ConsumeAsync(message, default);

    private sealed class Sender : ServiceBusSender
    {
        public bool FailOnce { get; set; }
        public List<ServiceBusMessage> Messages { get; } = [];

        public override Task SendMessageAsync(ServiceBusMessage message, CancellationToken cancellationToken = default)
        {
            if (FailOnce)
            {
                FailOnce = false;
                throw new TimeoutException();
            }
            Messages.Add(message);
            return Task.CompletedTask;
        }
    }

    private sealed class Receiver : ServiceBusReceiver
    {
        public bool FailCompletion { get; set; }
        public int Completed, DeadLettered, Abandoned;

        public override Task CompleteMessageAsync(ServiceBusReceivedMessage message, CancellationToken cancellationToken = default)
        {
            if (FailCompletion) throw new TimeoutException();
            Completed++;
            return Task.CompletedTask;
        }

        public override Task DeadLetterMessageAsync(ServiceBusReceivedMessage message, string deadLetterReason,
            string? deadLetterErrorDescription = null, CancellationToken cancellationToken = default)
        {
            DeadLettered++;
            return Task.CompletedTask;
        }

        public override Task AbandonMessageAsync(ServiceBusReceivedMessage message,
            IDictionary<string, object>? propertiesToModify = null, CancellationToken cancellationToken = default)
        {
            Abandoned++;
            return Task.CompletedTask;
        }
    }
}
