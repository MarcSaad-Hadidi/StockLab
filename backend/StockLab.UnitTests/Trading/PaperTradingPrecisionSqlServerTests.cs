using System.Globalization;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.DTOs.Trading;
using StockLab.Application.Exceptions;
using StockLab.Application.Trading;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.MarketData;
using StockLab.Infrastructure.Persistence;
using StockLab.Infrastructure.Trading;

namespace StockLab.UnitTests.Trading;

[Trait("Category", "SqlServer")]
public sealed class PaperTradingPrecisionSqlServerTests
{
    private const decimal InitialCapital = 999_999_999_999_999.9999m;
    private const string PreviousMigration = "20261004011946_IndexAiTradeHistory";
    private const string PrecisionMigration = "20261005015352_PreservePaperTradingAmountPrecision";

    [LocalDbTheory]
    [InlineData("1", "1.2345", "0.5", "1.2345")]
    [InlineData("0.00000002", "0.0001", "0.00000001", "0.000000000002")]
    [InlineData("0.99999999", "999999999999999.9999", "0.33333333", "999999989999999.999900000001")]
    public async Task Sql_server_preserves_fractional_amounts_and_cash_through_sales_and_replays(
        string quantityText, string priceText, string sellSizeText, string amountText)
    {
        await using var fixture = await SqlFixture.CreateAsync();
        var quantity = decimal.Parse(quantityText, CultureInfo.InvariantCulture);
        var price = decimal.Parse(priceText, CultureInfo.InvariantCulture);
        var sellSize = decimal.Parse(sellSizeText, CultureInfo.InvariantCulture);
        var expectedAmount = decimal.Parse(amountText, CultureInfo.InvariantCulture);
        var engine = new PaperTradingEngine(fixture, TimeProvider.System, new MockMarketDataProvider(),
            new MarketQuoteFreshnessPolicy());
        var buyRequest = CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ", quantity, price);
        var bought = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, buyRequest);
        Assert.Equal(expectedAmount, bought.TotalAmount);
        Assert.Equal(InitialCapital - expectedAmount, bought.CashBalance);

