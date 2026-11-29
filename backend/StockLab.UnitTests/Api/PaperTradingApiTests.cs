using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.DataProtection;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using StockLab.Api.DTOs.Portfolio;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Interfaces;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.MarketData;
using StockLab.Infrastructure.Persistence;
using StockLab.UnitTests.MarketData;

namespace StockLab.UnitTests.Api;

public sealed class PaperTradingApiTests
{
    private const string TestIssuer = "StockLab.Api.Tests";
    private const string TestAudience = "StockLab.Tests";
    private const string TestSigningKey = "test-only-signing-key-at-least-32-bytes-long";

    [Theory]
    [InlineData(-30, true, "BUY", "stale_quote")]
    [InlineData(2, true, "BUY", "stale_quote")]
    [InlineData(-2, false, "BUY", "market_closed")]
    [InlineData(-30, true, "SELL", "stale_quote")]
    [InlineData(-2, null, "BUY", "stale_quote")]
    public async Task Freshness_rejects_ineligible_quote_without_financial_changes(int minutes, bool? marketOpen, string side, string code)
    {
        using var provider = CreateMarketFixture(ListingQuote("NASDAQ", DateTimeOffset.UtcNow.AddMinutes(minutes), marketOpen));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "freshness@example.com");

        using var displayedQuote = await fixture.Client.GetAsync("/api/stocks/AAPL:NASDAQ/quote");
        Assert.Equal(HttpStatusCode.OK, displayedQuote.StatusCode);
        using var trade = await PostTradeAsync(fixture.Client, account.Token,
            new { orderId = Guid.NewGuid(), side, symbol = "AAPL:NASDAQ", quantity = "1" });

