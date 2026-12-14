using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Diagnostics;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Interfaces;
using StockLab.Application.Trading;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.Alerts;
using StockLab.Infrastructure.Persistence;

namespace StockLab.UnitTests.Alerts;

public sealed class PriceAlertMonitoringServiceTests
{
    private static readonly DateTimeOffset QuoteTime = new MonitoringClock().GetUtcNow();

    [Fact]
    public async Task Deferred_alert_resumes_at_the_next_capacity_window_and_preserves_the_rule_version()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var first = f.Alert("AAPL", "Above", 500m);
        var second = f.Alert("MSFT", "Above", 500m);
        await f.SeedAsync(first, second);
        var clock = new MonitoringClock();
        clock.Advance(TimeSpan.FromHours(-12));
        var firstCheck = clock.GetUtcNow().UtcDateTime;
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions { DailyQuoteBudget = 24 }), clock);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m, clock.GetUtcNow())));
        var monitor = Service(f, provider, budget, clock);

        await monitor.RunOnceAsync();
        var deferred = await f.Db.PriceAlertMonitoringStates.AsNoTracking().SingleAsync(row => row.PriceAlertId == second.Id);
        Assert.Equal(AlertMonitoringStatus.Deferred, deferred.Status);
        Assert.Equal(AlertMonitoringReason.CapacityWindow, deferred.Reason);
        Assert.Null(deferred.LastSuccessfulCheckAtUtc);
        Assert.Equal(firstCheck.AddHours(1), deferred.NextCheckAtUtc);

        clock.Advance(TimeSpan.FromHours(1));
        await monitor.RunOnceAsync();
        Assert.Equal(new[] { "AAPL", "MSFT" }, provider.Calls);
        var states = await f.Db.PriceAlertMonitoringStates.AsNoTracking().ToDictionaryAsync(row => row.PriceAlertId);
        Assert.Equal(AlertMonitoringStatus.Monitoring, states[second.Id].Status);
        Assert.Equal(clock.GetUtcNow().UtcDateTime, states[second.Id].LastSuccessfulCheckAtUtc);
        Assert.Equal(AlertMonitoringStatus.Deferred, states[first.Id].Status);
        Assert.Equal(firstCheck, states[first.Id].LastSuccessfulCheckAtUtc);
        var stored = await f.Db.PriceAlerts.AsNoTracking().SingleAsync(row => row.Id == first.Id);
        Assert.Equal("Active", stored.Status);
        Assert.Equal(first.Version, stored.Version);
        Assert.Equal(first.UpdatedAtUtc, stored.UpdatedAtUtc);
    }

    [Fact]
    public async Task Failed_quote_retries_after_a_cooldown_and_keeps_the_previous_success()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 500m));
        var clock = new MonitoringClock();
        var firstCheck = clock.GetUtcNow().UtcDateTime;
        var shouldFail = false;
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(
            shouldFail ? null : Quote(symbol, 250m, clock.GetUtcNow())));
        var monitor = Service(f, provider, clock: clock);
        await monitor.RunOnceAsync();

        clock.Advance(TimeSpan.FromMinutes(1));
        shouldFail = true;
        await monitor.RunOnceAsync();
        var unavailable = await f.Db.PriceAlertMonitoringStates.AsNoTracking().SingleAsync();
        Assert.Equal(AlertMonitoringStatus.Unavailable, unavailable.Status);
        Assert.Equal(AlertMonitoringReason.QuoteUnavailable, unavailable.Reason);
        Assert.Equal(firstCheck, unavailable.LastSuccessfulCheckAtUtc);
        Assert.Equal(firstCheck.AddMinutes(6), unavailable.NextCheckAtUtc);

        shouldFail = false;
        clock.Advance(TimeSpan.FromMinutes(4));
        await monitor.RunOnceAsync();
        Assert.Equal(2, provider.Calls.Count);
        clock.Advance(TimeSpan.FromMinutes(1));
        await monitor.RunOnceAsync();
        var recovered = await f.Db.PriceAlertMonitoringStates.AsNoTracking().SingleAsync();
        Assert.Equal(AlertMonitoringStatus.Monitoring, recovered.Status);
        Assert.Null(recovered.Reason);
        Assert.Equal(clock.GetUtcNow().UtcDateTime, recovered.LastSuccessfulCheckAtUtc);
        Assert.Equal(3, provider.Calls.Count);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("exception")]
    [InlineData("currency_mismatch")]
    public async Task Warning_symbols_cannot_forge_multiline_logs(string scenario)
    {
        const string symbol = "AA\nPL\rFORGED\t\u001b\u0085\u2028\u2029";
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert(symbol, "Above", 1m));
        var provider = new QuoteProvider((requested, _) => scenario switch
        {
            "null" => Task.FromResult<StockQuote?>(null),
            "exception" => Task.FromException<StockQuote?>(new InvalidOperationException("private upstream detail")),
            _ => Task.FromResult<StockQuote?>(Quote(requested, 250m) with { Currency = "CAD" })
        });
        using var logs = new MonitoringLogs();
        using var factory = LoggerFactory.Create(builder => builder.AddProvider(logs));
        var clock = new MonitoringClock();
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions()), clock);
        var service = new PriceAlertMonitoringService(f.Db, provider, budget, new MarketQuoteFreshnessPolicy(), clock,
            factory.CreateLogger<PriceAlertMonitoringService>());

        await service.RunOnceAsync();

        Assert.Equal(new[] { symbol }, provider.Calls);
        var warning = Assert.Single(logs.Entries, entry => entry.Level == LogLevel.Warning);
        Assert.Equal("AA?PL?FORGED?????", warning.Fields["Symbol"]);
        Assert.DoesNotContain(warning.Message, character => char.IsControl(character) || character is '\u2028' or '\u2029');
        Assert.Null(warning.Exception);
        Assert.DoesNotContain("private upstream detail", warning.Message);
    }

    [Fact]
    public async Task Daily_budget_is_shared_across_users_symbols_cycles_and_service_scopes()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 1m), f.Alert("AAPL", "Below", 1000m),
            f.Alert("MSFT", "Above", 1m), f.Alert("NVDA", "Above", 1m));
        var clock = new MonitoringClock();
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions { DailyQuoteBudget = 2 }), clock);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m)));

        var first = await Service(f, provider, budget).RunOnceAsync();
        await using var fresh = f.CreateDbContext();
        var second = await new PriceAlertMonitoringService(fresh, provider, budget, new MarketQuoteFreshnessPolicy(), clock,
            NullLogger<PriceAlertMonitoringService>.Instance).RunOnceAsync();

        Assert.Equal(new[] { "AAPL", "MSFT" }, provider.Calls);
        Assert.Equal(4, first.ActiveAlertCount);
        Assert.Equal(3, first.DistinctSymbolCount);
        Assert.Equal(2, first.QuoteCount);
        Assert.Equal(0, first.FailedQuoteCount);
        Assert.Equal(1, first.DeferredSymbolCount);
        Assert.Equal(3, first.Matches.Count);
        Assert.Equal(0, second.QuoteCount);
        Assert.Equal(0, second.FailedQuoteCount);
        Assert.Equal(1, second.DeferredSymbolCount);
        Assert.Empty(second.Matches);
    }

    [Fact]
    public async Task Default_budget_caps_a_full_day_of_minute_cycles()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 500m));
        var clock = new MonitoringClock();
        clock.Advance(TimeSpan.FromHours(-12));
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions()), clock);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m, clock.GetUtcNow())));

        for (var minute = 0; minute < 1440; minute++)
        {
            await Service(f, provider, budget, clock).RunOnceAsync();
            clock.Advance(TimeSpan.FromMinutes(1));
        }

        Assert.Equal(200, provider.Calls.Count);
    }

    [Fact]
    public async Task Next_utc_day_resumes_after_the_last_attempted_symbol()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 500m), f.Alert("MSFT", "Above", 500m), f.Alert("NVDA", "Above", 500m));
        var clock = new MonitoringClock();
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions { DailyQuoteBudget = 2 }), clock);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m, clock.GetUtcNow())));
        await Service(f, provider, budget, clock).RunOnceAsync();
        clock.Advance(TimeSpan.FromHours(12) - TimeSpan.FromTicks(1));
        var beforeMidnight = await Service(f, provider, budget, clock).RunOnceAsync();
        Assert.Equal(3, beforeMidnight.DeferredSymbolCount);

        clock.Advance(TimeSpan.FromTicks(1));
        var nextDay = await Service(f, provider, budget, clock).RunOnceAsync();
        Assert.Equal(1, nextDay.QuoteCount);
        Assert.Equal(2, nextDay.DeferredSymbolCount);

        clock.Advance(TimeSpan.FromHours(12));
        var nextWindow = await Service(f, provider, budget, clock).RunOnceAsync();

        Assert.Equal(new[] { "AAPL", "MSFT", "NVDA", "AAPL" }, provider.Calls);
        Assert.Equal(1, nextWindow.QuoteCount);
        Assert.Equal(2, nextWindow.DeferredSymbolCount);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("exception")]
    public async Task Missing_and_failed_quotes_consume_budget_without_retries(string failure)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 1m));
        var budget = new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions { DailyQuoteBudget = 1 }), new MonitoringClock());
        var provider = new QuoteProvider((_, _) => failure == "null" ? Task.FromResult<StockQuote?>(null)
            : Task.FromException<StockQuote?>(new InvalidOperationException("private upstream detail")));

        var first = await Service(f, provider, budget).RunOnceAsync();
        var second = await Service(f, provider, budget).RunOnceAsync();

        Assert.Equal(new[] { "AAPL" }, provider.Calls);
        Assert.Equal(1, first.FailedQuoteCount);
        Assert.Equal(0, second.FailedQuoteCount);
        Assert.Equal(1, second.DeferredSymbolCount);
    }

    [Fact]
    public async Task Groups_all_users_and_conditions_into_one_lookup_per_symbol()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var userA = Guid.NewGuid();
        var userB = Guid.NewGuid();
        var first = f.Alert("AAPL", "Above", 250m, userA);
        var second = f.Alert("AAPL", "Below", 180m, userA);
        var third = f.Alert("AAPL", "Above", 300m, userB);
        var fourth = f.Alert("MSFT", "Below", 400m);
        await f.SeedAsync(first, second, third, fourth);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, symbol == "AAPL" ? 260m : 399m)));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(new[] { "AAPL", "MSFT" }, provider.Calls.Order());
        Assert.Equal(4, result.ActiveAlertCount);
        Assert.Equal(2, result.DistinctSymbolCount);
        Assert.Equal(2, result.QuoteCount);
        Assert.Equal(0, result.FailedQuoteCount);
        Assert.Equal(new[] { first.Id, fourth.Id }.Order(), result.Matches.Select(m => m.AlertId).Order());
    }

    [Theory]
    [InlineData("Above", "201", true)]
    [InlineData("Above", "200", false)]
    [InlineData("Above", "199", false)]
    [InlineData("Below", "199", true)]
    [InlineData("Below", "200", false)]
    [InlineData("Below", "201", false)]
    [InlineData("Above", "200.00004", false)]
    [InlineData("Above", "200.00005", true)]
    [InlineData("Below", "199.99996", false)]
    [InlineData("Below", "199.99994", true)]
    public async Task Conditions_are_strict(string condition, string observedPrice, bool matches)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", condition, 200m));
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, decimal.Parse(observedPrice, CultureInfo.InvariantCulture))));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(matches ? 1 : 0, result.Matches.Count);
        Assert.Equal(new[] { "AAPL" }, provider.Calls);
        var stored = await f.Db.PriceAlerts.AsNoTracking().SingleAsync();
        Assert.Equal(matches ? "Triggered" : "Active", stored.Status);
    }

    [Theory]
    [InlineData(-10, -5)] // The observation predates the alert's last edit.
    [InlineData(5, -10)] // The observation is in the future.
    [InlineData(0, 5)] // The alert's activation timestamp is in the future.
    public async Task Quote_outside_the_alerts_active_time_window_cannot_trigger_it(int observedSeconds, int editSeconds)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var clock = new MonitoringClock();
        var alert = f.Alert("AAPL", "Above", 200m);
        alert.UpdatedAtUtc = clock.GetUtcNow().UtcDateTime.AddSeconds(editSeconds);
        await f.SeedAsync(alert);
        var quote = Quote("AAPL", 250m, clock.GetUtcNow().AddSeconds(observedSeconds));
        var provider = new QuoteProvider((_, _) => Task.FromResult<StockQuote?>(quote));

        var result = await Service(f, provider, clock: clock).RunOnceAsync();

        Assert.Empty(result.Matches);
        var stored = await f.Db.PriceAlerts.AsNoTracking().SingleAsync();
        Assert.Equal("Active", stored.Status);
        Assert.Null(stored.TriggeredPrice);
        Assert.Null(stored.QuoteSource);
        Assert.Null(stored.QuoteObservedAtUtc);
    }

    [Fact]
    public async Task Evaluates_every_condition_with_the_same_quote()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var above = f.Alert("AAPL", "Above", 200m);
        var below = f.Alert("AAPL", "Below", 300m);
        await f.SeedAsync(above, below, f.Alert("AAPL", "Above", 300m), f.Alert("AAPL", "Below", 200m));
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m)));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(new[] { above.Id, below.Id }.Order(), result.Matches.Select(m => m.AlertId).Order());
        Assert.Equal(new[] { "AAPL" }, provider.Calls);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Disabled_and_triggered_alerts_never_cause_lookups(bool includeActive)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var disabled = f.Alert("MSFT", "Above", 1m);
        disabled.Status = "Disabled";
        var triggered = f.Alert("NVDA", "Above", 1m);
        triggered.Status = "Triggered";
        triggered.TriggeredPrice = 2m;
        triggered.TriggeredAtUtc = triggered.CreatedAtUtc.AddMinutes(1);
        await f.SeedAsync(disabled, triggered);
        if (includeActive) await f.SeedAsync(f.Alert("AAPL", "Above", 1m));
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m)));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(includeActive ? new[] { "AAPL" } : [], provider.Calls);
        Assert.Equal(includeActive ? 1 : 0, result.ActiveAlertCount);
        Assert.Equal(includeActive ? 1 : 0, result.DistinctSymbolCount);
        Assert.Equal(includeActive ? 1 : 0, result.QuoteCount);
        Assert.Equal(includeActive ? 1 : 0, result.Matches.Count);
    }

    [Fact]
    public async Task Empty_database_causes_no_market_data_calls()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var provider = new QuoteProvider((_, _) => throw new InvalidOperationException("Unexpected lookup"));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Empty(provider.Calls);
        Assert.Equal(0, result.ActiveAlertCount);
        Assert.Equal(0, result.DistinctSymbolCount);
        Assert.Equal(0, result.QuoteCount);
        Assert.Equal(0, result.FailedQuoteCount);
        Assert.Empty(result.Matches);
    }

    [Theory]
    [InlineData("null")]
    [InlineData("exception")]
    [InlineData("provider_cancellation")]
    public async Task Failed_symbol_does_not_prevent_later_symbols_from_matching(string failure)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var msft = f.Alert("MSFT", "Above", 399m);
        await f.SeedAsync(f.Alert("AAPL", "Below", 100m), msft);
        var provider = new QuoteProvider((symbol, _) => symbol == "MSFT"
            ? Task.FromResult<StockQuote?>(Quote(symbol, 400m))
            : failure switch
            {
                "null" => Task.FromResult<StockQuote?>(null),
                "provider_cancellation" => Task.FromException<StockQuote?>(new OperationCanceledException()),
                _ => Task.FromException<StockQuote?>(new InvalidOperationException("private upstream detail"))
            });

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(msft.Id, Assert.Single(result.Matches).AlertId);
        Assert.Equal(new[] { "AAPL", "MSFT" }, provider.Calls);
        Assert.Equal(1, result.QuoteCount);
        Assert.Equal(1, result.FailedQuoteCount);
    }

    [Fact]
    public async Task Currency_mismatch_skips_only_alerts_in_another_currency()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var cad = f.Alert("AAPL", "Above", 1m);
        cad.Currency = "CAD";
        await f.SeedAsync(f.Alert("AAPL", "Above", 1m), cad);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m) with { Currency = "CAD" }));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(cad.Id, Assert.Single(result.Matches).AlertId);
        Assert.Equal(new[] { "AAPL" }, provider.Calls);
        Assert.Equal(1, result.QuoteCount);
        Assert.Equal(0, result.FailedQuoteCount);
    }

    [Fact]
    public async Task Match_persists_the_exact_trigger_and_cannot_be_repeated()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var clock = new MonitoringClock();
        var observedAtUtc = clock.GetUtcNow().AddMinutes(-1);
        var alert = f.Alert("AAPL", "Above", 999999999999999.9998m);
        alert.UpdatedAtUtc = observedAtUtc.UtcDateTime;
        await f.SeedAsync(alert);
        var quote = Quote("AAPL", 999999999999999.9999m, observedAtUtc);
        var provider = new QuoteProvider((_, _) => Task.FromResult<StockQuote?>(quote));

        var service = Service(f, provider, clock: clock);
        var result = await service.RunOnceAsync();

        var match = Assert.Single(result.Matches);
        Assert.Equal(alert.Id, match.AlertId);
        Assert.Equal(alert.UserId, match.UserId);
        Assert.Equal("AAPL", match.Symbol);
        Assert.Equal("USD", match.Currency);
        Assert.Equal("Above", match.Condition);
        Assert.Equal(999999999999999.9998m, match.TargetPrice);
        Assert.Equal(999999999999999.9999m, match.ObservedPrice);
        Assert.Equal(observedAtUtc, match.ObservedAtUtc);
        Assert.Empty(f.Db.ChangeTracker.Entries());
        Assert.Equal(0, await f.Db.SaveChangesAsync());
        await using var fresh = f.CreateDbContext();
        var stored = await fresh.PriceAlerts.AsNoTracking().SingleAsync();
        Assert.Equal("Triggered", stored.Status);
        Assert.Equal(999999999999999.9999m, stored.TriggeredPrice);
        Assert.Equal("TwelveData", stored.QuoteSource);
        Assert.Equal(observedAtUtc, stored.QuoteObservedAtUtc);
        var triggeredAt = Assert.IsType<DateTime>(stored.TriggeredAtUtc);
        Assert.Equal(clock.GetUtcNow().UtcDateTime, triggeredAt);
        Assert.Equal(triggeredAt, stored.UpdatedAtUtc);
        Assert.Equal(alert.CreatedAtUtc, stored.CreatedAtUtc);

        Assert.Empty((await service.RunOnceAsync()).Matches);
        Assert.Single(provider.Calls);
        Assert.Equal(triggeredAt, (await fresh.PriceAlerts.AsNoTracking().SingleAsync()).TriggeredAtUtc);
        var message = await fresh.DomainEventOutbox.SingleAsync();
        Assert.Equal("PriceAlertTriggered", message.EventType);
        Assert.Contains(alert.Id.ToString(), message.Body);
        Assert.Contains("999999999999999.9999", message.Body);
    }

    [Fact]
    public async Task Alert_remains_active_if_event_cannot_be_persisted()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 100m));
        await f.Db.Database.ExecuteSqlRawAsync("""
            CREATE TRIGGER reject_event BEFORE INSERT ON DomainEventOutbox
            BEGIN SELECT RAISE(ABORT, 'Outbox failure'); END;
            """);
        var provider = new QuoteProvider((_, _) => Task.FromResult<StockQuote?>(Quote("AAPL", 200m, QuoteTime)));
        await Assert.ThrowsAsync<DbUpdateException>(() => Service(f, provider).RunOnceAsync());
        Assert.Equal("Active", (await f.Db.PriceAlerts.AsNoTracking().SingleAsync()).Status);
        Assert.False(await f.Db.DomainEventOutbox.AnyAsync());
    }

    [Theory]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("0.00004")]
    [InlineData("1000000000000000")]
    public async Task Quotes_that_cannot_be_stored_leave_their_alerts_active_and_the_cycle_continues(string price)
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        var valid = f.Alert("MSFT", "Above", 1m);
        await f.SeedAsync(f.Alert("AAPL", "Below", 1m), f.Alert("AAPL", "Above", 1m), valid);
        var invalidPrice = decimal.Parse(price, CultureInfo.InvariantCulture);
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(
            Quote(symbol, symbol == "AAPL" ? invalidPrice : 250.12345m)));

        var result = await Service(f, provider).RunOnceAsync();

        Assert.Equal(valid.Id, Assert.Single(result.Matches).AlertId);
        var rows = await f.Db.PriceAlerts.AsNoTracking().ToArrayAsync();
        Assert.All(rows.Where(alert => alert.Symbol == "AAPL"), alert => Assert.Equal("Active", alert.Status));
        Assert.Equal(250.1235m, Assert.Single(rows, alert => alert.Id == valid.Id).TriggeredPrice);
    }

    [Fact]
    public async Task Sql_reads_only_active_alert_projection_without_user_navigation()
    {
        var commands = new ReadCommands();
        await using var f = await MonitoringDatabase.CreateAsync(commands);
        await f.SeedAsync(f.Alert("AAPL", "Above", 1m));
        commands.Text.Clear();
        var provider = new QuoteProvider((symbol, _) => Task.FromResult<StockQuote?>(Quote(symbol, 250m)));

        await Service(f, provider).RunOnceAsync();

        var sql = Assert.Single(commands.Text, command => command.StartsWith("SELECT", StringComparison.Ordinal));
        Assert.Single(commands.Text, command => command.StartsWith("INSERT INTO \"DomainEventOutbox\"", StringComparison.Ordinal));
        Assert.Contains("WHERE", sql);
        Assert.Contains("Active", sql);
        Assert.DoesNotContain("JOIN \"Users\"", sql);
        Assert.DoesNotContain("TriggeredPrice", sql);
        Assert.DoesNotContain("TriggeredAtUtc", sql);
        Assert.DoesNotContain("QuoteSource", sql);
        Assert.DoesNotContain("QuoteObservedAtUtc", sql);
        Assert.DoesNotContain("CreatedAtUtc", sql);
        Assert.Contains("UpdatedAtUtc", sql);
        Assert.Contains("Version", sql);
        Assert.Empty(f.Db.ChangeTracker.Entries());
    }

    [Fact]
    public async Task Shutdown_cancellation_propagates_and_stops_further_lookups()
    {
        await using var f = await MonitoringDatabase.CreateAsync();
        await f.SeedAsync(f.Alert("AAPL", "Above", 1m), f.Alert("MSFT", "Above", 1m));
        using var cancellation = new CancellationTokenSource();
        var provider = new QuoteProvider((_, ct) =>
        {
            Assert.Equal(cancellation.Token, ct);
            cancellation.Cancel();
            return Task.FromCanceled<StockQuote?>(ct);
        });

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Service(f, provider).RunOnceAsync(cancellation.Token));

        Assert.Equal(new[] { "AAPL" }, provider.Calls);
    }

    private static PriceAlertMonitoringService Service(MonitoringDatabase f, IMarketDataProvider provider,
        PriceAlertMonitoringBudget? budget = null, TimeProvider? clock = null)
    {
        clock ??= new MonitoringClock();
        return new PriceAlertMonitoringService(f.Db, provider,
            budget ?? new PriceAlertMonitoringBudget(Options.Create(new PriceAlertMonitoringOptions()), clock),
            new MarketQuoteFreshnessPolicy(), clock, NullLogger<PriceAlertMonitoringService>.Instance);
    }

    private static StockQuote Quote(string symbol, decimal price, DateTimeOffset? observedAtUtc = null) =>
        new(symbol, "USD", price, null, null, null, observedAtUtc ?? QuoteTime, IsMarketOpen: true)
        {
            Source = QuoteSource.TwelveData
        };

    private sealed class QuoteProvider(Func<string, CancellationToken, Task<StockQuote?>> getQuote) : IMarketDataProvider
    {
        public List<string> Calls { get; } = [];
        public Task<StockQuote?> GetQuoteAsync(string symbol, CancellationToken cancellationToken = default)
        {
            Calls.Add(symbol);
            return getQuote(symbol, cancellationToken);
        }
        public Task<IReadOnlyList<StockSearchResult>> SearchStocksAsync(string query, CancellationToken cancellationToken = default) => throw new NotSupportedException();
        public Task<StockHistory?> GetHistoryAsync(StockHistoryRequest request, CancellationToken cancellationToken = default) => throw new NotSupportedException();
    }

    private sealed class ReadCommands : DbCommandInterceptor
    {
        public List<string> Text { get; } = [];
        public override ValueTask<InterceptionResult<DbDataReader>> ReaderExecutingAsync(DbCommand command, CommandEventData eventData,
            InterceptionResult<DbDataReader> result, CancellationToken cancellationToken = default)
        {
            Text.Add(command.CommandText);
            return ValueTask.FromResult(result);
        }
    }
}

