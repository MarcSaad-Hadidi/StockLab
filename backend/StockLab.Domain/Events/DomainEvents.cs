namespace StockLab.Domain.Events;

public interface IDomainEvent;

public sealed record EventEnvelope<T>(
    Guid EventId, string EventType, int SchemaVersion, DateTime OccurredAtUtc, T Data) where T : IDomainEvent;

public sealed record TradeExecuted(
    Guid TradeId, Guid OrderId, Guid PortfolioId, Guid UserId, string Symbol, string Side,
    decimal Quantity, decimal ExecutionPrice, decimal TotalAmount, string Currency) : IDomainEvent;

public sealed record AiTradeExecuted(
    Guid TradeId, Guid OrderId, Guid PortfolioId, Guid DecisionId, string Symbol, string Side,
    decimal Quantity, decimal ExecutionPrice, decimal TotalAmount, string Currency) : IDomainEvent;

public sealed record PriceAlertTriggered(
    Guid AlertId, Guid UserId, string Symbol, string Currency, string Condition, decimal TargetPrice,
    decimal TriggeredPrice, DateTimeOffset QuoteObservedAtUtc) : IDomainEvent;

public sealed record ModelRetrained(
    Guid RunId, Guid TrainingRunId, string ModelName, string ModelVersion) : IDomainEvent;