        Assert.Equal(HttpStatusCode.UnprocessableEntity, trade.StatusCode);
        Assert.Equal(code, await ErrorCodeAsync(trade));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        Assert.Equal(100_000m, (await context.Portfolios.SingleAsync()).CashBalance);
        Assert.Empty(await context.Holdings.ToListAsync());
        Assert.Empty(await context.Transactions.ToListAsync());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Historical_mock_orders_require_explicit_simulation(bool allowHistoricalSimulation)
    {
        await using var fixture = await TradingApiFixture.CreateAsync(allowHistoricalSimulation: allowHistoricalSimulation);
        var account = await CreateSignedInAccountAsync(fixture, "mock-freshness@example.com");
        using var trade = await PostTradeAsync(fixture.Client, account.Token,
            new { orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL:NASDAQ", quantity = "1" });

        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        if (allowHistoricalSimulation)
        {
            Assert.Equal(HttpStatusCode.OK, trade.StatusCode);
            var saved = await context.Transactions.SingleAsync();
            Assert.Equal("Mock", saved.QuoteSource);
            Assert.Equal(new DateTimeOffset(2026, 8, 28, 20, 0, 0, TimeSpan.Zero), saved.QuoteObservedAtUtc);
        }
        else
        {
            Assert.Equal(HttpStatusCode.UnprocessableEntity, trade.StatusCode);
            Assert.Equal("simulation_disabled", await ErrorCodeAsync(trade));
            Assert.Empty(await context.Transactions.ToListAsync());
            Assert.Empty(await context.Holdings.ToListAsync());
            Assert.Equal(100_000m, (await context.Portfolios.SingleAsync()).CashBalance);
        }
    }

    [Fact]
    public async Task Delayed_open_quote_preserves_observation_time_in_execution_replay_and_history()
    {
        var observed = DateTimeOffset.FromUnixTimeSeconds(DateTimeOffset.UtcNow.AddMinutes(-15).ToUnixTimeSeconds());
        using var provider = CreateMarketFixture(ListingQuote("NASDAQ", observed));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "delayed@example.com");
        var order = new { orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL:NASDAQ", quantity = "1" };
        using var trade = await PostTradeAsync(fixture.Client, account.Token, order);
        Assert.Equal(HttpStatusCode.OK, trade.StatusCode);
        using var body = JsonDocument.Parse(await trade.Content.ReadAsStringAsync());
        Assert.Equal("TwelveData", body.RootElement.GetProperty("quoteSource").GetString());
        Assert.Equal(observed, body.RootElement.GetProperty("quoteObservedAtUtc").GetDateTimeOffset());

        provider.Handler.Respond = (_, _) => Task.FromResult(TwelveDataProviderTests.Response(ListingQuote("NASDAQ", observed, false)));
        using var replay = await PostTradeAsync(fixture.Client, account.Token, order);
        Assert.Equal(HttpStatusCode.OK, replay.StatusCode);
        Assert.Equal(await trade.Content.ReadAsStringAsync(), await replay.Content.ReadAsStringAsync());

        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/portfolio/transactions/history");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", account.Token);
        using var response = await fixture.Client.SendAsync(request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var history = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var row = Assert.Single(history.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal("TwelveData", row.GetProperty("quoteSource").GetString());
        Assert.Equal(observed, row.GetProperty("quoteObservedAtUtc").GetDateTimeOffset());
    }

    [Theory]
    [InlineData("999999999999999.9999", "0.99999999", "999999989999999.999900000001", "market")]
    [InlineData("999999999999999.9999", "0.99999999", "999999989999999.999900000001", "limit")]
    [InlineData("0.0001", "99999999999.99999999", "9999999.999999999999", "market")]
    [InlineData("0.0001", "99999999999.99999999", "9999999.999999999999", "limit")]
    public async Task Quotes_orders_and_positions_keep_extreme_decimal_operands(string price, string quantity, string total, string orderType)
    {
        using var provider = CreateMarketFixture(
            ListingQuote("NASDAQ").Replace("\"close\":\"204.50\"", $"\"close\":\"{price}\""));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "operand-api@example.com");
        await SetCashAsync(fixture, account.Id, 999_999_999_999_999.9999m);

        using var quote = await fixture.Client.GetAsync("/api/stocks/AAPL:NASDAQ/quote");
        Assert.Equal(HttpStatusCode.OK, quote.StatusCode);
        using var quoteBody = JsonDocument.Parse(await quote.Content.ReadAsStringAsync());
        Assert.Equal(price, quoteBody.RootElement.GetProperty("priceDecimal").GetString());

        var order = new { orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL:NASDAQ", quantity, orderType, limitPrice = orderType == "limit" ? price : null };
        using var buy = await PostTradeAsync(fixture.Client, account.Token, order);
        Assert.Equal(HttpStatusCode.OK, buy.StatusCode);
        using var bought = JsonDocument.Parse(await buy.Content.ReadAsStringAsync());
        Assert.Equal(quantity, bought.RootElement.GetProperty("quantity").GetString());
        Assert.Equal(price, bought.RootElement.GetProperty("executionPrice").GetString());
        Assert.Equal(total, bought.RootElement.GetProperty("totalAmount").GetString());
        using var retry = await PostTradeAsync(fixture.Client, account.Token, order);
        Assert.Equal(await buy.Content.ReadAsStringAsync(), await retry.Content.ReadAsStringAsync());

        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/portfolio");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", account.Token);
        using var response = await fixture.Client.SendAsync(request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        var position = Assert.Single(body.RootElement.GetProperty("positions").EnumerateArray());
        Assert.Equal(quantity, position.GetProperty("quantity").GetString());
        Assert.Equal(price, position.GetProperty("averageCost").GetString());
        using var historyRequest = new HttpRequestMessage(HttpMethod.Get, "/api/portfolio/transactions/history");
        historyRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", account.Token);
        using var historyResponse = await fixture.Client.SendAsync(historyRequest);
        Assert.Equal(HttpStatusCode.OK, historyResponse.StatusCode);
        using var history = JsonDocument.Parse(await historyResponse.Content.ReadAsStringAsync());
        var row = Assert.Single(history.RootElement.GetProperty("items").EnumerateArray());
        Assert.Equal(quantity, row.GetProperty("quantity").GetString());
        Assert.Equal(price, row.GetProperty("executionPrice").GetString());
        Assert.Equal(total, row.GetProperty("totalAmount").GetString());
    }

    private static string ListingQuote(string exchange, DateTimeOffset? observedAt = null, bool? marketOpen = true)
    {
        var timestamp = (observedAt ?? DateTimeOffset.UtcNow).ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture);
        var marketState = marketOpen.HasValue ? (marketOpen.Value ? ",\"is_market_open\":true" : ",\"is_market_open\":false") : "";
        return TwelveDataProviderTests.QuoteJson.Replace("\"currency\":\"USD\"", $"\"currency\":\"USD\",\"exchange\":\"{exchange}\"")
            .Replace("1787947200", timestamp + marketState);
    }

    private static TwelveDataProviderTests.Fixture CreateMarketFixture(string quote) => CreateMarketFixture(_ => quote);

    private static TwelveDataProviderTests.Fixture CreateMarketFixture(Func<HttpRequestMessage, string> quote)
    {
        const string commonStockListings = """
            {"data":[
              {"symbol":"AAPL","instrument_name":"Apple Inc.","exchange":"NASDAQ","instrument_type":"Common Stock"},
              {"symbol":"AAPL","instrument_name":"Apple Inc.","exchange":"NYSE","instrument_type":"Common Stock"}
            ]}
            """;
        var fixture = new TwelveDataProviderTests.Fixture("{}");
        fixture.Handler.Respond = (request, _) => Task.FromResult(TwelveDataProviderTests.Response(
            request.RequestUri!.AbsolutePath == "/symbol_search" ? commonStockListings : quote(request)));
        return fixture;
    }

    [Theory]
    [InlineData("BUY", "SPY:NYSE")]
    [InlineData("SELL", "SPX:INDEX")]
    [InlineData("BUY", "BTC/USD:BINANCE")]
    public async Task Discoverable_non_stock_assets_cannot_be_traded(string side, string symbol)
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "asset-trade@example.com");
        using var quote = await fixture.Client.GetAsync($"/api/stocks/by-symbol/quote?symbol={Uri.EscapeDataString(symbol)}");
        Assert.Equal(HttpStatusCode.OK, quote.StatusCode);

        using var order = await PostTradeAsync(fixture.Client, account.Token,
            new { orderId = Guid.NewGuid(), side, symbol, quantity = 1m });
        Assert.Equal(HttpStatusCode.UnprocessableEntity, order.StatusCode);
        Assert.Equal("unsupported_asset", await ErrorCodeAsync(order));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        Assert.Empty(await context.Transactions.ToListAsync());
    }

