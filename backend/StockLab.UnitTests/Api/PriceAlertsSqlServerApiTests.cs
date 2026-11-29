using System.Net;
using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Interfaces;
using StockLab.Application.Trading;
using StockLab.Infrastructure.Alerts;
using StockLab.Infrastructure.Persistence;
using static StockLab.UnitTests.Api.PriceAlertsApiTests;

namespace StockLab.UnitTests.Api;

/// <summary>SQL Server smoke using disposable LocalDB or an explicitly supplied existing schema.</summary>
[Trait("Category", "SqlServer")]
public sealed class PriceAlertsSqlServerApiTests
{
    private const string ConnectionVariable = "STOCKLAB_PRICE_ALERTS_SQL_CONNECTION";
    private static bool LocalDbEnabled => OperatingSystem.IsWindows()
        && Environment.GetEnvironmentVariable("STOCKLAB_TEST_LOCALDB") == "1";

    private static Task<PriceAlertsFixture> CreateSqlFixtureAsync(
        SaveChangesInterceptor? interceptor = null)
    {
        var connection = Environment.GetEnvironmentVariable(ConnectionVariable);
        return string.IsNullOrWhiteSpace(connection)
            ? PriceAlertsFixture.CreateAsync(interceptor, localDb: true)
            : PriceAlertsFixture.CreateAsync(interceptor, sqlConnection: connection);
    }

    [SqlSmokeFact]
    public async Task Sql_decimal_text_preserves_the_maximum_target_after_reload()
    {
        await using var f = await CreateSqlFixtureAsync();
        await VerifyDecimalTargetAsync(f, "999999999999999.9999", "999999999999999.9998");
    }

    [SqlSmokeFact]
    public async Task Sql_login_CRUD_and_disabled_persistence_survive_restart()
    {
        await using var f = await CreateSqlFixtureAsync();
        await VerifyPersistentLifecycleAsync(f);
    }

    [LocalDbMonitoringFact]
    public async Task Sql_reads_during_a_check_and_after_restart_keep_owned_monitoring_state()
    {
        await using var f = await PriceAlertsFixture.CreateAsync(localDb: true, allowSimulatedMonitoring: true);
        var alertId = await CreateAlertAsync(f, f.TokenA, targetPrice: 500m);
        f.Clock.Now = f.Clock.Now.AddMinutes(1);
        await using var db = f.CreateDbContext();
        var version = await db.PriceAlerts.Where(row => row.Id == alertId).Select(row => row.Version).SingleAsync();
        var quoteRequested = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var monitor = CreateMonitor(f, db, async (symbol, ct) =>
        {
            quoteRequested.SetResult();
            await release.Task.WaitAsync(TimeSpan.FromSeconds(15), ct);
            return Quote(symbol, 250m, f.Clock.Now);
        });

        var cycle = monitor.RunOnceAsync();
        try
        {
            await quoteRequested.Task.WaitAsync(TimeSpan.FromSeconds(15));
            var reads = await Task.WhenAll(GetAlertsAsync(f, f.TokenA), GetAlertsAsync(f, f.TokenA));
            Assert.All(reads, alerts =>
            {
                var monitoring = Assert.Single(alerts).GetProperty("monitoring");
                Assert.Equal("Pending", monitoring.GetProperty("status").GetString());
                Assert.Equal(JsonValueKind.Null, monitoring.GetProperty("lastSuccessfulCheckAtUtc").ValueKind);
            });
            Assert.Empty(await GetAlertsAsync(f, f.TokenB));
        }
        finally
        {
            release.TrySetResult();
            await cycle;
        }

        Assert.Equal(version, await db.PriceAlerts.Where(row => row.Id == alertId).Select(row => row.Version).SingleAsync());
        await f.RestartAsync();
        var persisted = Assert.Single(await GetAlertsAsync(f, f.TokenA)).GetProperty("monitoring");
        Assert.Equal("Monitoring", persisted.GetProperty("status").GetString());
        Assert.Equal(f.Clock.Now.UtcDateTime, persisted.GetProperty("lastSuccessfulCheckAtUtc").GetDateTime());

        using var edit = await SendAsync(f.Client, "PUT", $"/api/alerts/{alertId}", f.TokenA,
            """{"condition":"Above","targetPrice":270}""");
        Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
        var updated = Assert.Single(await GetAlertsAsync(f, f.TokenA)).GetProperty("monitoring");
        Assert.Equal("Pending", updated.GetProperty("status").GetString());
        Assert.Equal(JsonValueKind.Null, updated.GetProperty("lastSuccessfulCheckAtUtc").ValueKind);
    }

