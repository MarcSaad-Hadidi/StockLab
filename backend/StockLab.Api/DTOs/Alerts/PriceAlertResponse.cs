using System.Globalization;

namespace StockLab.Api.DTOs.Alerts;

public sealed record PriceAlertResponse(Guid Id, string Symbol, string Currency, string Condition, decimal TargetPrice,
    string Status, decimal? TriggeredPrice, DateTime? TriggeredAtUtc, DateTime CreatedAtUtc, DateTime UpdatedAtUtc,
    string? QuoteSource = null, DateTimeOffset? QuoteObservedAtUtc = null,
    PriceAlertMonitoringResponse? Monitoring = null)
{
    public string TargetPriceDecimal => TargetPrice.ToString("0.####", CultureInfo.InvariantCulture);
    public string? TriggeredPriceDecimal => TriggeredPrice?.ToString("0.####", CultureInfo.InvariantCulture);
}

public sealed record PriceAlertMonitoringResponse(string Status, string? Reason,
    DateTime? LastSuccessfulCheckAtUtc, DateTime? NextCheckAtUtc);