internal sealed class MonitoringDatabase : IAsyncDisposable
{
    private readonly SqliteConnection connection;
    public DbContextOptions<StockLabDbContext> Options { get; }
    public StockLabDbContext Db { get; }
    private static readonly DateTime CreatedAt = new(2026, 8, 1, 0, 0, 0, DateTimeKind.Utc);

    private MonitoringDatabase(SqliteConnection connection, DbContextOptions<StockLabDbContext> options)
    {
        this.connection = connection;
        Options = options;
        Db = CreateDbContext();
    }

    public static async Task<MonitoringDatabase> CreateAsync(params IInterceptor[] interceptors)
    {
        var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync();
        var options = new DbContextOptionsBuilder<StockLabDbContext>().UseSqlite(connection).AddInterceptors(interceptors).Options;
        var database = new MonitoringDatabase(connection, options);
        await database.Db.Database.EnsureCreatedAsync();
        return database;
    }

    public PriceAlert Alert(string symbol, string condition, decimal targetPrice, Guid? userId = null) => new()
    {
        Id = Guid.NewGuid(), UserId = userId ?? Guid.NewGuid(), Symbol = symbol, Condition = condition,
        TargetPrice = targetPrice, Currency = "USD", Status = "Active", CreatedAtUtc = CreatedAt,
        UpdatedAtUtc = CreatedAt, Version = Guid.NewGuid().ToByteArray()
    };