    [Theory]
    [InlineData("1.2345", "1", "0.61725")]
    [InlineData("0.0001", "0.00000002", "0.000000000001")]
    public async Task Fractional_sales_return_exact_amounts_and_preserve_portfolio_cash(
        string price, string buyQuantity, string sellAmount)
    {
        using var provider = CreateMarketFixture(
            ListingQuote("NASDAQ").Replace("\"close\":\"204.50\"", $"\"close\":\"{price}\""));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "fractional-api@example.com");
        var quantity = decimal.Parse(buyQuantity, System.Globalization.CultureInfo.InvariantCulture);
        using var buy = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL:NASDAQ", quantity, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, buy.StatusCode);
        var bought = await buy.Content.ReadFromJsonAsync<PaperTradeResponse>();
        Assert.NotNull(bought);
        var expectedSell = decimal.Parse(sellAmount, System.Globalization.CultureInfo.InvariantCulture);
        var boughtAmount = decimal.Parse(bought.TotalAmount, System.Globalization.CultureInfo.InvariantCulture);
        Assert.Equal(2m * expectedSell, boughtAmount);
        Assert.Equal(100_000m - boughtAmount, decimal.Parse(bought.CashBalance, System.Globalization.CultureInfo.InvariantCulture));

        for (var i = 0; i < 2; i++)
        {
            var order = new { orderId = Guid.NewGuid(), side = "SELL", symbol = "AAPL:NASDAQ",
                quantity = quantity / 2m, orderType = "market" };
            using var sell = await PostTradeAsync(fixture.Client, account.Token, order);
            Assert.Equal(HttpStatusCode.OK, sell.StatusCode);
            var sold = await sell.Content.ReadFromJsonAsync<PaperTradeResponse>();
            Assert.NotNull(sold);
            Assert.Equal(expectedSell, decimal.Parse(sold.TotalAmount, System.Globalization.CultureInfo.InvariantCulture));
            using var wire = JsonDocument.Parse(await sell.Content.ReadAsStringAsync());
            Assert.Equal(expectedSell, decimal.Parse(wire.RootElement.GetProperty("totalAmount").GetString()!,
                System.Globalization.CultureInfo.InvariantCulture));
            Assert.Equal(100_000m - (1 - i) * expectedSell, decimal.Parse(sold.CashBalance, System.Globalization.CultureInfo.InvariantCulture));
            using var retry = await PostTradeAsync(fixture.Client, account.Token, order);
            Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
            Assert.Equal(sold, await retry.Content.ReadFromJsonAsync<PaperTradeResponse>());
        }

