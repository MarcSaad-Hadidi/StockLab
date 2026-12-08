using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Threading.Channels;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.AspNetCore.WebUtilities;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StockLab.Application.Interfaces;
using StockLab.Infrastructure.Alerts;
using StockLab.Infrastructure.MarketData;
using StockLab.Infrastructure.Persistence;
using StockLab.UnitTests.MarketData;
using Xunit.Abstractions;

namespace StockLab.UnitTests.Alerts;

public sealed class PriceAlertMonitoringCompositionTests(ITestOutputHelper output)
{
    [Theory]
    [InlineData("TwelveData", false, null, 200, 2, 3, 0)]
    [InlineData("TwelveData", false, true, 200, 2, 3, 0)]
    [InlineData("TwelveData", false, false, 200, 0, 0, 0)]
    [InlineData("Mock", false, null, 200, 0, 0, 0)]
    [InlineData("Mock", false, true, 200, 0, 0, 0)]
    [InlineData("Mock", true, null, 200, 2, 3, 0)]
    [InlineData("Mock", true, true, 200, 2, 3, 0)]
    [InlineData("Mock", true, false, 200, 0, 0, 0)]
    [InlineData("Mock", true, null, 1, 1, 2, 1)]
    public async Task Api_honors_monitoring_switch_and_simulation_permission(
        string provider, bool allowSimulatedData, bool? enabled, int dailyBudget,
        int expectedQuotes, int expectedMatches, int expectedDeferred)
    {
        await using var database = await MonitoringDatabase.CreateAsync();
        await database.SeedAsync(database.Alert("AAPL", "Above", 1m), database.Alert("AAPL", "Below", 1000m),
            database.Alert("MSFT", "Above", 1m));
        var clock = new MonitoringClock();
        using var logs = new MonitoringLogs();
        using var requests = new TwelveDataProviderTests.Handler
        {
            Respond = (request, _) =>
            {
                Assert.Equal("/quote", request.RequestUri!.AbsolutePath);
                return Task.FromResult(new HttpResponseMessage
                {
                    Content = JsonContent.Create(new
                    {
                        symbol = QueryHelpers.ParseQuery(request.RequestUri.Query)["symbol"].ToString(),
                        currency = "USD",
                        close = "204.50",
                        last_quote_at = clock.GetUtcNow().ToUnixTimeSeconds(),
                        is_market_open = true
                    })
                });
            }
        };
        await using var application = new WebApplicationFactory<Program>().WithWebHostBuilder(builder =>
        {
            builder.UseEnvironment("Testing");
            builder.ConfigureAppConfiguration((_, configuration) =>
            {
                configuration.Sources.Clear();
                var settings = new Dictionary<string, string?>
                {
                    ["ConnectionStrings:StockLab"] = "Server=localhost;Database=MonitoringSmokeNeverUsed;Integrated Security=true;TrustServerCertificate=true",
                    ["Jwt:Issuer"] = "StockLab.Api.Tests",
                    ["Jwt:Audience"] = "StockLab.Tests",
                    ["Jwt:SigningKey"] = "MONITORING-TEST-ONLY-SIGNING-KEY-AT-LEAST-32",
                    ["MarketData:Provider"] = provider,
                    ["MarketData:AllowSimulatedData"] = allowSimulatedData.ToString(),
                    ["TwelveData:Keys:Website"] = "WEBSITE-TEST-KEY",
                    ["PortfolioPerformanceCapture:Enabled"] = "false",
                    ["PriceAlertMonitoring:Interval"] = "00:00:17",
                    ["PriceAlertMonitoring:DailyQuoteBudget"] = dailyBudget.ToString(System.Globalization.CultureInfo.InvariantCulture)
                };
                if (enabled.HasValue)
                    settings["PriceAlertMonitoring:Enabled"] = enabled.Value.ToString();
                configuration.AddInMemoryCollection(settings);
            });
            builder.ConfigureTestServices(services =>
            {
                services.RemoveAll<DbContextOptions<StockLabDbContext>>();
                services.RemoveAll<DbContextOptions>();
                services.RemoveAll<StockLabDbContext>();
                services.AddSingleton(database.Options);
                services.AddScoped<StockLabDbContext, MonitoringDatabase.SqliteMonitoringDbContext>();
                services.RemoveAll<TimeProvider>();
                services.AddSingleton<TimeProvider>(clock);
                services.AddHttpClient(TwelveDataProvider.ClientName).ConfigurePrimaryHttpMessageHandler(() => requests);
                services.AddLogging(logging => logging.AddProvider(logs));
            });
        });
        using var client = application.CreateClient();
        Assert.IsType<CachingMarketDataProvider>(application.Services.GetRequiredService<IMarketDataProvider>());
        var terminal = application.Services.GetRequiredKeyedService<IMarketDataProvider>("Terminal");
        Assert.IsType(provider == "Mock" ? typeof(MockMarketDataProvider) : typeof(TwelveDataProvider), terminal);
        Assert.Equal(expectedQuotes > 0, application.Services.GetRequiredService<IOptions<PriceAlertMonitoringOptions>>().Value.Enabled);

        if (expectedQuotes == 0)
        {
            var worker = Assert.Single(application.Services.GetServices<IHostedService>().OfType<PriceAlertMonitoringWorker>());
            await worker.ExecuteTask!.WaitAsync(TimeSpan.FromSeconds(5));
            clock.Advance(TimeSpan.FromSeconds(17));
            await using var untouched = database.CreateDbContext();
            Assert.Equal(3, await untouched.PriceAlerts.CountAsync(alert => alert.Status == "Active"));
            Assert.False(clock.TimerCreated.Task.IsCompleted);
            Assert.Null(application.Services.GetRequiredService<PriceAlertMonitoringBudget>().LastAttemptedSymbol);
            Assert.Empty(requests.Requests);
            Assert.Empty(logs.Entries);
            return;
        }

        await clock.TimerCreated.Task.WaitAsync(TimeSpan.FromSeconds(5));
        clock.Advance(TimeSpan.FromSeconds(17));
        var summary = await logs.Summaries.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));

        output.WriteLine(summary.Message);
        Assert.Equal(3, summary.Fields["ActiveAlertCount"]);
        Assert.Equal(2, summary.Fields["DistinctSymbolCount"]);
        Assert.Equal(expectedQuotes, summary.Fields["QuoteCount"]);
        Assert.Equal(expectedMatches, summary.Fields["MatchCount"]);
        Assert.Equal(0, summary.Fields["FailedQuoteCount"]);
        Assert.Equal(expectedDeferred, summary.Fields["DeferredSymbolCount"]);
        Assert.Equal(provider == "TwelveData" ? expectedQuotes : 0, requests.Requests.Count);
        Assert.Single(logs.Entries);
        clock.Advance(TimeSpan.FromSeconds(17));
        var nextSummary = await logs.Summaries.Reader.ReadAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(expectedDeferred, nextSummary.Fields["ActiveAlertCount"]);
        Assert.Equal(0, nextSummary.Fields["QuoteCount"]);
        Assert.Equal(0, nextSummary.Fields["MatchCount"]);
        Assert.Equal(expectedDeferred, nextSummary.Fields["DeferredSymbolCount"]);
        Assert.Equal(0, nextSummary.Fields["FailedQuoteCount"]);

        await using var db = database.CreateDbContext();
        var alerts = await db.PriceAlerts.AsNoTracking().ToArrayAsync();
        var triggered = alerts.Where(alert => alert.Status == "Triggered").ToArray();
        Assert.Equal(expectedMatches, triggered.Length);
        Assert.All(triggered, alert =>
        {
            Assert.True(alert.TriggeredPrice > 0);
            Assert.Equal(new DateTime(2026, 10, 4, 12, 0, 17, DateTimeKind.Utc), alert.TriggeredAtUtc);
            Assert.Equal(alert.TriggeredAtUtc, alert.UpdatedAtUtc);
        });
        Assert.All(alerts.Except(triggered), alert =>
        {
            Assert.Equal("Active", alert.Status);
            Assert.Null(alert.TriggeredPrice);
            Assert.Null(alert.TriggeredAtUtc);
        });
    }
}

internal sealed class MonitoringLogs : ILoggerProvider
{
    public sealed record Entry(LogLevel Level, string Message, IReadOnlyDictionary<string, object?> Fields, Exception? Exception);
    public ConcurrentQueue<Entry> Entries { get; } = new();
    public Channel<Entry> Summaries { get; } = Channel.CreateUnbounded<Entry>();
    public ILogger CreateLogger(string categoryName) => new CollectorLogger(this, categoryName);
    public void Dispose() { }

    private sealed class CollectorLogger(MonitoringLogs logs, string category) : ILogger
    {
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(LogLevel logLevel) => true;
        public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
        {
            if (!category.StartsWith("StockLab.Infrastructure.Alerts.PriceAlertMonitoring", StringComparison.Ordinal)) return;
            var fields = state is IEnumerable<KeyValuePair<string, object?>> values
                ? values.ToDictionary(pair => pair.Key, pair => pair.Value) : new Dictionary<string, object?>();
            var entry = new Entry(logLevel, formatter(state, exception), fields, exception);
            logs.Entries.Enqueue(entry);
            if (logLevel == LogLevel.Information) logs.Summaries.Writer.TryWrite(entry);
        }
    }
}
