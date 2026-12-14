using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.DTOs.Trading;
using StockLab.Application.Exceptions;
using StockLab.Application.Trading;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.MarketData;
using StockLab.Infrastructure.Persistence;
using StockLab.Infrastructure.Trading;

namespace StockLab.UnitTests.Trading;

public sealed class PaperTradingEngineTests
{
    [Theory]
    [InlineData("1.2345", "1", "0.5")]
    [InlineData("1.2345", "0.5", "1")]
    [InlineData("0.0001", "1", "0.5")]
    [InlineData("0.0001", "0.00000003", "0.00000001")]
    [InlineData("204.5", "0.12345678", "0.06172839")]
    public async Task Fractional_orders_conserve_cash_and_position_value_at_constant_price(
        string priceText, string buySizeText, string sellSizeText)
    {
        var price = decimal.Parse(priceText, CultureInfo.InvariantCulture);
        var buySize = decimal.Parse(buySizeText, CultureInfo.InvariantCulture);
        var sellSize = decimal.Parse(sellSizeText, CultureInfo.InvariantCulture);
        var quantity = Math.Max(buySize, sellSize);
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 100m);
        var engine = fixture.CreateEngine();

        foreach (var side in new[] { "BUY", "SELL" })
        {
            var size = side == "BUY" ? buySize : sellSize;
            for (var remaining = quantity; remaining > 0; remaining -= size)
            {
                var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
                    CreateOrder(Guid.NewGuid(), side, "AAPL:NASDAQ", Math.Min(size, remaining), price));
                Assert.Equal(100m, result.CashBalance + result.HoldingQuantity * price);
                var portfolio = await fixture.Context.Portfolios.AsNoTracking().Include(row => row.Holdings).SingleAsync();
                Assert.Equal(100m, portfolio.CashBalance + portfolio.Holdings.Sum(row => row.Quantity * price));
            }
        }

        Assert.Empty(await fixture.Context.Holdings.AsNoTracking().ToListAsync());
        var transactions = await fixture.Context.Transactions.AsNoTracking().ToListAsync();
        Assert.Equal(transactions.Where(row => row.Side == "BUY").Sum(row => row.TotalAmount),
            transactions.Where(row => row.Side == "SELL").Sum(row => row.TotalAmount));
    }

    [Theory]
    [InlineData("0.5", "1.2345", "0.61725", "99.38275")]
    [InlineData("0.12345678", "1.2345", "0.152407394910", "99.847592605090")]
    [InlineData("0.00000001", "0.0001", "0.000000000001", "99.999999999999")]
    public async Task Fractional_trade_amounts_persist_and_replay_without_rounding_or_a_second_debit(
        string quantityText, string priceText, string amountText, string balanceText)
    {
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 100m);
        var request = CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ",
            decimal.Parse(quantityText, CultureInfo.InvariantCulture), decimal.Parse(priceText, CultureInfo.InvariantCulture));
        var engine = fixture.CreateEngine();
        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        var replay = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request with { Quote = request.Quote with { Price = 2m } });
        var stored = Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        var expectedAmount = decimal.Parse(amountText, CultureInfo.InvariantCulture);
        var expectedBalance = decimal.Parse(balanceText, CultureInfo.InvariantCulture);

        Assert.Equal(expectedAmount, result.TotalAmount);
        Assert.Equal(expectedAmount, stored.TotalAmount);
        var message = await fixture.Context.DomainEventOutbox.SingleAsync();
        Assert.Equal(stored.Id, message.EventId);
        Assert.Equal("TradeExecuted", message.EventType);
        using var envelope = System.Text.Json.JsonDocument.Parse(message.Body);
        var root = envelope.RootElement;
        Assert.Equal(1, root.GetProperty("schemaVersion").GetInt32());
        Assert.Equal(stored.Id, root.GetProperty("eventId").GetGuid());
        Assert.Equal(DateTimeKind.Utc, root.GetProperty("occurredAtUtc").GetDateTime().Kind);
        Assert.Equal(expectedAmount, root.GetProperty("data").GetProperty("totalAmount").GetDecimal());
        Assert.Equal(expectedAmount, replay.TotalAmount);
        Assert.Equal(expectedBalance, result.CashBalance);
        Assert.Equal(expectedBalance, replay.CashBalance);
        Assert.Equal(expectedBalance, await fixture.Context.Portfolios.AsNoTracking().Select(row => row.CashBalance).SingleAsync());
        Assert.Equal(result.TransactionId, replay.TransactionId);
    }

    [Fact]
    public async Task Buy_rejects_an_exact_cost_above_cash_even_if_four_decimal_rounding_would_fit()
    {
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 0.0001m);
        var error = await Assert.ThrowsAsync<PaperTradingException>(() => fixture.CreateEngine().ExecuteAsync(
            fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ", 0.00000051m, 200m)));
        Assert.Equal(PaperTradingFailure.InsufficientCash, error.Category);
        Assert.False(await fixture.Context.DomainEventOutbox.AnyAsync());
        Assert.Empty(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        Assert.Empty(await fixture.Context.Holdings.AsNoTracking().ToListAsync());
        Assert.Equal(0.0001m, await fixture.Context.Portfolios.AsNoTracking().Select(row => row.CashBalance).SingleAsync());
    }

    [Fact]
    public async Task Sell_rejects_exact_proceeds_above_the_cash_limit_before_mutating_the_position()
    {
        const decimal cash = 999_999_999_999_999.9998m;
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: cash);
        await fixture.AddHoldingAsync("AAPL:NASDAQ", 1m, 1000m);
        var error = await Assert.ThrowsAsync<PaperTradingException>(() => fixture.CreateEngine().ExecuteAsync(
            fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "SELL", "AAPL:NASDAQ", 0.00000011m, 1000m)));
        Assert.Equal(PaperTradingFailure.InvalidOrder, error.Category);
        Assert.Empty(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        Assert.Equal(1m, (await fixture.Context.Holdings.AsNoTracking().SingleAsync()).Quantity);
        Assert.Equal(cash, await fixture.Context.Portfolios.AsNoTracking().Select(row => row.CashBalance).SingleAsync());
    }

    [Fact]
    public async Task Retry_reads_matching_transaction_and_position_after_concurrent_reconciliation()
    {
        var interceptor = new ConcurrentOrderLookupInterceptor
        {
            MatchesCommand = sql => sql.Contains("\"Holdings\"", StringComparison.Ordinal)
        };
        await using var fixture = await TradingFixture.CreateAsync(lookupInterceptor: interceptor);
        await fixture.AddHoldingAsync("AAPL", 3m, 150m);
        var orderId = await fixture.AddLegacyTransactionAsync();
        // The committed order was read using its old symbol just before another order
        // reconciled the position. The response must not pair that stale key with new holdings.
        interceptor.BeforeLookup = async (context, cancellationToken) =>
        {
            await context.Database.ExecuteSqlInterpolatedAsync($"""
                UPDATE Holdings SET Symbol = {"AAPL:NASDAQ"} WHERE PortfolioId = {fixture.PortfolioId}
                """, cancellationToken);
            await context.Database.ExecuteSqlInterpolatedAsync($"""
                UPDATE Transactions SET Symbol = {"AAPL:NASDAQ"}, RequestedSymbol = {"AAPL"}
                WHERE PortfolioId = {fixture.PortfolioId}
                """, cancellationToken);
        };
        var result = await fixture.CreateEngine().GetExistingAsync(fixture.UserId, fixture.PortfolioId, orderId);
        Assert.NotNull(result);
        Assert.Equal("AAPL:NASDAQ", result.Symbol);
        Assert.Equal("AAPL", result.RequestedSymbol);
        Assert.Equal(3m, result.HoldingQuantity);
        Assert.Equal(150m, result.AverageCost);
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task Legacy_reconciliation_rolls_back_when_commit_fails(bool hasCanonicalPosition, bool cancelled)
    {
        var commitInterceptor = new CommitFailureInterceptor();
        await using var fixture = await TradingFixture.CreateAsync(commitInterceptor: commitInterceptor);
        await fixture.AddHoldingAsync("AAPL", 3m, 150m);
        if (hasCanonicalPosition)
            await fixture.AddHoldingAsync("AAPL:NASDAQ", 2m, 250m);
        var oldOrderId = await fixture.AddLegacyTransactionAsync();
        using var cancellation = new CancellationTokenSource();
        Exception failure = cancelled
            ? new OperationCanceledException(cancellation.Token)
            : new InvalidOperationException("Simulated commit failure after legacy reconciliation.");
        commitInterceptor.BeforeCommit = () =>
        {
            if (cancelled) cancellation.Cancel();
            throw failure;
        };
        var engine = fixture.CreateEngine();
        var request = CreateOrder(Guid.NewGuid(), "SELL", "AAPL:NASDAQ", 1m, 200m);
        var error = await Record.ExceptionAsync(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, request, cancellation.Token));
        Assert.Same(failure, error);

        var holdings = await fixture.Context.Holdings.AsNoTracking().OrderBy(row => row.Symbol).ToListAsync();
        Assert.Equal(hasCanonicalPosition ? 2 : 1, holdings.Count);
        Assert.Equal("AAPL", holdings[0].Symbol);
        Assert.Equal(3m, holdings[0].Quantity);
        Assert.Equal(150m, holdings[0].AverageCost);
        if (hasCanonicalPosition)
        {
            Assert.Equal("AAPL:NASDAQ", holdings[1].Symbol);
            Assert.Equal(2m, holdings[1].Quantity);
            Assert.Equal(250m, holdings[1].AverageCost);
        }
        var previous = Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        Assert.Equal(oldOrderId, previous.OrderId);
        Assert.Equal("AAPL", previous.Symbol);
        Assert.Null(previous.RequestedSymbol);
        Assert.Equal(100_000m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());

        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        Assert.Equal(hasCanonicalPosition ? 4m : 2m, result.HoldingQuantity);
        Assert.Equal(hasCanonicalPosition ? 190m : 150m, result.AverageCost);
        Assert.Equal(100_200m, result.CashBalance);
        Assert.Single(await fixture.Context.Holdings.AsNoTracking().ToListAsync());
        var oldReplay = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(oldOrderId, "BUY", "AAPL", 3m, 150m));
        Assert.Equal(result.HoldingQuantity, oldReplay.HoldingQuantity);
        Assert.Equal(result.CashBalance, oldReplay.CashBalance);
        Assert.Equal(2, await fixture.Context.Transactions.CountAsync());
    }

    [Theory]
    [InlineData("insufficient_cash")]
    [InlineData("insufficient_holdings")]
    [InlineData("merged_quantity_overflow")]
    public async Task Legacy_reconciliation_rejections_preserve_positions_and_history(string scenario)
    {
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 100m);
        var legacyQuantity = scenario == "merged_quantity_overflow" ? 99_999_999_999m : 3m;
        await fixture.AddHoldingAsync("AAPL", legacyQuantity, 150m);
        await fixture.AddHoldingAsync("AAPL:NASDAQ", 2m, 250m);
        var oldOrderId = await fixture.AddLegacyTransactionAsync();
        var request = CreateOrder(Guid.NewGuid(),
            scenario == "insufficient_holdings" ? "SELL" : "BUY", "AAPL:NASDAQ",
            scenario == "insufficient_holdings" ? 6m : 1m, 200m);
        var error = await Assert.ThrowsAsync<PaperTradingException>(() => fixture.CreateEngine()
            .ExecuteAsync(fixture.UserId, fixture.PortfolioId, request));
        Assert.Equal(scenario switch
        {
            "insufficient_cash" => PaperTradingFailure.InsufficientCash,
            "insufficient_holdings" => PaperTradingFailure.InsufficientHoldings,
            _ => PaperTradingFailure.InvalidOrder
        }, error.Category);
        var holdings = await fixture.Context.Holdings.AsNoTracking().OrderBy(row => row.Symbol).ToListAsync();
        Assert.Equal(new[] { "AAPL", "AAPL:NASDAQ" }, holdings.Select(row => row.Symbol));
        Assert.Equal(new[] { legacyQuantity, 2m }, holdings.Select(row => row.Quantity));
        Assert.Equal(new[] { 150m, 250m }, holdings.Select(row => row.AverageCost));
        Assert.Equal(100m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        var previous = Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        Assert.Equal(oldOrderId, previous.OrderId);
        Assert.Equal("AAPL", previous.Symbol);
        Assert.Null(previous.RequestedSymbol);
    }

    [Theory]
    [InlineData("0.99999999", false)]
    [InlineData("1", false)]
    [InlineData("1.00000001", true)]
    public async Task Buy_checks_resulting_holding_quantity_before_saving(string quantityText, bool exceedsLimit)
    {
        const decimal maxQuantity = 99_999_999_999.99999999m;
        var quantity = decimal.Parse(quantityText, CultureInfo.InvariantCulture);
        await using var fixture = await TradingFixture.CreateAsync();
        await fixture.AddHoldingAsync("AAPL", maxQuantity - 1m, 100m);
        var engine = fixture.CreateEngine();
        var request = CreateOrder(Guid.NewGuid(), "BUY", "AAPL", quantity, 100m);
        var saveAttempted = false;
        fixture.ContextFactory.ConfigureNextContext = context => context.BeforeSave = () => saveAttempted = true;

        if (exceedsLimit)
        {
            var error = await Assert.ThrowsAsync<PaperTradingException>(() =>
                engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request));
            Assert.Equal(PaperTradingFailure.InvalidOrder, error.Category);
            Assert.False(saveAttempted);
            Assert.Equal(100_000m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
            var unchangedHolding = await fixture.Context.Holdings.AsNoTracking().SingleAsync();
            Assert.Equal(maxQuantity - 1m, unchangedHolding.Quantity);
            Assert.Equal(100m, unchangedHolding.AverageCost);
            Assert.Equal(TradingFixture.FixedUtcNow, unchangedHolding.UpdatedAtUtc);
            Assert.Empty(await fixture.Context.Transactions.ToListAsync());

            // A rejected order must leave the same engine and order ID usable.
            request = request with { Quantity = 1m };
        }

        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        var retry = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        Assert.Equal(maxQuantity - 1m + request.Quantity, result.HoldingQuantity);
        Assert.Equal(100_000m - result.TotalAmount, result.CashBalance);
        Assert.Equal(result.TransactionId, retry.TransactionId);
        var persistedHolding = await fixture.Context.Holdings.AsNoTracking().SingleAsync();
        Assert.Equal(result.HoldingQuantity, persistedHolding.Quantity);
        Assert.Equal(100m, persistedHolding.AverageCost);
        Assert.Equal(result.CashBalance, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Single(await fixture.Context.Transactions.ToListAsync());
    }

    [Theory]
    [InlineData("0.9999", false)]
    [InlineData("1", false)]
    [InlineData("1.0001", true)]
    public async Task Sell_checks_resulting_cash_before_saving(string priceText, bool exceedsLimit)
    {
        const decimal maxMoney = 999_999_999_999_999.9999m;
        var price = decimal.Parse(priceText, CultureInfo.InvariantCulture);
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: maxMoney - 1m);
        await fixture.AddHoldingAsync("AAPL", 2m, 100m);
        var engine = fixture.CreateEngine();
        var request = CreateOrder(Guid.NewGuid(), "SELL", "AAPL", 1m, price);
        var saveAttempted = false;
        fixture.ContextFactory.ConfigureNextContext = context => context.BeforeSave = () => saveAttempted = true;

        if (exceedsLimit)
        {
            var error = await Assert.ThrowsAsync<PaperTradingException>(() =>
                engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request));
            Assert.Equal(PaperTradingFailure.InvalidOrder, error.Category);
            Assert.False(saveAttempted);
            Assert.Equal(maxMoney - 1m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
            var unchangedHolding = await fixture.Context.Holdings.AsNoTracking().SingleAsync();
            Assert.Equal(2m, unchangedHolding.Quantity);
            Assert.Equal(100m, unchangedHolding.AverageCost);
            Assert.Equal(TradingFixture.FixedUtcNow, unchangedHolding.UpdatedAtUtc);
            Assert.Empty(await fixture.Context.Transactions.ToListAsync());
            request = request with { Quote = request.Quote with { Price = 1m } };
        }

        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        var retry = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        Assert.Equal(maxMoney - 1m + request.Quote.Price, result.CashBalance);
        Assert.Equal(1m, result.HoldingQuantity);
        Assert.Equal(result.TransactionId, retry.TransactionId);
        Assert.Equal(result.CashBalance, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Equal(1m, await fixture.Context.Holdings.Select(row => row.Quantity).SingleAsync());
        Assert.Single(await fixture.Context.Transactions.ToListAsync());
    }

    [Fact]
    public async Task Buy_decreases_cash_adds_holding_and_records_transaction()
    {
        await using var fixture = await TradingFixture.CreateAsync();
        var engine = fixture.CreateEngine();

        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", " aapl ", 10m, 125m));

        Assert.Equal("BUY", result.Side);
        Assert.Equal("AAPL", result.Symbol);
        Assert.Equal(1_250m, result.TotalAmount);
        Assert.Equal(98_750m, result.CashBalance);
        Assert.Equal(10m, result.HoldingQuantity);
        Assert.Equal(125m, result.AverageCost!.Value);

        var portfolio = await fixture.Context.Portfolios.AsNoTracking()
            .Include(row => row.Holdings)
            .SingleAsync(row => row.Id == fixture.PortfolioId);
        Assert.Equal(98_750m, portfolio.CashBalance);
        Assert.Single(portfolio.Holdings);
        Assert.Equal(1, await fixture.Context.Transactions.CountAsync());
    }

    [Fact]
    public async Task Buy_rejects_an_order_that_exceeds_cash_without_persisting_changes()
    {
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 1_000m);
        var engine = fixture.CreateEngine();

        var error = await Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 11m, 100m)));

        Assert.Equal(PaperTradingFailure.InsufficientCash, error.Category);
        var portfolio = await fixture.Context.Portfolios.AsNoTracking()
            .SingleAsync(row => row.Id == fixture.PortfolioId);
        Assert.Equal(1_000m, portfolio.CashBalance);
        Assert.Equal(0, await fixture.Context.Holdings.CountAsync());
        Assert.Equal(0, await fixture.Context.Transactions.CountAsync());
    }

    [Fact]
    public async Task Sell_increases_cash_and_removes_a_fully_sold_holding()
    {
        await using var fixture = await TradingFixture.CreateAsync();
        await fixture.AddHoldingAsync("MSFT", 10m, 200m);
        var engine = fixture.CreateEngine();

        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "SELL", "MSFT", 10m, 240m));

        Assert.Equal("SELL", result.Side);
        Assert.Equal(102_400m, result.CashBalance);
        Assert.Equal(0m, result.HoldingQuantity);
        Assert.Null(result.AverageCost);
        Assert.Equal(0, await fixture.Context.Holdings.CountAsync());
        Assert.Equal(1, await fixture.Context.Transactions.CountAsync());
    }

    [Fact]
    public async Task Sell_rejects_a_quantity_above_the_current_holding()
    {
        await using var fixture = await TradingFixture.CreateAsync();
        await fixture.AddHoldingAsync("NVDA", 2m, 100m);
        var engine = fixture.CreateEngine();

        var error = await Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, CreateOrder(Guid.NewGuid(), "SELL", "NVDA", 2.01m, 110m)));

        Assert.Equal(PaperTradingFailure.InsufficientHoldings, error.Category);
        var holding = await fixture.Context.Holdings.AsNoTracking().SingleAsync();
        Assert.Equal(2m, holding.Quantity);
        Assert.Equal(100_000m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Equal(0, await fixture.Context.Transactions.CountAsync());
    }

    [Fact]
    public async Task Multiple_buys_update_the_weighted_average_cost()
    {
        await using var fixture = await TradingFixture.CreateAsync(initialCapital: 2_000m);
        var engine = fixture.CreateEngine();

        await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 10m, 100m));
        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 5m, 130m));

        Assert.Equal(15m, result.HoldingQuantity);
        Assert.Equal(110m, result.AverageCost!.Value);
        Assert.Equal(350m, result.CashBalance);

        var holding = await fixture.Context.Holdings.AsNoTracking().SingleAsync();
        Assert.Equal(15m, holding.Quantity);
        Assert.Equal(110m, holding.AverageCost);
    }

    [Fact]
    public async Task Repeating_the_same_order_is_idempotent_but_a_changed_retry_is_rejected()
    {
        await using var fixture = await TradingFixture.CreateAsync();
        var engine = fixture.CreateEngine();
        var orderId = Guid.NewGuid();
        var request = CreateOrder(orderId, "BUY", "AAPL", 2m, 100m);

        var first = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        var retry = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        var priceChangedRetry = await engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, request with { Quote = request.Quote with { Price = 110m } });

        Assert.Equal(first.TransactionId, retry.TransactionId);
        Assert.Equal(first.TransactionId, priceChangedRetry.TransactionId);
        Assert.Equal(99_800m, retry.CashBalance);
        Assert.Equal(first.ExecutionPrice, priceChangedRetry.ExecutionPrice);
        Assert.Equal(1, await fixture.Context.Transactions.CountAsync());

        var error = await Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, request with { Quantity = 3m }));
        Assert.Equal(PaperTradingFailure.DuplicateOrder, error.Category);
    }

    [Theory]
    [InlineData("BUY", 0, 99_800, 2, 100)]
    [InlineData("BUY", 2, 99_800, 4, 90)]
    [InlineData("SELL", 4, 100_200, 2, 80)]
    [InlineData("SELL", 2, 100_200, 0, null)]
    public async Task Duplicate_committed_during_lookup_returns_fresh_cash_and_holdings(
        string side, int initialQuantity, int expectedCash, int expectedQuantity, int? expectedAverageCost)
    {
        var lookupInterceptor = new ConcurrentOrderLookupInterceptor();
        await using var fixture = await TradingFixture.CreateAsync(lookupInterceptor: lookupInterceptor);
        if (initialQuantity > 0)
        {
            await fixture.AddHoldingAsync("AAPL", initialQuantity, 80m);
        }

        var orderId = Guid.NewGuid();
        var transactionId = Guid.NewGuid();
        var now = TradingFixture.FixedUtcNow;
        // SQLite serializes writers. Inject the winner's SQL changes at the lookup boundary
        // to model SQL Server READ COMMITTED without refreshing the retry's tracked entities.
        lookupInterceptor.BeforeLookup = async (context, cancellationToken) =>
        {
            await context.Database.ExecuteSqlInterpolatedAsync($"""
                UPDATE Portfolios SET CashBalance = {expectedCash} WHERE Id = {fixture.PortfolioId}
                """, cancellationToken);
            if (expectedQuantity == 0)
            {
                await context.Database.ExecuteSqlInterpolatedAsync($"""
                    DELETE FROM Holdings WHERE PortfolioId = {fixture.PortfolioId} AND Symbol = {"AAPL"}
                    """, cancellationToken);
            }
            else if (initialQuantity == 0)
            {
                await context.Database.ExecuteSqlInterpolatedAsync($"""
                    INSERT INTO Holdings (Id, PortfolioId, Symbol, Quantity, AverageCost, UpdatedAtUtc)
                    VALUES ({Guid.NewGuid()}, {fixture.PortfolioId}, {"AAPL"},
                            {expectedQuantity}, {expectedAverageCost}, {now})
                    """, cancellationToken);
            }
            else
            {
                await context.Database.ExecuteSqlInterpolatedAsync($"""
                    UPDATE Holdings SET Quantity = {expectedQuantity}, AverageCost = {expectedAverageCost},
                        UpdatedAtUtc = {now}
                    WHERE PortfolioId = {fixture.PortfolioId} AND Symbol = {"AAPL"}
                    """, cancellationToken);
            }

            await context.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO Transactions
                    (Id, PortfolioId, OrderId, Side, Symbol, Quantity, ExecutionPrice, TotalAmount, ExecutedAtUtc)
                VALUES ({transactionId}, {fixture.PortfolioId}, {orderId}, {side}, {"AAPL"},
                        {2m}, {100m}, {200m}, {now})
                """, cancellationToken);
        };

        var result = await fixture.CreateEngine().ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(orderId, side, " aapl ", 2m, 100m));

        Assert.Equal(transactionId, result.TransactionId);
        Assert.Equal((decimal)expectedCash, result.CashBalance);
        Assert.Equal((decimal)expectedQuantity, result.HoldingQuantity);
        Assert.Equal((decimal?)expectedAverageCost, result.AverageCost);
        Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync());

        var persistedPortfolio = await fixture.Context.Portfolios.AsNoTracking()
            .Include(row => row.Holdings).SingleAsync(row => row.Id == fixture.PortfolioId);
        Assert.Equal((decimal)expectedCash, persistedPortfolio.CashBalance);
        if (expectedQuantity == 0)
        {
            Assert.Empty(persistedPortfolio.Holdings);
        }
        else
        {
            var holding = Assert.Single(persistedPortfolio.Holdings);
            Assert.Equal((decimal)expectedQuantity, holding.Quantity);
            Assert.Equal((decimal)expectedAverageCost!.Value, holding.AverageCost);
        }
    }

    [Theory]
    [InlineData(SimulatedSaveFailure.Concurrency, false)]
    [InlineData(SimulatedSaveFailure.Update, false)]
    [InlineData(SimulatedSaveFailure.Concurrency, true)]
    [InlineData(SimulatedSaveFailure.Update, true)]
    public async Task Concurrent_duplicate_order_recovers_after_disposing_the_rolled_back_transaction(
        SimulatedSaveFailure saveFailure, bool changedPayload)
    {
        await using var fixture = await TradingFixture.CreateAsync();
        var orderId = Guid.NewGuid();
        var portfolio = await fixture.Context.Portfolios.SingleAsync(row => row.Id == fixture.PortfolioId);
        portfolio.CashBalance = 99_800m;
        fixture.Context.Holdings.Add(new Holding
        {
            Id = Guid.NewGuid(),
            PortfolioId = fixture.PortfolioId,
            Symbol = "AAPL",
            Quantity = 2m,
            AverageCost = 100m,
            UpdatedAtUtc = TradingFixture.FixedUtcNow
        });
        fixture.Context.Transactions.Add(new Transaction
        {
            Id = Guid.NewGuid(),
            PortfolioId = fixture.PortfolioId,
            OrderId = orderId,
            Side = "BUY",
            Symbol = "AAPL",
            Quantity = 2m,
            ExecutionPrice = 100m,
            TotalAmount = 200m,
            ExecutedAtUtc = TradingFixture.FixedUtcNow
        });
        await fixture.Context.SaveChangesAsync();

        fixture.ContextFactory.ConfigureNextContext = context =>
        {
            context.HideTransactions = true;
            context.SaveFailure = saveFailure;
        };
        var request = CreateOrder(orderId, "BUY", "AAPL", changedPayload ? 3m : 2m, 100m);
        if (changedPayload)
        {
            var error = await Assert.ThrowsAsync<PaperTradingException>(() => fixture.CreateEngine().ExecuteAsync(
                fixture.UserId, fixture.PortfolioId, request));
            Assert.Equal(PaperTradingFailure.DuplicateOrder, error.Category);
        }
        else
        {
            var result = await fixture.CreateEngine().ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
            Assert.Equal(orderId, result.OrderId);
            Assert.Equal(99_800m, result.CashBalance);
            Assert.Equal(2m, result.HoldingQuantity);
        }
        Assert.Equal(99_800m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Equal(2m, await fixture.Context.Holdings.Select(row => row.Quantity).SingleAsync());
        Assert.Single(await fixture.Context.Transactions.ToListAsync());
    }

    [Theory]
    [InlineData(SimulatedSaveFailure.Concurrency)]
    [InlineData(SimulatedSaveFailure.Update)]
    public async Task Failed_save_without_a_committed_duplicate_preserves_state_and_allows_the_next_order(
        SimulatedSaveFailure saveFailure)
    {
        await using var fixture = await TradingFixture.CreateAsync();
        await fixture.AddHoldingAsync("AAPL", 5m, 80m);
        fixture.ContextFactory.ConfigureNextContext = context => context.SaveFailure = saveFailure;
        var engine = fixture.CreateEngine();
        var failedOrder = CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 2m, 100m);

        var error = await Record.ExceptionAsync(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, failedOrder));

        if (saveFailure == SimulatedSaveFailure.Concurrency)
        {
            Assert.Equal(PaperTradingFailure.ConcurrencyConflict,
                Assert.IsType<PaperTradingException>(error).Category);
        }
        else
        {
            Assert.IsType<DbUpdateException>(error);
        }
        Assert.Equal(100_000m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Equal(5m, await fixture.Context.Holdings.Select(row => row.Quantity).SingleAsync());
        Assert.Empty(await fixture.Context.Transactions.ToListAsync());

        var nextOrder = failedOrder with { OrderId = Guid.NewGuid() };
        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, nextOrder);
        Assert.Equal(99_800m, result.CashBalance);
        Assert.Equal(7m, result.HoldingQuantity);
        Assert.Equal(nextOrder.OrderId, Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync()).OrderId);
    }

    [Theory]
    [InlineData("BUY", 0, true, true)]
    [InlineData("BUY", 0, true, false)]
    [InlineData("BUY", 4, true, true)]
    [InlineData("BUY", 4, true, false)]
    [InlineData("SELL", 4, true, true)]
    [InlineData("SELL", 4, true, false)]
    [InlineData("SELL", 2, true, true)]
    [InlineData("SELL", 2, true, false)]
    [InlineData("BUY", 0, false, true)]
    [InlineData("BUY", 0, false, false)]
    public async Task Failed_execution_does_not_leak_changes_into_the_next_order(
        string side, int initialQuantity, bool failDuringCommit, bool cancelExecution)
    {
        var commitInterceptor = new CommitFailureInterceptor();
        await using var fixture = await TradingFixture.CreateAsync(commitInterceptor: commitInterceptor);
        if (initialQuantity > 0)
        {
            await fixture.AddHoldingAsync("AAPL", initialQuantity, 80m);
        }

        var engine = fixture.CreateEngine();
        using var cancellation = new CancellationTokenSource();
        Exception failure = cancelExecution
            ? new OperationCanceledException(cancellation.Token)
            : new InvalidOperationException("Simulated execution failure.");
        void FailExecution()
        {
            if (cancelExecution)
            {
                cancellation.Cancel();
            }

            throw failure;
        }

        if (failDuringCommit)
        {
            // SaveChanges has already written to the real SQLite transaction at this boundary.
            commitInterceptor.BeforeCommit = FailExecution;
        }
        else
        {
            fixture.ContextFactory.ConfigureNextContext = context => context.BeforeSave = FailExecution;
        }

        var failedOrder = CreateOrder(Guid.NewGuid(), side, "AAPL", 2m, 100m);
        var error = await Record.ExceptionAsync(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, failedOrder, cancellation.Token));

        Assert.Same(failure, error);
        Assert.Null(fixture.Context.Database.CurrentTransaction);
        var rolledBackPortfolio = await fixture.Context.Portfolios.AsNoTracking()
            .Include(row => row.Holdings).SingleAsync();
        Assert.Equal(100_000m, rolledBackPortfolio.CashBalance);
        Assert.Equal((decimal)initialQuantity, rolledBackPortfolio.Holdings.Sum(row => row.Quantity));
        Assert.Empty(await fixture.Context.Transactions.AsNoTracking().ToListAsync());

        // Reuse the engine; each execution must start from the committed database state.
        var nextOrder = CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 1m, 120m);
        var result = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, nextOrder);
        var expectedAverageCost = decimal.Round(
            (initialQuantity * 80m + 120m) / (initialQuantity + 1), 4, MidpointRounding.AwayFromZero);

        Assert.Equal(99_880m, result.CashBalance);
        Assert.Equal(initialQuantity + 1m, result.HoldingQuantity);
        Assert.Equal(expectedAverageCost, result.AverageCost);

        var persistedPortfolio = await fixture.Context.Portfolios.AsNoTracking()
            .Include(row => row.Holdings).SingleAsync();
        Assert.Equal(99_880m, persistedPortfolio.CashBalance);
        var holding = Assert.Single(persistedPortfolio.Holdings);
        Assert.Equal(initialQuantity + 1m, holding.Quantity);
        Assert.Equal(expectedAverageCost, holding.AverageCost);
        var transaction = Assert.Single(await fixture.Context.Transactions.AsNoTracking().ToListAsync());
        Assert.Equal(nextOrder.OrderId, transaction.OrderId);
        Assert.Equal(result.TransactionId, transaction.Id);
    }

    [Theory]
    [InlineData(TradeOutcome.InsufficientCash)]
    [InlineData(TradeOutcome.InsufficientHoldings)]
    [InlineData(TradeOutcome.DuplicateOrder)]
    [InlineData(TradeOutcome.CommitCancelled)]
    [InlineData(TradeOutcome.CommitFailed)]
    [InlineData(TradeOutcome.Success)]
    public async Task Trade_outcomes_preserve_unrelated_pending_changes(TradeOutcome outcome)
    {
        var commitInterceptor = new CommitFailureInterceptor();
        await using var fixture = await TradingFixture.CreateAsync(
            initialCapital: 1_000m, commitInterceptor: commitInterceptor);
        var engine = fixture.CreateEngine();
        var user = await fixture.Context.Users.SingleAsync();
        var removedWatchlist = new Watchlist
        {
            Id = Guid.NewGuid(), UserId = user.Id, Symbol = "MSFT",
            CreatedAtUtc = TradingFixture.FixedUtcNow
        };
        fixture.Context.Watchlists.Add(removedWatchlist);
        await fixture.Context.SaveChangesAsync();

        var order = CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 2m, 100m);
        if (outcome == TradeOutcome.DuplicateOrder)
        {
            await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, order);
            order = order with { Quantity = 3m };
        }
        else if (outcome == TradeOutcome.InsufficientCash)
        {
            order = order with { Quantity = 11m };
        }
        else if (outcome == TradeOutcome.InsufficientHoldings)
        {
            order = order with { Side = "SELL" };
        }

        // These edits belong to the caller, not to the order being executed.
        var originalName = user.DisplayName;
        user.DisplayName = "Pending profile edit";
        var addedWatchlist = new Watchlist
        {
            Id = Guid.NewGuid(), UserId = user.Id, Symbol = "NVDA",
            CreatedAtUtc = TradingFixture.FixedUtcNow
        };
        fixture.Context.Watchlists.Add(addedWatchlist);
        fixture.Context.Watchlists.Remove(removedWatchlist);

        using var cancellation = new CancellationTokenSource();
        Exception? commitFailure = outcome switch
        {
            TradeOutcome.CommitCancelled => new OperationCanceledException(cancellation.Token),
            TradeOutcome.CommitFailed => new InvalidOperationException("Simulated commit failure."),
            _ => null
        };
        if (commitFailure is not null)
        {
            commitInterceptor.BeforeCommit = () =>
            {
                if (outcome == TradeOutcome.CommitCancelled)
                {
                    cancellation.Cancel();
                }
                throw commitFailure;
            };
        }

        var error = await Record.ExceptionAsync(() => engine.ExecuteAsync(
            fixture.UserId, fixture.PortfolioId, order, cancellation.Token));
        if (commitFailure is not null)
        {
            Assert.Same(commitFailure, error);
        }
        else if (outcome == TradeOutcome.Success)
        {
            Assert.Null(error);
        }
        else
        {
            var tradingError = Assert.IsType<PaperTradingException>(error);
            var expectedFailure = outcome switch
            {
                TradeOutcome.InsufficientCash => PaperTradingFailure.InsufficientCash,
                TradeOutcome.InsufficientHoldings => PaperTradingFailure.InsufficientHoldings,
                _ => PaperTradingFailure.DuplicateOrder
            };
            Assert.Equal(expectedFailure, tradingError.Category);
        }

        // Trading must neither save these edits early nor discard them on failure.
        Assert.Equal(originalName, (await fixture.Context.Users.AsNoTracking().SingleAsync()).DisplayName);
        Assert.Equal(removedWatchlist.Id,
            Assert.Single(await fixture.Context.Watchlists.AsNoTracking().ToListAsync()).Id);

        await fixture.Context.SaveChangesAsync();

        Assert.Equal("Pending profile edit", (await fixture.Context.Users.AsNoTracking().SingleAsync()).DisplayName);
        Assert.Equal(addedWatchlist.Id,
            Assert.Single(await fixture.Context.Watchlists.AsNoTracking().ToListAsync()).Id);
    }

    [Theory]
    [InlineData("BUY", 0)]
    [InlineData("SELL", 0)]
    [InlineData("BUY", 1)]
    [InlineData("SELL", 1)]
    [InlineData("BUY", 2)]
    [InlineData("SELL", 2)]
    public async Task Another_user_cannot_execute_or_retrieve_an_order(
        string side, int retryKind)
    {
        await using var fixture = await TradingFixture.CreateAsync();
        await fixture.AddHoldingAsync("AAPL", 5m, 80m);
        var otherUser = new User
        {
            Id = Guid.NewGuid(), DisplayName = "Other user", Email = "other@example.com",
            NormalizedEmail = "OTHER@EXAMPLE.COM", PasswordHash = "test-hash",
            CreatedAtUtc = TradingFixture.FixedUtcNow, UpdatedAtUtc = TradingFixture.FixedUtcNow,
            Version = new byte[8]
        };
        fixture.Context.Users.Add(otherUser);
        await fixture.Context.SaveChangesAsync();

        var engine = fixture.CreateEngine();
        var request = CreateOrder(Guid.NewGuid(), side, "AAPL", 2m, 100m);
        if (retryKind > 0)
        {
            await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        }
        if (retryKind == 2)
        {
            request = request with { Quantity = 3m };
        }

        var before = await fixture.Context.Portfolios.AsNoTracking().Include(row => row.Holdings).SingleAsync();
        var transactionsBefore = await fixture.Context.Transactions.AsNoTracking().ToListAsync();

        var error = await Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(
            otherUser.Id, fixture.PortfolioId, request));

        Assert.Equal(PaperTradingFailure.PortfolioNotFound, error.Category);
        var after = await fixture.Context.Portfolios.AsNoTracking().Include(row => row.Holdings).SingleAsync();
        Assert.Equal(before.CashBalance, after.CashBalance);
        var beforeHolding = Assert.Single(before.Holdings);
        var afterHolding = Assert.Single(after.Holdings);
        Assert.Equal(beforeHolding.Id, afterHolding.Id);
        Assert.Equal(beforeHolding.Quantity, afterHolding.Quantity);
        Assert.Equal(beforeHolding.AverageCost, afterHolding.AverageCost);
        Assert.Equal(transactionsBefore.Select(row => row.Id).Order(),
            (await fixture.Context.Transactions.AsNoTracking().ToListAsync()).Select(row => row.Id).Order());
    }

    [Fact]
    public async Task Missing_authenticated_user_is_rejected_without_executing_an_order()
    {
        await using var fixture = await TradingFixture.CreateAsync();

        await Assert.ThrowsAsync<ArgumentException>(() => fixture.CreateEngine().ExecuteAsync(
            Guid.Empty, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 2m, 100m)));

        Assert.Equal(100_000m, await fixture.Context.Portfolios.Select(row => row.CashBalance).SingleAsync());
        Assert.Empty(await fixture.Context.Holdings.ToListAsync());
        Assert.Empty(await fixture.Context.Transactions.ToListAsync());
    }

    [Fact]
    public async Task Missing_portfolio_returns_the_same_failure_as_another_users_portfolio()
    {
        await using var fixture = await TradingFixture.CreateAsync();

        var error = await Assert.ThrowsAsync<PaperTradingException>(() => fixture.CreateEngine().ExecuteAsync(
            fixture.UserId, Guid.NewGuid(),
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL", 2m, 100m)));

        Assert.Equal(PaperTradingFailure.PortfolioNotFound, error.Category);
        Assert.Empty(await fixture.Context.Transactions.ToListAsync());
    }

    private sealed class TradingFixture(SqliteConnection connection, SqliteTradingDbContext context,
        SqliteTradingContextFactory contextFactory, Guid userId, Guid portfolioId) : IAsyncDisposable
    {
        public static readonly DateTime FixedUtcNow = new(2026, 9, 24, 18, 0, 0, DateTimeKind.Utc);

        public SqliteTradingDbContext Context { get; } = context;
        public SqliteTradingContextFactory ContextFactory { get; } = contextFactory;
        public Guid UserId { get; } = userId;
        public Guid PortfolioId { get; } = portfolioId;

        public static async Task<TradingFixture> CreateAsync(
            decimal initialCapital = 100_000m, DbCommandInterceptor? lookupInterceptor = null,
            DbTransactionInterceptor? commitInterceptor = null)
        {
            var connection = new SqliteConnection("Data Source=:memory:");
            await connection.OpenAsync();
            var transactionLifecycle = new TransactionLifecycleState();
            var optionsBuilder = new DbContextOptionsBuilder<StockLabDbContext>()
                .UseSqlite(connection)
                .LogTo(
                    (eventId, _) => eventId == RelationalEventId.TransactionRolledBack
                                    || eventId == RelationalEventId.TransactionDisposed,
                    transactionLifecycle.Record)
                .AddInterceptors(new CompletedTransactionGuardInterceptor(transactionLifecycle));
            if (lookupInterceptor is not null)
            {
                optionsBuilder.AddInterceptors(lookupInterceptor);
            }
            if (commitInterceptor is not null)
            {
                optionsBuilder.AddInterceptors(commitInterceptor);
            }

            var context = new SqliteTradingDbContext(optionsBuilder.Options);
            await context.Database.EnsureCreatedAsync();

            var userId = Guid.NewGuid();
            var portfolioId = Guid.NewGuid();
            var user = new User
            {
                Id = userId,
                DisplayName = "Test User",
                Email = "test@example.com",
                NormalizedEmail = "TEST@EXAMPLE.COM",
                PasswordHash = "test-hash",
                CreatedAtUtc = FixedUtcNow,
                UpdatedAtUtc = FixedUtcNow,
                Version = new byte[8]
            };
            context.Users.Add(user);
            context.Portfolios.Add(new Portfolio
            {
                Id = portfolioId,
                UserId = userId,
                User = user,
                Currency = "USD",
                InitialCapital = initialCapital,
                CashBalance = initialCapital,
                CreatedAtUtc = FixedUtcNow,
                Version = new byte[8]
            });
            await context.SaveChangesAsync();
            return new TradingFixture(connection, context,
                new SqliteTradingContextFactory(optionsBuilder.Options), userId, portfolioId);
        }

        public PaperTradingEngine CreateEngine() => new(
            ContextFactory, new FixedTimeProvider(FixedUtcNow), new MockMarketDataProvider(),
            new MarketQuoteFreshnessPolicy());

        public async Task<Guid> AddLegacyTransactionAsync()
        {
            var orderId = Guid.NewGuid();
            Context.Transactions.Add(new Transaction
            {
                Id = Guid.NewGuid(), PortfolioId = PortfolioId, OrderId = orderId,
                Side = "BUY", Symbol = "AAPL", Quantity = 3m, ExecutionPrice = 150m,
                TotalAmount = 450m, ExecutedAtUtc = FixedUtcNow
            });
            await Context.SaveChangesAsync();
            return orderId;
        }

        public async Task AddHoldingAsync(string symbol, decimal quantity, decimal averageCost)
        {
            Context.Holdings.Add(new Holding
            {
                Id = Guid.NewGuid(),
                PortfolioId = PortfolioId,
                Symbol = symbol,
                Quantity = quantity,
                AverageCost = averageCost,
                UpdatedAtUtc = FixedUtcNow
            });
            await Context.SaveChangesAsync();
        }

        public async ValueTask DisposeAsync()
        {
            await Context.DisposeAsync();
            await connection.DisposeAsync();
        }
    }

    private sealed class SqliteTradingContextFactory(DbContextOptions<StockLabDbContext> options)
        : IDbContextFactory<StockLabDbContext>
    {
        public Action<SqliteTradingDbContext>? ConfigureNextContext { get; set; }

        public StockLabDbContext CreateDbContext()
        {
            var context = new SqliteTradingDbContext(options);
            var configureContext = ConfigureNextContext;
            ConfigureNextContext = null;
            configureContext?.Invoke(context);
            return context;
        }
    }

    private sealed class SqliteTradingDbContext(DbContextOptions<StockLabDbContext> options) : StockLabDbContext(options)
    {
        public bool HideTransactions { get; set; }
        public bool RecoveryQueriesRequireDisposedTransaction { get; private set; }
        public SimulatedSaveFailure SaveFailure { get; set; }
        public Action? BeforeSave { get; set; }

        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            base.OnModelCreating(modelBuilder);
            modelBuilder.Entity<User>().Property(user => user.Version).ValueGeneratedNever();
            modelBuilder.Entity<Portfolio>().Property(portfolio => portfolio.Version).ValueGeneratedNever();
            // SQLite NUMERIC affinity rounds these decimal boundaries through floating point.
            modelBuilder.Entity<Portfolio>().Property(portfolio => portfolio.CashBalance).HasColumnType("TEXT");
            modelBuilder.Entity<Holding>().Property(holding => holding.Quantity).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().Property(transaction => transaction.TotalAmount).HasColumnType("TEXT");
            modelBuilder.Entity<Transaction>().HasQueryFilter(transaction => !HideTransactions);
        }

        public override Task<int> SaveChangesAsync(CancellationToken cancellationToken = default)
        {
            var beforeSave = BeforeSave;
            BeforeSave = null;
            beforeSave?.Invoke();

            if (SaveFailure != SimulatedSaveFailure.None)
            {
                HideTransactions = false;
                RecoveryQueriesRequireDisposedTransaction = true;
                if (SaveFailure == SimulatedSaveFailure.Concurrency)
                {
                    throw new DbUpdateConcurrencyException("Simulated concurrent paper-trading order.");
                }

                throw new DbUpdateException("Simulated duplicate paper-trading order.");
            }

            return base.SaveChangesAsync(cancellationToken);
        }
    }

    private sealed class CommitFailureInterceptor : DbTransactionInterceptor
    {
        public Action? BeforeCommit { get; set; }

        public override ValueTask<InterceptionResult> TransactionCommittingAsync(
            DbTransaction transaction, TransactionEventData eventData, InterceptionResult result,
            CancellationToken cancellationToken = default)
        {
            var beforeCommit = BeforeCommit;
            BeforeCommit = null;
            beforeCommit?.Invoke();
            return new ValueTask<InterceptionResult>(result);
        }
    }

    private sealed class TransactionLifecycleState
    {
        public bool RolledBackTransactionAwaitingDisposal { get; private set; }

        public void Record(EventData eventData)
        {
            if (eventData.EventId == RelationalEventId.TransactionRolledBack)
            {
                RolledBackTransactionAwaitingDisposal = true;
            }
            else if (eventData.EventId == RelationalEventId.TransactionDisposed)
            {
                RolledBackTransactionAwaitingDisposal = false;
            }
        }
    }

    private sealed class ConcurrentOrderLookupInterceptor : DbCommandInterceptor
    {
        public Func<StockLabDbContext, CancellationToken, Task>? BeforeLookup { get; set; }
        public Func<string, bool>? MatchesCommand { get; init; }

        public override async ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default)
        {
            if (BeforeLookup is { } beforeLookup
                && (MatchesCommand?.Invoke(command.CommandText)
                    ?? command.CommandText.Contains("FROM \"Transactions\"", StringComparison.Ordinal)))
            {
                BeforeLookup = null;
                await beforeLookup((StockLabDbContext)eventData.Context!, cancellationToken);
            }

            return result;
        }
    }

    private sealed class CompletedTransactionGuardInterceptor(TransactionLifecycleState transactionLifecycle)
        : DbCommandInterceptor
    {
        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(
            DbCommand command,
            CommandEventData eventData,
            InterceptionResult<DbDataReader> result,
            CancellationToken cancellationToken = default)
        {
            if (eventData.Context is SqliteTradingDbContext
                {
                    RecoveryQueriesRequireDisposedTransaction: true
                }
                && transactionLifecycle.RolledBackTransactionAwaitingDisposal)
            {
                throw new InvalidOperationException(
                    "Recovery queries cannot reuse a completed database transaction.");
            }

            return base.ReaderExecutingAsync(command, eventData, result, cancellationToken);
        }
    }

    public enum TradeOutcome
    {
        InsufficientCash,
        InsufficientHoldings,
        DuplicateOrder,
        CommitCancelled,
        CommitFailed,
        Success
    }

    public enum SimulatedSaveFailure
    {
        None,
        Concurrency,
        Update
    }

    private sealed class FixedTimeProvider(DateTime utcNow) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => new(utcNow, TimeSpan.Zero);
    }
    private static PaperTradeRequest CreateOrder(Guid orderId, string side, string symbol, decimal quantity, decimal price) =>
        new(orderId, side, symbol, quantity,
            new StockQuote(symbol, "USD", price, null, null, null, TradingFixture.FixedUtcNow, IsMarketOpen: true)
            {
                Source = QuoteSource.TwelveData
            });
}
