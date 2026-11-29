using StockLab.Application.DTOs.MarketData;

namespace StockLab.Application.Trading;

public enum QuoteActionStatus
{
    Eligible,
    Stale,
    MarketClosed,
    SimulationDisabled
}

public sealed class MarketQuoteFreshnessPolicy(bool allowHistoricalSimulation = false)
{
    // Allow the standard delayed feed while bounding the observation age.
    private static readonly TimeSpan MaximumQuoteAge = TimeSpan.FromMinutes(20);

    public QuoteActionStatus Evaluate(StockQuote quote, DateTimeOffset now)
    {
        if (quote.AsOfUtc == default || quote.AsOfUtc > now)
            return QuoteActionStatus.Stale;

        if (quote.Source == QuoteSource.Mock)
            return allowHistoricalSimulation ? QuoteActionStatus.Eligible : QuoteActionStatus.SimulationDisabled;

        if (quote.Source != QuoteSource.TwelveData)
            return QuoteActionStatus.Stale;

        if (quote.IsMarketOpen == false)
            return QuoteActionStatus.MarketClosed;

        return quote.IsMarketOpen == true && now - quote.AsOfUtc <= MaximumQuoteAge
            ? QuoteActionStatus.Eligible
            : QuoteActionStatus.Stale;
    }

    public bool CanTrigger(StockQuote quote, DateTimeOffset now, DateTime activeSinceUtc) =>
        quote.AsOfUtc.UtcDateTime >= activeSinceUtc && Evaluate(quote, now) == QuoteActionStatus.Eligible;
}