    public async Task SeedAsync(params PriceAlert[] alerts)
    {
        var existing = await Db.Users.Select(u => u.Id).ToArrayAsync();
        foreach (var userId in alerts.Select(a => a.UserId).Distinct().Except(existing))
        {
            Db.Users.Add(new User
            {
                Id = userId, DisplayName = "Monitoring test", Email = $"{userId:N}@example.com",
                NormalizedEmail = $"{userId:N}@EXAMPLE.COM", PasswordHash = "test-only",
                CreatedAtUtc = CreatedAt, UpdatedAtUtc = CreatedAt, Version = []
            });
        }
        foreach (var alert in alerts)
            alert.MonitoringState ??= new PriceAlertMonitoringState();
        Db.PriceAlerts.AddRange(alerts);
        await Db.SaveChangesAsync();
        Db.ChangeTracker.Clear();
    }

    public StockLabDbContext CreateDbContext() => new SqliteMonitoringDbContext(Options);
    public async ValueTask DisposeAsync()
    {
        await Db.DisposeAsync();
        await connection.DisposeAsync();
    }

    internal sealed class SqliteMonitoringDbContext(DbContextOptions<StockLabDbContext> options) : StockLabDbContext(options)
    {
        protected override void OnModelCreating(ModelBuilder modelBuilder)
        {
            base.OnModelCreating(modelBuilder);
            modelBuilder.Entity<User>().Property(u => u.Version).ValueGeneratedNever();
            modelBuilder.Entity<Portfolio>().Property(p => p.Version).ValueGeneratedNever();
            modelBuilder.Entity<PriceAlert>().Property(a => a.Version).ValueGeneratedNever();
            // SQLite NUMERIC affinity rounds high-precision decimals through floating point.
            // Store text in this test database so it preserves SQL Server's decimal contract.
            modelBuilder.Entity<PriceAlert>().Property(a => a.TargetPrice).HasColumnType("TEXT");
            modelBuilder.Entity<PriceAlert>().Property(a => a.TriggeredPrice).HasColumnType("TEXT");
        }
    }
}