    [LocalDbMonitoringFact]
    public async Task Sql_overlapping_cycles_record_one_trigger_and_the_api_reads_it_after_restart()
    {
        await using var f = await PriceAlertsFixture.CreateAsync(localDb: true);
        var id = await CreateAlertAsync(f, f.TokenA);
        f.Clock.Now = f.Clock.Now.AddMinutes(1);
        var bothReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var quoteRequests = 0;
        async Task<StockQuote?> ReadQuote(string symbol, decimal price, DateTimeOffset observedAtUtc, CancellationToken cancellationToken)
        {
            if (Interlocked.Increment(ref quoteRequests) == 2) bothReady.SetResult();
            await bothReady.Task.WaitAsync(TimeSpan.FromSeconds(15), cancellationToken);
            return Quote(symbol, price, observedAtUtc);
        }

        await using var firstDb = f.CreateDbContext();
        await using var secondDb = f.CreateDbContext();
        var first = CreateMonitor(f, firstDb, (symbol, ct) => ReadQuote(symbol, 251.1234m, f.Clock.Now.AddSeconds(-10), ct));
        var second = CreateMonitor(f, secondDb, (symbol, ct) => ReadQuote(symbol, 252.5678m, f.Clock.Now.AddSeconds(-20), ct));
        var cycles = await Task.WhenAll(first.RunOnceAsync(), second.RunOnceAsync());

        var winner = Assert.Single(cycles.SelectMany(cycle => cycle.Matches));
        Assert.Equal(id, winner.AlertId);
        Assert.Equal(f.Clock.Now.AddSeconds(winner.ObservedPrice == 251.1234m ? -10 : -20), winner.ObservedAtUtc);
        await f.RestartAsync();
        var stored = Assert.Single(await GetAlertsAsync(f, f.TokenA));
        Assert.Equal("Triggered", stored.GetProperty("status").GetString());
        Assert.Equal(winner.ObservedPrice, stored.GetProperty("triggeredPrice").GetDecimal());
        Assert.Equal(f.Clock.Now.UtcDateTime, stored.GetProperty("triggeredAtUtc").GetDateTime());
        Assert.Equal(stored.GetProperty("triggeredAtUtc").GetString(), stored.GetProperty("updatedAtUtc").GetString());
        Assert.Equal("TwelveData", stored.GetProperty("quoteSource").GetString());
        Assert.Equal(winner.ObservedAtUtc, stored.GetProperty("quoteObservedAtUtc").GetDateTimeOffset());
        Assert.Empty(await GetAlertsAsync(f, f.TokenB));
        Assert.Empty((await first.RunOnceAsync()).Matches);
        Assert.Equal(2, quoteRequests);
    }

    [LocalDbMonitoringFact]
    public async Task Sql_an_edit_during_quote_lookup_invalidates_only_the_edited_alert()
    {
        await using var f = await PriceAlertsFixture.CreateAsync(localDb: true);
        var editedId = await CreateAlertAsync(f, f.TokenA);
        var unchangedId = await CreateAlertAsync(f, f.TokenB);
        f.Clock.Now = f.Clock.Now.AddMinutes(1);
        await using var db = f.CreateDbContext();
        var monitor = CreateMonitor(f, db, async (symbol, _) =>
        {
            using var edit = await SendAsync(f.Client, "PUT", $"/api/alerts/{editedId}", f.TokenA,
                """{"condition":"Above","targetPrice":270}""");
            Assert.Equal(HttpStatusCode.OK, edit.StatusCode);
            return Quote(symbol, 260m, f.Clock.Now);
        });

        var result = await monitor.RunOnceAsync();

        Assert.Equal(unchangedId, Assert.Single(result.Matches).AlertId);
        var edited = Assert.Single(await GetAlertsAsync(f, f.TokenA));
        Assert.Equal("Active", edited.GetProperty("status").GetString());
        Assert.Equal(270m, edited.GetProperty("targetPrice").GetDecimal());
        Assert.Equal(JsonValueKind.Null, edited.GetProperty("triggeredPrice").ValueKind);
        Assert.Equal(JsonValueKind.Null, edited.GetProperty("quoteSource").ValueKind);
        Assert.Equal(JsonValueKind.Null, edited.GetProperty("quoteObservedAtUtc").ValueKind);
        var triggered = Assert.Single(await GetAlertsAsync(f, f.TokenB));
        Assert.Equal("Triggered", triggered.GetProperty("status").GetString());
        Assert.Equal(260m, triggered.GetProperty("triggeredPrice").GetDecimal());
        Assert.Equal("TwelveData", triggered.GetProperty("quoteSource").GetString());
        Assert.Equal(f.Clock.Now, triggered.GetProperty("quoteObservedAtUtc").GetDateTimeOffset());
    }