        var buyReplay = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            buyRequest with { Quote = buyRequest.Quote with { Price = 1m } });
        Assert.Equal(bought, buyReplay);
        await using (var db = fixture.CreateDbContext())
        {
            Assert.Equal(expectedAmount, (await db.Transactions.SingleAsync()).TotalAmount);
            Assert.Equal(InitialCapital - expectedAmount, (await db.Portfolios.SingleAsync()).CashBalance);
        }

        for (var remaining = quantity; remaining > 0m; remaining -= sellSize)
        {
            var request = CreateOrder(Guid.NewGuid(), "SELL", "AAPL:NASDAQ", sellSize, price);
            var sold = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
            Assert.Equal(InitialCapital, sold.CashBalance + sold.HoldingQuantity * price);
            Assert.Equal(sold, await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request));
            await using var db = fixture.CreateDbContext();
            var portfolio = await db.Portfolios.Include(row => row.Holdings).SingleAsync();
            Assert.Equal(InitialCapital, portfolio.CashBalance + portfolio.Holdings.Sum(row => row.Quantity * price));
        }

        await using var verifier = fixture.CreateDbContext();
        Assert.Empty(await verifier.Holdings.ToListAsync());
        Assert.Equal(InitialCapital, (await verifier.Portfolios.SingleAsync()).CashBalance);
        var amounts = await verifier.Transactions.GroupBy(row => row.Side)
            .Select(group => new { Side = group.Key, Total = group.Sum(row => row.TotalAmount) }).ToListAsync();
        Assert.Equal(expectedAmount, Assert.Single(amounts, row => row.Side == "BUY").Total);
        Assert.Equal(expectedAmount, Assert.Single(amounts, row => row.Side == "SELL").Total);
    }

    [LocalDbFact]
    public async Task Concurrent_stale_sales_preserve_cash_position_and_ledger()
    {
        await using var fixture = await SqlFixture.CreateAsync();
        var engine = new PaperTradingEngine(fixture, TimeProvider.System, new MockMarketDataProvider(),
            new MarketQuoteFreshnessPolicy());
        var buy = CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ", 2m, 100m);
        var bought = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, buy);
        var sell = CreateOrder(Guid.NewGuid(), "SELL", "AAPL:NASDAQ", 1m, 110m);
        sell = sell with { Quote = sell.Quote with { AsOfUtc = sell.Quote.AsOfUtc.AddMinutes(-30) } };

        var rejections = await Task.WhenAll(
            Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, sell)),
            Assert.ThrowsAsync<PaperTradingException>(() => engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, sell)));
        Assert.All(rejections, error => Assert.Equal(PaperTradingFailure.StaleQuote, error.Category));

        await using var verifier = fixture.CreateDbContext();
        Assert.Equal(bought.CashBalance, (await verifier.Portfolios.SingleAsync()).CashBalance);
        Assert.Equal(bought.HoldingQuantity, (await verifier.Holdings.SingleAsync()).Quantity);
        var recorded = await verifier.Transactions.SingleAsync();
        Assert.Equal(bought.TransactionId, recorded.Id);
        Assert.Equal("TwelveData", recorded.QuoteSource);
        Assert.Equal(buy.Quote.AsOfUtc, recorded.QuoteObservedAtUtc);
    }

    [LocalDbFact]
    public async Task Precision_migration_preserves_existing_cash_and_transaction_amounts()
    {
        await using var fixture = await SqlFixture.CreateAsync(previousSchema: true);
        var orderId = Guid.NewGuid();
        await using (var db = fixture.CreateDbContext())
        {
            await db.Database.ExecuteSqlInterpolatedAsync($"""
                INSERT INTO Transactions
                    (Id, PortfolioId, OrderId, Side, Symbol, Quantity, ExecutionPrice, TotalAmount, ExecutedAtUtc)
                VALUES ({Guid.NewGuid()}, {fixture.PortfolioId}, {orderId}, 'BUY', N'AAPL:NASDAQ',
                    1, 1.2345, 1.2345, {DateTime.UtcNow})
                """);
            await db.Database.MigrateAsync();
        }

        await using var verifier = fixture.CreateDbContext();
        Assert.Equal(InitialCapital, (await verifier.Portfolios.SingleAsync()).CashBalance);
        var transaction = await verifier.Transactions.SingleAsync();
        Assert.Equal(orderId, transaction.OrderId);
        Assert.Equal(1.2345m, transaction.TotalAmount);
        Assert.Null(transaction.QuoteSource);
        Assert.Null(transaction.QuoteObservedAtUtc);
        Assert.False(verifier.Database.HasPendingModelChanges());
    }

    [LocalDbTheory]
    [InlineData("0.00000001", "0.0001", true)]
    [InlineData("0.5", "1.2345", true)]
    [InlineData("1", "1.2345", false)]
    public async Task Downgrade_only_succeeds_when_trade_amounts_and_cash_fit_without_loss(
        string quantityText, string priceText, bool blocked)
    {
        await using var fixture = await SqlFixture.CreateAsync();
        var engine = new PaperTradingEngine(fixture, TimeProvider.System, new MockMarketDataProvider(),
            new MarketQuoteFreshnessPolicy());
        var request = CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ",
            decimal.Parse(quantityText, CultureInfo.InvariantCulture), decimal.Parse(priceText, CultureInfo.InvariantCulture));
        var bought = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request);
        await using var db = fixture.CreateDbContext();
        await db.GetService<IMigrator>().MigrateAsync(PrecisionMigration);
        var originalVersion = (await db.Portfolios.AsNoTracking().SingleAsync()).Version;

        if (blocked)
            await AssertDowngradeBlockedAsync(db);
        else
        {
            await db.GetService<IMigrator>().MigrateAsync(PreviousMigration);
            Assert.Equal(PreviousMigration, (await db.Database.GetAppliedMigrationsAsync()).Last());
        }

        var stored = await db.Transactions.Select(row => new { row.Id, row.TotalAmount }).SingleAsync();
        Assert.Equal(bought.TransactionId, stored.Id);
        Assert.Equal(bought.TotalAmount, stored.TotalAmount);
        var portfolio = await db.Portfolios.AsNoTracking().SingleAsync();
        Assert.Equal(bought.CashBalance, portfolio.CashBalance);
        Assert.Equal(originalVersion, portfolio.Version);
        await AssertMoneyColumnScaleAsync(db, blocked ? 12 : 4);

        await db.Database.MigrateAsync();
        await AssertMoneyColumnScaleAsync(db, 12);
        Assert.Equal(bought with { QuoteSource = null, QuoteObservedAtUtc = null },
            await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId, request));
        Assert.Single(await db.Transactions.AsNoTracking().ToListAsync());
        if (blocked)
        {
            // A refused downgrade must release its locks and leave the current engine usable.
            var next = await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
                CreateOrder(Guid.NewGuid(), "BUY", "MSFT:NASDAQ", 1m, 10m));
            Assert.Equal(bought.CashBalance - 10m, next.CashBalance);
            Assert.Equal(2, await db.Transactions.CountAsync());
        }
    }

    [LocalDbTheory]
    [InlineData("99.999999999999")]
    [InlineData("999999999999999.999999999999")]
    public async Task Downgrade_is_blocked_when_only_cash_cannot_fit_the_previous_type(string cashText)
    {
        await using var fixture = await SqlFixture.CreateAsync();
        await using var db = fixture.CreateDbContext();
        await db.GetService<IMigrator>().MigrateAsync(PrecisionMigration);
        var cash = decimal.Parse(cashText, CultureInfo.InvariantCulture);
        var portfolio = await db.Portfolios.SingleAsync();
        portfolio.CashBalance = cash;
        await db.SaveChangesAsync();

        await AssertDowngradeBlockedAsync(db);

        Assert.Equal(cash, (await db.Portfolios.AsNoTracking().SingleAsync()).CashBalance);
        Assert.False(await db.Transactions.AnyAsync());
        await AssertMoneyColumnScaleAsync(db, 12);
        await db.Database.MigrateAsync();
        Assert.Equal(cash, (await db.Portfolios.AsNoTracking().SingleAsync()).CashBalance);
    }

    [LocalDbFact]
    public async Task Downgrade_is_blocked_by_tiny_history_when_round_trip_cash_fits_four_decimals()
    {
        await using var fixture = await SqlFixture.CreateAsync();
        var engine = new PaperTradingEngine(fixture, TimeProvider.System, new MockMarketDataProvider(),
            new MarketQuoteFreshnessPolicy());
        await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "BUY", "AAPL:NASDAQ", 0.00000001m, 0.0001m));
        await engine.ExecuteAsync(fixture.UserId, fixture.PortfolioId,
            CreateOrder(Guid.NewGuid(), "SELL", "AAPL:NASDAQ", 0.00000001m, 0.0001m));
        await using var db = fixture.CreateDbContext();
        await db.GetService<IMigrator>().MigrateAsync(PrecisionMigration);

        await AssertDowngradeBlockedAsync(db);

        Assert.Equal(InitialCapital, (await db.Portfolios.AsNoTracking().SingleAsync()).CashBalance);
        var transactions = await db.Transactions.Select(row => row.TotalAmount).ToListAsync();
        Assert.Equal(2, transactions.Count);
        Assert.All(transactions, totalAmount => Assert.Equal(0.000000000001m, totalAmount));
        await AssertMoneyColumnScaleAsync(db, 12);
        await db.Database.MigrateAsync();
        Assert.All(await db.Transactions.AsNoTracking().ToListAsync(),
            row => Assert.Equal(0.000000000001m, row.TotalAmount));
    }

    private static async Task AssertDowngradeBlockedAsync(StockLabDbContext db)
    {
        var applied = (await db.Database.GetAppliedMigrationsAsync()).ToArray();
        var pending = (await db.Database.GetPendingMigrationsAsync()).ToArray();
        var error = await Assert.ThrowsAsync<SqlException>(() =>
            db.GetService<IMigrator>().MigrateAsync(PreviousMigration));
        Assert.Equal(51021, error.Number);
        Assert.Contains("cannot be represented exactly as decimal(19,4)", error.Message);
        Assert.Equal(applied, (await db.Database.GetAppliedMigrationsAsync()).ToArray());
        Assert.Equal(pending, (await db.Database.GetPendingMigrationsAsync()).ToArray());
        await AssertMoneyColumnScaleAsync(db, 12);
    }

    private static async Task AssertMoneyColumnScaleAsync(StockLabDbContext db, int expectedScale)
    {
        var scales = await db.Database.SqlQueryRaw<int>("""
            SELECT CAST([scale] AS int) AS [Value] FROM sys.columns
            WHERE ([object_id] = OBJECT_ID(N'[dbo].[Transactions]') AND [name] = N'TotalAmount')
               OR ([object_id] = OBJECT_ID(N'[dbo].[Portfolios]') AND [name] = N'CashBalance')
            """).ToListAsync();
        Assert.Equal(2, scales.Count);
        Assert.All(scales, scale => Assert.Equal(expectedScale, scale));
    }

    private sealed class SqlFixture(string connection) : IDbContextFactory<StockLabDbContext>, IAsyncDisposable
    {
        public Guid UserId { get; } = Guid.NewGuid();
        public Guid PortfolioId { get; } = Guid.NewGuid();
        public StockLabDbContext CreateDbContext() => new(
            new DbContextOptionsBuilder<StockLabDbContext>().UseSqlServer(connection).Options);

        public static async Task<SqlFixture> CreateAsync(bool previousSchema = false)
        {
            // Each test owns a disposable LocalDB database and never uses application credentials.
            var fixture = new SqlFixture($"Server=(localdb)\\MSSQLLocalDB;Database=StockLabPaperPrecisionTests_{Guid.NewGuid():N};Integrated Security=true;TrustServerCertificate=true");
            try
            {
                await using var db = fixture.CreateDbContext();
                if (previousSchema)
                    await db.GetService<IMigrator>().MigrateAsync(PreviousMigration);
                else
                    await db.Database.MigrateAsync();
                // These user columns are available in both schemas.
                var createdAt = DateTime.UtcNow;
                await db.Database.ExecuteSqlInterpolatedAsync($"INSERT INTO Users (Id, DisplayName, Email, NormalizedEmail, PasswordHash, CreatedAtUtc, UpdatedAtUtc) VALUES ({fixture.UserId}, N'Precision Test', N'precision@example.com', N'PRECISION@EXAMPLE.COM', N'test-only-hash', {createdAt}, {createdAt})");
                db.Portfolios.Add(new Portfolio
                {
                    Id = fixture.PortfolioId, UserId = fixture.UserId, Currency = "USD",
                    InitialCapital = InitialCapital, CashBalance = InitialCapital, CreatedAtUtc = DateTime.UtcNow
                });
                await db.SaveChangesAsync();
                return fixture;
            }
            catch
            {
                await fixture.DisposeAsync();
                throw;
            }
        }

        public async ValueTask DisposeAsync()
        {
            await using var db = CreateDbContext();
            await db.Database.EnsureDeletedAsync();
        }
    }

    private sealed class LocalDbFactAttribute : FactAttribute
    {
        public LocalDbFactAttribute()
        {
            if (!OperatingSystem.IsWindows() || Environment.GetEnvironmentVariable("STOCKLAB_TEST_LOCALDB") != "1")
                Skip = "Set STOCKLAB_TEST_LOCALDB=1 on Windows with SQL Server LocalDB.";
        }
    }

    private sealed class LocalDbTheoryAttribute : TheoryAttribute
    {
        public LocalDbTheoryAttribute()
        {
            if (!OperatingSystem.IsWindows() || Environment.GetEnvironmentVariable("STOCKLAB_TEST_LOCALDB") != "1")
                Skip = "Set STOCKLAB_TEST_LOCALDB=1 on Windows with SQL Server LocalDB.";
        }
    }
    private static PaperTradeRequest CreateOrder(Guid orderId, string side, string symbol, decimal quantity, decimal price) =>
        new(orderId, side, symbol, quantity,
            new StockQuote(symbol, "USD", price, null, null, null, TimeProvider.System.GetUtcNow(), IsMarketOpen: true)
            {
                Source = QuoteSource.TwelveData
            });
}
