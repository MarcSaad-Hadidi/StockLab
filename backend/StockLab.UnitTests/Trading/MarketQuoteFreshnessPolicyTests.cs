using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Trading;

namespace StockLab.UnitTests.Trading;

public sealed class MarketQuoteFreshnessPolicyTests
{
    private static readonly DateTimeOffset Now = new(2026, 11, 27, 17, 0, 0, TimeSpan.Zero);

    [Fact]
    public void Open_market_accepts_twenty_minutes_and_rejects_any_older_observation()
    {
        var policy = new MarketQuoteFreshnessPolicy();
        var quote = Quote(Now.AddMinutes(-20), QuoteSource.TwelveData);
        Assert.Equal(QuoteActionStatus.Eligible, policy.Evaluate(quote, Now));
        Assert.Equal(QuoteActionStatus.Stale, policy.Evaluate(quote, Now.AddTicks(1)));
    }

    [Fact]
    public void Quote_without_provenance_is_not_actionable()
    {
        var policy = new MarketQuoteFreshnessPolicy(allowHistoricalSimulation: true);
        Assert.Equal(QuoteActionStatus.Stale, policy.Evaluate(Quote(Now, null), Now));
    }

    [Fact]
    public void Historical_simulation_never_reuses_an_observation_from_before_alert_activation()
    {
        var policy = new MarketQuoteFreshnessPolicy(allowHistoricalSimulation: true);
        var quote = Quote(Now.AddDays(-90), QuoteSource.Mock);
        Assert.Equal(QuoteActionStatus.Eligible, policy.Evaluate(quote, Now));
        Assert.False(policy.CanTrigger(quote, Now, quote.AsOfUtc.UtcDateTime.AddTicks(1)));
        Assert.True(policy.CanTrigger(quote, Now, quote.AsOfUtc.UtcDateTime));
        Assert.False(policy.CanTrigger(quote with { AsOfUtc = Now.AddTicks(1) }, Now, Now.UtcDateTime));
    }

    private static StockQuote Quote(DateTimeOffset observedAt, QuoteSource? source) =>
        new("AAPL:NASDAQ", "USD", 200m, null, null, null, observedAt, IsMarketOpen: source != QuoteSource.Mock)
        {
            Source = source
        };
}