    private static PriceAlertMonitoringService CreateMonitor(
        PriceAlertsFixture f, StockLabDbContext db,
        Func<string, CancellationToken, Task<StockQuote?>> getQuote) =>
        new(db, new TestQuoteProvider(getQuote), new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions()), f.Clock),
            new MarketQuoteFreshnessPolicy(), f.Clock, NullLogger<PriceAlertMonitoringService>.Instance);

    private static StockQuote Quote(string symbol, decimal price, DateTimeOffset observedAtUtc) =>
        new(symbol, "USD", price, null, null, null, observedAtUtc, IsMarketOpen: true) { Source = QuoteSource.TwelveData };

    private sealed class TestQuoteProvider(Func<string, CancellationToken, Task<StockQuote?>> getQuote) : IMarketDataProvider
    {
        public Task<StockQuote?> GetQuoteAsync(string symbol, CancellationToken cancellationToken = default) => getQuote(symbol, cancellationToken);
        public Task<IReadOnlyList<StockSearchResult>> SearchStocksAsync(string query, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<StockHistory?> GetHistoryAsync(StockHistoryRequest request, CancellationToken cancellationToken = default) => throw new NotSupportedException();
    }

    [SqlSmokeTheory]
    [InlineData("PUT", "")]
    [InlineData("POST", "/disable")]
    [InlineData("DELETE", "")]
    public async Task Sql_generated_rowversion_conflicts_return_409(string method, string suffix)
    {
        await using var f = await CreateSqlFixtureAsync(new ChangeAlertVersion());
        var id = await CreateAlertAsync(f, f.TokenA);
        byte[] originalVersion;
        await using (var db = f.CreateDbContext())
            originalVersion = (await db.PriceAlerts.SingleAsync(a => a.Id == id)).Version;
        Assert.Equal(8, originalVersion.Length);
        f.Clock.Now = f.Clock.Now.AddSeconds(1);
        using var response = await SendAsync(f.Client, method, $"/api/alerts/{id}{suffix}", f.TokenA,
            """{"condition":"Below","targetPrice":180}""");
        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        Assert.Equal("alert_update_conflict", (await BodyAsync(response)).GetProperty("error").GetString());
        await using var verifier = f.CreateDbContext();
        var stored = await verifier.PriceAlerts.SingleAsync(a => a.Id == id);
        Assert.NotEqual(originalVersion, stored.Version);
        Assert.Equal("Active", stored.Status);
        Assert.Equal("Above", stored.Condition);
        Assert.Equal(250m, stored.TargetPrice);
        Assert.Equal(stored.CreatedAtUtc, stored.UpdatedAtUtc);
    }

    private sealed class SqlSmokeFactAttribute : FactAttribute
    {
        public SqlSmokeFactAttribute()
        {
            if (!LocalDbEnabled && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ConnectionVariable)))
                Skip = "Enable STOCKLAB_TEST_LOCALDB=1 on Windows or supply STOCKLAB_PRICE_ALERTS_SQL_CONNECTION.";
        }
    }

    private sealed class LocalDbMonitoringFactAttribute : FactAttribute
    {
        public LocalDbMonitoringFactAttribute()
        {
            if (!LocalDbEnabled)
                Skip = "Enable STOCKLAB_TEST_LOCALDB=1 on Windows to run with a disposable database.";
        }
    }

    private sealed class SqlSmokeTheoryAttribute : TheoryAttribute
    {
        public SqlSmokeTheoryAttribute()
        {
            if (!LocalDbEnabled && string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable(ConnectionVariable)))
                Skip = "Enable STOCKLAB_TEST_LOCALDB=1 on Windows or supply STOCKLAB_PRICE_ALERTS_SQL_CONNECTION.";
        }
    }
}
