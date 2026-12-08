using System.ComponentModel.DataAnnotations;
using System.Text.Json.Serialization;

namespace StockLab.Api.DTOs.Profile;

[JsonUnmappedMemberHandling(JsonUnmappedMemberHandling.Disallow)]
public sealed record UpdateUserPreferencesRequest(bool? EmailNotifications, bool? TradeAlerts,
    bool? MarketingCommunications, bool? DarkMode,
    [RegularExpression("^(USD|CAD)$", ErrorMessage = "Portfolio currency must be USD or CAD.")]
    [MinLength(3)] string? PortfolioCurrency);