        using var request = new HttpRequestMessage(HttpMethod.Get, "/api/portfolio");
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", account.Token);
        using var response = await fixture.Client.SendAsync(request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var portfolio = await response.Content.ReadFromJsonAsync<PortfolioResponse>();
        Assert.NotNull(portfolio);
        Assert.Equal(100_000m, decimal.Parse(portfolio.CashBalance, System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal(100_000m, decimal.Parse(portfolio.TotalValue, System.Globalization.CultureInfo.InvariantCulture));
        Assert.Empty(portfolio.Positions);
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var transactions = await context.Transactions.AsNoTracking().ToListAsync();
        Assert.Equal(3, transactions.Count);
        Assert.All(transactions.Where(row => row.Side == "SELL"), row => Assert.Equal(expectedSell, row.TotalAmount));
    }

    [Theory]
    [InlineData("BUY", "AAPL", false, 1)]
    [InlineData("BUY", "AAPL:NASDAQ", true, 1)]
    [InlineData("SELL", "AAPL", false, 1)]
    [InlineData("SELL", "AAPL:NASDAQ", false, 3)]
    [InlineData("SELL", "AAPL:NASDAQ", true, 4)]
    public async Task Legacy_positions_are_reconciled_atomically_and_old_orders_remain_replayable(
        string side, string symbol, bool hasCanonicalPosition, int quantity)
    {
        using var provider = CreateMarketFixture(ListingQuote("NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "legacy-owner@example.com");
        var otherAccount = await CreateSignedInAccountAsync(fixture, "legacy-other@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL", 3m, 150m);
        await SeedHoldingAsync(fixture, otherAccount.Id, "AAPL", 7m, 100m);
        if (hasCanonicalPosition)
            await SeedHoldingAsync(fixture, account.Id, "AAPL:NASDAQ", 2m, 250m);
        var oldOrderId = await SeedLegacyTransactionAsync(fixture, account.Id);
        await SeedLegacyTransactionAsync(fixture, otherAccount.Id);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side, symbol, quantity, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var result = await response.Content.ReadFromJsonAsync<PaperTradeResponse>();
        Assert.NotNull(result);
        var initialQuantity = hasCanonicalPosition ? 5m : 3m;
        var initialCost = hasCanonicalPosition ? 950m : 450m;
        var expectedQuantity = initialQuantity + (side == "BUY" ? quantity : -quantity);
        var expectedAverage = decimal.Round(side == "BUY"
            ? (initialCost + quantity * 204.5m) / expectedQuantity
            : initialCost / initialQuantity, 4, MidpointRounding.AwayFromZero);
        Assert.Equal("AAPL:NASDAQ", result.Symbol);
        Assert.Equal(expectedQuantity, (result.HoldingQuantity is null ? (decimal?)null : decimal.Parse(result.HoldingQuantity, System.Globalization.CultureInfo.InvariantCulture)));
        Assert.Equal(100_000m + (side == "BUY" ? -1m : 1m) * quantity * 204.5m, decimal.Parse(result.CashBalance, System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal(expectedQuantity == 0m ? (decimal?)null : expectedAverage, (result.AverageCost is null ? (decimal?)null : decimal.Parse(result.AverageCost, System.Globalization.CultureInfo.InvariantCulture)));

        using (var scope = fixture.CreateScope())
        {
            var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
            var holdings = await context.Holdings.Where(row => row.Portfolio.UserId == account.Id).ToListAsync();
            if (expectedQuantity == 0m)
                Assert.Empty(holdings);
            else
            {
                var holding = Assert.Single(holdings);
                Assert.Equal("AAPL:NASDAQ", holding.Symbol);
                Assert.Equal(expectedQuantity, holding.Quantity);
                Assert.Equal(expectedAverage, holding.AverageCost);
            }
            var previous = await context.Transactions.SingleAsync(row => row.OrderId == oldOrderId);
            Assert.Equal("AAPL:NASDAQ", previous.Symbol);
            Assert.Equal("AAPL", previous.RequestedSymbol);
            Assert.Equal(3m, previous.Quantity);
            Assert.Equal(150m, previous.ExecutionPrice);
            Assert.Equal(450m, previous.TotalAmount);
            Assert.Equal("AAPL", (await context.Holdings.SingleAsync(row => row.Portfolio.UserId == otherAccount.Id)).Symbol);
            var otherTransaction = await context.Transactions.SingleAsync(row => row.Portfolio.UserId == otherAccount.Id);
            Assert.Equal("AAPL", otherTransaction.Symbol);
            Assert.Null(otherTransaction.RequestedSymbol);
        }

        var callsBeforeFailure = provider.Handler.Requests.Count;
        provider.Handler.Respond = (_, _) => Task.FromResult(TwelveDataProviderTests.Response("{}", HttpStatusCode.ServiceUnavailable));
        foreach (var retrySymbol in new[] { "AAPL", "AAPL:NASDAQ" })
        {
            using var retry = await PostTradeAsync(fixture.Client, account.Token, new
            {
                orderId = oldOrderId, side = "BUY", symbol = retrySymbol, quantity = 3m, orderType = "market"
            });
            Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
            var replay = await retry.Content.ReadFromJsonAsync<PaperTradeResponse>();
            Assert.NotNull(replay);
            Assert.Equal(result.CashBalance, replay.CashBalance);
            Assert.Equal(expectedQuantity, decimal.Parse(replay.HoldingQuantity, System.Globalization.CultureInfo.InvariantCulture));
            Assert.Equal(150m, decimal.Parse(replay.ExecutionPrice, System.Globalization.CultureInfo.InvariantCulture));
        }
        Assert.Equal(callsBeforeFailure, provider.Handler.Requests.Count);
    }

    [Theory]
    [InlineData("BUY")]
    [InlineData("SELL")]
    public async Task Legacy_positions_are_not_assigned_to_a_different_exchange(string side)
    {
        using var provider = CreateMarketFixture(request =>
            ListingQuote(Uri.UnescapeDataString(request.RequestUri!.Query).Contains(":NYSE") ? "NYSE" : "NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "legacy-exchange@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL", 3m, 150m);
        var oldOrderId = await SeedLegacyTransactionAsync(fixture, account.Id);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side, symbol = "AAPL:NYSE", quantity = 1m, orderType = "market"
        });
        Assert.Equal(side == "BUY" ? HttpStatusCode.OK : HttpStatusCode.UnprocessableEntity, response.StatusCode);
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var legacy = await context.Holdings.SingleAsync(row => row.Symbol == "AAPL");
        Assert.Equal(3m, legacy.Quantity);
        Assert.Equal(150m, legacy.AverageCost);
        Assert.Equal("AAPL", (await context.Transactions.SingleAsync(row => row.OrderId == oldOrderId)).Symbol);
        Assert.Equal(side == "BUY" ? 2 : 1, await context.Holdings.CountAsync());
    }

    [Theory]
    [InlineData("AAPL:NASDAQ", true)]
    [InlineData("AAPL:NYSE", false)]
    public async Task Legacy_order_alias_retries_resolve_the_original_listing(string symbol, bool matches)
    {
        using var provider = CreateMarketFixture(request =>
            ListingQuote(Uri.UnescapeDataString(request.RequestUri!.Query).Contains(":NYSE") ? "NYSE" : "NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "legacy-replay@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL", 3m, 150m);
        var orderId = await SeedLegacyTransactionAsync(fixture, account.Id);
        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId, side = "BUY", symbol, quantity = 3m, orderType = "market"
        });
        Assert.Equal(matches ? HttpStatusCode.OK : HttpStatusCode.Conflict, response.StatusCode);
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        Assert.Single(await context.Transactions.ToListAsync());
        Assert.Equal(3m, (await context.Holdings.SingleAsync()).Quantity);
        Assert.Equal(100_000m, await context.Portfolios.Select(row => row.CashBalance).SingleAsync());
    }

    [Theory]
    [InlineData("missing_exchange")]
    [InlineData("different_currency")]
    public async Task Legacy_mapping_must_be_verified_before_any_position_is_changed(string scenario)
    {
        using var provider = CreateMarketFixture(request =>
            Uri.UnescapeDataString(request.RequestUri!.Query).Contains(":NASDAQ") ? ListingQuote("NASDAQ")
            : scenario == "missing_exchange" ? TwelveDataProviderTests.QuoteJson
            : ListingQuote("NASDAQ").Replace("\"currency\":\"USD\"", "\"currency\":\"CAD\""));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "legacy-unverified@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL", 3m, 150m);
        var oldOrderId = await SeedLegacyTransactionAsync(fixture, account.Id);
        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL:NASDAQ", quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("invalid_order", await ErrorCodeAsync(response));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var position = await context.Holdings.SingleAsync();
        Assert.Equal("AAPL", position.Symbol);
        Assert.Equal(3m, position.Quantity);
        var previous = await context.Transactions.SingleAsync();
        Assert.Equal(oldOrderId, previous.OrderId);
        Assert.Equal("AAPL", previous.Symbol);
        Assert.Null(previous.RequestedSymbol);
        Assert.Equal(100_000m, await context.Portfolios.Select(row => row.CashBalance).SingleAsync());
    }

    [Theory]
    [InlineData("AAPL", "AAPL:NASDAQ", true)]
    [InlineData("AAPL:NASDAQ", "AAPL", true)]
    [InlineData("AAPL", "AAPL:NASDAQ", false)]
    [InlineData("AAPL:NASDAQ", "AAPL", false)]
    public async Task Security_aliases_share_one_position_for_buys_and_sells(
        string firstSymbol, string alias, bool useTwelveData)
    {
        using var provider = CreateMarketFixture(ListingQuote("NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(useTwelveData ? provider.Provider : null);
        var account = await CreateSignedInAccountAsync(fixture, "aliases@example.com");

        using var buy = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = firstSymbol, quantity = 2m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, buy.StatusCode);
        using var sell = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "SELL", symbol = alias, quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, sell.StatusCode);
        using var secondBuy = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = alias, quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, secondBuy.StatusCode);

        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var holding = Assert.Single(await context.Holdings.ToListAsync());
        Assert.Equal("AAPL:NASDAQ", holding.Symbol);
        Assert.Equal(2m, holding.Quantity);
        Assert.Equal(204.5m, holding.AverageCost);
        Assert.Equal(99_591m, await context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        var transactions = await context.Transactions.ToListAsync();
        Assert.Equal(3, transactions.Count);
        Assert.All(transactions, transaction => Assert.Equal("AAPL:NASDAQ", transaction.Symbol));
    }

    [Theory]
    [InlineData("")]
    [InlineData("EXCHANGE-NAME-LONGER-THAN-27-CHARACTERS")]
    public async Task Unidentifiable_or_oversized_listings_are_rejected_without_changes(string exchange)
    {
        using var provider = CreateMarketFixture(ListingQuote(exchange));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "invalid-listing@example.com");

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.UnprocessableEntity, response.StatusCode);
        Assert.Equal("invalid_order", await ErrorCodeAsync(response));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        Assert.Equal(100_000m, await context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Empty(await context.Holdings.ToListAsync());
        Assert.Empty(await context.Transactions.ToListAsync());
    }

    [Theory]
    [InlineData("AAPL", "AAPL:NASDAQ")]
    [InlineData("AAPL:NASDAQ", "AAPL")]
    public async Task Canonical_trade_retries_replay_aliases_and_original_requests_during_provider_failure(
        string originalSymbol, string alias)
    {
        using var provider = CreateMarketFixture(ListingQuote("NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "alias-retry@example.com");
        var orderId = Guid.NewGuid();
        object Order(string symbol) => new { orderId, side = "BUY", symbol, quantity = 2m, orderType = "market" };
        using var buy = await PostTradeAsync(fixture.Client, account.Token, Order(originalSymbol));
        Assert.Equal(HttpStatusCode.OK, buy.StatusCode);
        var committedResult = await buy.Content.ReadFromJsonAsync<PaperTradeResponse>();
        Assert.NotNull(committedResult);
        using var aliasRetry = await PostTradeAsync(fixture.Client, account.Token, Order(alias));
        Assert.Equal(HttpStatusCode.OK, aliasRetry.StatusCode);
        Assert.Equal(committedResult, await aliasRetry.Content.ReadFromJsonAsync<PaperTradeResponse>());

        var callsBeforeFailure = provider.Handler.Requests.Count;
        provider.Handler.Respond = (_, _) => Task.FromResult(TwelveDataProviderTests.Response("{}", HttpStatusCode.ServiceUnavailable));
        using var originalRetry = await PostTradeAsync(fixture.Client, account.Token, Order(originalSymbol));
        Assert.Equal(HttpStatusCode.OK, originalRetry.StatusCode);
        Assert.Equal(committedResult, await originalRetry.Content.ReadFromJsonAsync<PaperTradeResponse>());
        Assert.Equal(callsBeforeFailure, provider.Handler.Requests.Count);
        using var scope = fixture.CreateScope();
        var transaction = Assert.Single(await scope.ServiceProvider.GetRequiredService<StockLabDbContext>().Transactions.ToListAsync());
        Assert.Equal(originalSymbol, transaction.RequestedSymbol);
    }

    [Fact]
    public async Task Same_ticker_on_different_exchanges_keeps_separate_positions_and_rejects_changed_retries()
    {
        using var provider = CreateMarketFixture(request =>
            ListingQuote(Uri.UnescapeDataString(request.RequestUri!.Query).Contains(":NYSE") ? "NYSE" : "NASDAQ"));
        await using var fixture = await TradingApiFixture.CreateAsync(provider.Provider);
        var account = await CreateSignedInAccountAsync(fixture, "listings@example.com");
        var orderId = Guid.NewGuid();
        using var buy = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId, side = "BUY", symbol = "AAPL:NYSE", quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, buy.StatusCode);
        using var changedRetry = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId, side = "BUY", symbol = "AAPL", quantity = 1m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.Conflict, changedRetry.StatusCode);
        Assert.Equal("duplicate_order", await ErrorCodeAsync(changedRetry));
        using var otherBuy = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 2m, orderType = "market"
        });
        Assert.Equal(HttpStatusCode.OK, otherBuy.StatusCode);
        using var sell = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "SELL", symbol = "AAPL:NYSE", quantity = 2m, orderType = "market"
        });
        Assert.Equal((HttpStatusCode)422, sell.StatusCode);
        Assert.Equal("insufficient_holdings", await ErrorCodeAsync(sell));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var holdings = await context.Holdings.OrderBy(row => row.Symbol).ToListAsync();
        Assert.Equal(new[] { "AAPL:NASDAQ", "AAPL:NYSE" }, holdings.Select(row => row.Symbol));
        Assert.Equal(new[] { 2m, 1m }, holdings.Select(row => row.Quantity));
        Assert.Equal(2, await context.Transactions.CountAsync());
    }

