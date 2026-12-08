namespace StockLab.Application.Alerts;

/// <summary>The original quote observation and alert terms for a trigger recorded by this cycle.</summary>
public sealed record PriceAlertMatch(
    Guid AlertId,
    Guid UserId,
    string Symbol,
    string Currency,
    string Condition,
    decimal TargetPrice,
    decimal ObservedPrice,
    DateTimeOffset ObservedAtUtc);
