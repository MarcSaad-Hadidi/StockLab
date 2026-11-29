namespace StockLab.Application.DTOs;

public sealed record UserPreferencesPatch(bool? EmailNotifications, bool? TradeAlerts,
    bool? MarketingCommunications, bool? DarkMode, string? PortfolioCurrency = null)
{
    public bool HasChanges => EmailNotifications.HasValue || TradeAlerts.HasValue
        || MarketingCommunications.HasValue || DarkMode.HasValue || PortfolioCurrency is not null;
}