    [Fact]
    public async Task Authenticated_buy_returns_execution_and_updated_cash()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "buy-api@example.com");
        var orderId = Guid.NewGuid();

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId,
            side = "BUY",
            symbol = " aapl ",
            quantity = 2m,
            orderType = "market"
        });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal(orderId, body.RootElement.GetProperty("orderId").GetGuid());
        Assert.Equal("BUY", body.RootElement.GetProperty("side").GetString());
        Assert.Equal("AAPL:NASDAQ", body.RootElement.GetProperty("symbol").GetString());
        Assert.Equal(2m, decimal.Parse(body.RootElement.GetProperty("quantity").GetString()!, System.Globalization.CultureInfo.InvariantCulture));
        var executionPrice = decimal.Parse(body.RootElement.GetProperty("executionPrice").GetString()!, System.Globalization.CultureInfo.InvariantCulture);
        Assert.True(executionPrice > 0m);
        Assert.Equal(decimal.Round(100_000m - 2m * executionPrice, 4),
            decimal.Parse(body.RootElement.GetProperty("cashBalance").GetString()!, System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal(2m, decimal.Parse(body.RootElement.GetProperty("holdingQuantity").GetString()!, System.Globalization.CultureInfo.InvariantCulture));
    }

    [Fact]
    public async Task Authenticated_sell_returns_execution_and_updated_holding()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "sell-api@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL:NASDAQ", 3m, 150m);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(),
            side = "SELL",
            symbol = "AAPL",
            quantity = 1m,
            orderType = "market"
        });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal("SELL", body.RootElement.GetProperty("side").GetString());
        Assert.Equal(2m, decimal.Parse(body.RootElement.GetProperty("holdingQuantity").GetString()!, System.Globalization.CultureInfo.InvariantCulture));
        Assert.True(decimal.Parse(body.RootElement.GetProperty("cashBalance").GetString()!, System.Globalization.CultureInfo.InvariantCulture) > 100_000m);
    }

    [Fact]
    public async Task Insufficient_cash_is_returned_as_a_controlled_error()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "cash-api@example.com");
        await SetCashAsync(fixture, account.Id, 100m);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(),
            side = "BUY",
            symbol = "AAPL",
            quantity = 10m,
            orderType = "market"
        });

        Assert.Equal((HttpStatusCode)422, response.StatusCode);
        Assert.Equal("insufficient_cash", await ErrorCodeAsync(response));
    }

    [Fact]
    public async Task Trade_endpoint_requires_authentication()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();

        using var response = await PostTradeAsync(fixture.Client, null, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 1m, orderType = "market"
        });

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal("unauthorized", await ErrorCodeAsync(response));
    }

    [Fact]
    public async Task Limit_buy_is_rejected_until_the_quote_reaches_the_limit()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "limit-api@example.com");

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 1m,
            orderType = "limit", limitPrice = 200m
        });

        Assert.Equal((HttpStatusCode)422, response.StatusCode);
        Assert.Equal("limit_not_reached", await ErrorCodeAsync(response));
    }

    [Fact]
    public async Task Limit_buy_executes_at_the_current_quote_when_the_limit_is_reached()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "limit-execution-api@example.com");

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 1m,
            orderType = "limit", limitPrice = 210m
        });

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        Assert.Equal(204.5m, decimal.Parse(body.RootElement.GetProperty("executionPrice").GetString()!, System.Globalization.CultureInfo.InvariantCulture));
    }

    [Fact]
    public async Task Limit_sell_is_rejected_when_the_quote_is_below_the_limit()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "limit-sell-api@example.com");
        await SeedHoldingAsync(fixture, account.Id, "AAPL:NASDAQ", 1m, 150m);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "SELL", symbol = "AAPL", quantity = 1m,
            orderType = "limit", limitPrice = 210m
        });

        Assert.Equal((HttpStatusCode)422, response.StatusCode);
        Assert.Equal("limit_not_reached", await ErrorCodeAsync(response));
    }

    [Fact]
    public async Task Repeating_an_order_returns_the_committed_result_without_a_second_execution()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "retry-api@example.com");
        var orderId = Guid.NewGuid();
        var payload = new
        {
            orderId, side = "BUY", symbol = "AAPL", quantity = 1m, orderType = "market"
        };

        using var firstResponse = await PostTradeAsync(fixture.Client, account.Token, payload);
        using var firstBody = JsonDocument.Parse(await firstResponse.Content.ReadAsStringAsync());
        using var retryResponse = await PostTradeAsync(fixture.Client, account.Token, payload);
        using var retryBody = JsonDocument.Parse(await retryResponse.Content.ReadAsStringAsync());

        Assert.Equal(HttpStatusCode.OK, retryResponse.StatusCode);
        Assert.Equal(firstBody.RootElement.GetProperty("transactionId").GetGuid(),
            retryBody.RootElement.GetProperty("transactionId").GetGuid());
        Assert.Equal(decimal.Parse(firstBody.RootElement.GetProperty("cashBalance").GetString()!, System.Globalization.CultureInfo.InvariantCulture),
            decimal.Parse(retryBody.RootElement.GetProperty("cashBalance").GetString()!, System.Globalization.CultureInfo.InvariantCulture));

        using var changedTermsResponse = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId, side = "BUY", symbol = "AAPL", quantity = 1m,
            orderType = "limit", limitPrice = 210m
        });
        Assert.Equal(HttpStatusCode.Conflict, changedTermsResponse.StatusCode);
        Assert.Equal("duplicate_order", await ErrorCodeAsync(changedTermsResponse));
    }

    [Fact]
    public async Task Oversized_quantity_is_rejected_before_execution()
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "bounds-api@example.com");

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL",
            quantity = 100_000_000_000m, orderType = "market"
        });

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
    }

    [Fact]
    public async Task Quote_currency_must_match_the_portfolio_currency()
    {
        await using var fixture = await TradingApiFixture.CreateAsync(new CurrencyMarketDataProvider("CAD"));
        var account = await CreateSignedInAccountAsync(fixture, "currency-api@example.com");

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side = "BUY", symbol = "AAPL", quantity = 1m, orderType = "market"
        });

        Assert.Equal((HttpStatusCode)422, response.StatusCode);
        Assert.Equal("currency_mismatch", await ErrorCodeAsync(response));
    }

    [Theory]
    [InlineData("BUY")]
    [InlineData("SELL")]
    public async Task Post_trade_capacity_overflow_returns_a_controlled_error_without_changes(string side)
    {
        await using var fixture = await TradingApiFixture.CreateAsync();
        var account = await CreateSignedInAccountAsync(fixture, "capacity-api@example.com");
        var cash = side == "SELL" ? 999_999_999_999_998.9999m : 100_000m;
        var heldQuantity = side == "BUY" ? 99_999_999_998.99999999m : 1m;
        await SetCashAsync(fixture, account.Id, cash);
        await SeedHoldingAsync(fixture, account.Id, "AAPL:NASDAQ", heldQuantity, 150m);

        using var response = await PostTradeAsync(fixture.Client, account.Token, new
        {
            orderId = Guid.NewGuid(), side, symbol = "AAPL", quantity = side == "BUY" ? 2m : 1m,
            orderType = "market"
        });

        Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        Assert.Equal("invalid_order", await ErrorCodeAsync(response));
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        Assert.Equal(cash, await context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        var holding = await context.Holdings.SingleAsync();
        Assert.Equal(heldQuantity, holding.Quantity);
        Assert.Equal(150m, holding.AverageCost);
        Assert.Empty(await context.Transactions.ToListAsync());
    }

    private static async Task<(Guid Id, string Token)> CreateSignedInAccountAsync(
        TradingApiFixture fixture, string email)
    {
        using var registration = await fixture.Client.PostAsync("/api/auth/register", Json(new
        {
            displayName = "Trading API User", email, password = "correct horse battery staple"
        }));
        Assert.Equal(HttpStatusCode.Created, registration.StatusCode);
        using var registrationBody = JsonDocument.Parse(await registration.Content.ReadAsStringAsync());
        var id = registrationBody.RootElement.GetProperty("id").GetGuid();

        using var login = await fixture.Client.PostAsync("/api/auth/login", Json(new
        {
            email, password = "correct horse battery staple"
        }));
        Assert.Equal(HttpStatusCode.OK, login.StatusCode);
        using var loginBody = JsonDocument.Parse(await login.Content.ReadAsStringAsync());
        return (id, loginBody.RootElement.GetProperty("accessToken").GetString()!);
    }

    private static async Task SeedHoldingAsync(TradingApiFixture fixture, Guid userId,
        string symbol, decimal quantity, decimal averageCost)
    {
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var portfolio = await context.Portfolios.SingleAsync(row => row.UserId == userId);
        context.Holdings.Add(new Holding
        {
            Id = Guid.NewGuid(), PortfolioId = portfolio.Id, Symbol = symbol,
            Quantity = quantity, AverageCost = averageCost, UpdatedAtUtc = DateTime.UtcNow
        });
        await context.SaveChangesAsync();
    }

    private static async Task<Guid> SeedLegacyTransactionAsync(TradingApiFixture fixture, Guid userId)
    {
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var portfolioId = await context.Portfolios.Where(row => row.UserId == userId).Select(row => row.Id).SingleAsync();
        var orderId = Guid.NewGuid();
        context.Transactions.Add(new Transaction
        {
            Id = Guid.NewGuid(), PortfolioId = portfolioId, OrderId = orderId,
            Side = "BUY", Symbol = "AAPL", Quantity = 3m, ExecutionPrice = 150m,
            TotalAmount = 450m, ExecutedAtUtc = DateTime.UtcNow
        });
        await context.SaveChangesAsync();
        return orderId;
    }

    private static async Task SetCashAsync(TradingApiFixture fixture, Guid userId, decimal cash)
    {
        using var scope = fixture.CreateScope();
        var context = scope.ServiceProvider.GetRequiredService<StockLabDbContext>();
        var portfolio = await context.Portfolios.SingleAsync(row => row.UserId == userId);
        portfolio.CashBalance = cash;
        await context.SaveChangesAsync();
    }

    private static async Task<HttpResponseMessage> PostTradeAsync(HttpClient client, string? token, object payload)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, "/api/portfolio/trades")
        {
            Content = Json(payload)
        };
        if (token is not null)
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return await client.SendAsync(request);
    }

    private static StringContent Json(object value) =>
        new(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json");

    private static async Task<string> ErrorCodeAsync(HttpResponseMessage response)
    {
        using var body = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return body.RootElement.GetProperty("error").GetString()!;
    }

    private sealed class TradingApiFixture(
        SqliteConnection connection,
        WebApplicationFactory<Program> application,
        HttpClient client) : IAsyncDisposable
    {
        public HttpClient Client { get; } = client;
        public IServiceScope CreateScope() => application.Services.CreateScope();

        public static async Task<TradingApiFixture> CreateAsync(IMarketDataProvider? marketDataProvider = null,
            bool allowHistoricalSimulation = true)
        {
            var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync();
            var options = new DbContextOptionsBuilder<StockLabDbContext>()
                .UseSqlite(connection).Options;
            var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
            {
                builder.ConfigureAppConfiguration((_, configuration) => configuration.AddInMemoryCollection(
                    new Dictionary<string, string?>
                    {
                        ["ConnectionStrings:StockLab"] = "Server=localhost;Database=TradingTestsNeverUsed;Integrated Security=true;TrustServerCertificate=true",
                        ["Jwt:Issuer"] = TestIssuer,
                        ["Jwt:Audience"] = TestAudience,
                        ["Jwt:SigningKey"] = TestSigningKey,
                        ["MarketData:Provider"] = "Mock",
                        ["MarketData:AllowSimulatedData"] = allowHistoricalSimulation.ToString()
                    }));
                builder.ConfigureTestServices(services =>
                {
                    services.AddDataProtection().UseEphemeralDataProtectionProvider();
                    services.AddLogging(logging => logging.ClearProviders());
                    services.RemoveAll<DbContextOptions<StockLabDbContext>>();
                    services.RemoveAll<DbContextOptions>();
                    services.RemoveAll<StockLabDbContext>();
                    services.RemoveAll<IDbContextFactory<StockLabDbContext>>();
                    services.RemoveAll<IMarketDataProvider>();
                    services.AddSingleton(options);
                    services.AddScoped<StockLabDbContext, SqliteTradingDbContext>();
                    services.AddSingleton<IDbContextFactory<StockLabDbContext>>(
                        new SqliteContextFactory(options));
                    services.AddSingleton<IMarketDataProvider>(marketDataProvider ?? new MockMarketDataProvider());
                });
            });
            try
            {
                var client = application.CreateClient();
                using var scope = application.Services.CreateScope();
                await scope.ServiceProvider.GetRequiredService<StockLabDbContext>().Database.EnsureCreatedAsync();
                return new TradingApiFixture(connection, application, client);
            }
            catch
            {
                await application.DisposeAsync();
                await connection.DisposeAsync();
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            await application.DisposeAsync();
            await connection.DisposeAsync();
        }
    }

    private sealed class SqliteTradingDbContext(DbContextOptions<StockLabDbContext> options)
        : StockLabDbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            base.OnModelCreating(modelBuilder);
            modelBuilder.Entity<User>().Property(user => user.Version).ValueGeneratedNever();
            modelBuilder.Entity<Portfolio>().Property(portfolio => portfolio.Version).ValueGeneratedNever();
            // Keep the SQL Server decimal boundary values exact in this SQLite fixture.
            modelBuilder.Entity<Portfolio>().Property(portfolio => portfolio.CashBalance).HasColumnType("TEXT");
            modelBuilder.Entity<Holding>().Property(holding => holding.AverageCost).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().Property(transaction => transaction.Quantity).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().Property(transaction => transaction.ExecutionPrice).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().Property(transaction => transaction.LimitPrice).HasColumnType("TEXT");
            modelBuilder.Entity<Holding>().Property(holding => holding.Quantity).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().Property(transaction => transaction.TotalAmount).HasColumnType("TEXT");
        }
    }

    private sealed class SqliteContextFactory(DbContextOptions<StockLabDbContext> options)
        : IDbContextFactory<StockLabDbContext>
    {
        public StockLabDbContext CreateDbContext() => new SqliteTradingDbContext(options);
    }

    private sealed class CurrencyMarketDataProvider(string currency) : IMarketDataProvider
    {
        private readonly MockMarketDataProvider inner = new();

        public async Task<StockQuote?> GetQuoteAsync(string symbol, CancellationToken cancellationToken = default)
        {
            var quote = await inner.GetQuoteAsync(symbol, cancellationToken);
            return quote is null ? null : quote with { Currency = currency };
        }

        public Task<IReadOnlyList<StockSearchResult>> SearchStocksAsync(
            string query, CancellationToken cancellationToken = default) =>
            inner.SearchStocksAsync(query, cancellationToken);

        public Task<StockHistory?> GetHistoryAsync(
            StockHistoryRequest request, CancellationToken cancellationToken = default) =>
            inner.GetHistoryAsync(request, cancellationToken);
    }
}
