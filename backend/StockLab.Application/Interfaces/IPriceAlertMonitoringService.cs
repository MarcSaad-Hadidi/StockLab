using StockLab.Application.Alerts;

namespace StockLab.Application.Interfaces;

public interface IPriceAlertMonitoringService
{
    /// <summary>Evaluates active alerts within the monitoring budget and records qualifying triggers once.</summary>
    Task<PriceAlertMonitoringResult> RunOnceAsync(CancellationToken cancellationToken = default);
}
