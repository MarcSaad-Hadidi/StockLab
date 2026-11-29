using StockLab.Application.DTOs.MarketData;

namespace StockLab.Application.DTOs.Trading;

/// <summary>Validated input for one paper-trading execution.</summary>
public sealed record PaperTradeRequest(
    Guid OrderId,
    string Side,
    string Symbol,
    decimal Quantity,
    StockQuote Quote)
{
    public string? RequestedSymbol { get; init; }
    public string OrderType { get; init; } = "market";
    public decimal? LimitPrice { get; init; }
}
