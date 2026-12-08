namespace StockLab.Domain.Entities;

public enum AlertMonitoringStatus
{
    Pending,
    Monitoring,
    Deferred,
    Unavailable,
    Disabled
}

public enum AlertMonitoringReason
{
    BudgetExhausted,
    CapacityWindow,
    QuoteUnavailable,
    QuoteIneligible,
    MarketClosed,
    CurrencyMismatch,
    WorkerDisabled,
    RateLimited
}

public sealed class PriceAlertMonitoringState
{
    public Guid PriceAlertId { get; set; }
    public PriceAlert PriceAlert { get; set; } = null!;
    public byte[]? AlertVersion { get; set; }
    public DateTime? AlertUpdatedAtUtc { get; set; }
    public AlertMonitoringStatus Status { get; set; } = AlertMonitoringStatus.Pending;
    public AlertMonitoringReason? Reason { get; set; }
    public DateTime? CycleStartedAtUtc { get; set; }
    public DateTime? LastSuccessfulCheckAtUtc { get; set; }
    public DateTime? NextCheckAtUtc { get; set; }
}
