using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using StockLab.Application.Alerts;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Exceptions;
using StockLab.Application.Interfaces;
using StockLab.Application.Trading;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.Persistence;
using StockLab.Domain.Events;
using StockLab.Infrastructure.Events;

namespace StockLab.Infrastructure.Alerts;

public sealed class PriceAlertMonitoringService(
    StockLabDbContext dbContext,
    IMarketDataProvider marketDataProvider,
    PriceAlertMonitoringBudget budget,
    MarketQuoteFreshnessPolicy quoteFreshnessPolicy,
    TimeProvider timeProvider,
    ILogger<PriceAlertMonitoringService> logger) : IPriceAlertMonitoringService
{
    public async Task<PriceAlertMonitoringResult> RunOnceAsync(CancellationToken cancellationToken = default)
    {
        var cycleStartedAtUtc = timeProvider.GetUtcNow().UtcDateTime;
        var alerts = await dbContext.PriceAlerts.AsNoTracking()
            .Where(alert => alert.Status == "Active")
            .Select(alert => new ActiveAlert(alert.Id, alert.UserId, alert.Symbol, alert.Currency,
                alert.Condition, alert.TargetPrice, alert.UpdatedAtUtc, alert.Version, alert.MonitoringState))
            .ToArrayAsync(cancellationToken);
        var groups = alerts.GroupBy(alert => alert.Symbol, StringComparer.Ordinal).ToArray();
        var matches = new List<PriceAlertMatch>();
        var quoteCount = 0;
        var failedQuoteCount = 0;
        var deferredSymbolCount = 0;
        var lastAttemptedSymbol = budget.LastAttemptedSymbol;

        // Resume after the last attempted symbol so a partial cycle does not starve later symbols.
        foreach (var group in groups.OrderBy(group => string.CompareOrdinal(group.Key, lastAttemptedSymbol) <= 0 ? 1 : 0)
                     .ThenBy(group => group.Key, StringComparer.Ordinal))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var admission = budget.Reserve(group.Key);
            if (admission.Reason is { } refusal)
            {
                deferredSymbolCount++;
                var status = refusal is AlertMonitoringReason.BudgetExhausted or AlertMonitoringReason.CapacityWindow
                    ? AlertMonitoringStatus.Deferred : AlertMonitoringStatus.Unavailable;
                await RecordGroupAsync(group, cycleStartedAtUtc, status, admission, cancellationToken);
                continue;
            }
            var logSymbol = string.Concat(group.Key.Select(character =>
                char.IsControl(character) || character is '\u2028' or '\u2029' ? '?' : character));
            StockQuote? quote;
            try
            {
                quote = await marketDataProvider.GetQuoteAsync(group.Key, cancellationToken);
                cancellationToken.ThrowIfCancellationRequested();
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception exception)
            {
                failedQuoteCount++;
                // Upstream exceptions may contain credentials or raw response data.
                logger.LogWarning("Price alert quote lookup failed for {Symbol}; continuing the cycle.", logSymbol);
                var reason = exception is MarketDataRateLimitException
                    or MarketDataProviderException { Category: MarketDataProviderFailure.UpstreamRateLimited }
                    ? AlertMonitoringReason.RateLimited : AlertMonitoringReason.QuoteUnavailable;
                await RecordGroupAsync(group, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                    budget.BackOff(group.Key, reason), cancellationToken);
                continue;
            }

            if (quote is null)
            {
                failedQuoteCount++;
                logger.LogWarning("Price alert quote unavailable for {Symbol}; skipping the symbol.", logSymbol);
                await RecordGroupAsync(group, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                    budget.BackOff(group.Key, AlertMonitoringReason.QuoteUnavailable), cancellationToken);
                continue;
            }

            quoteCount++;
            if (!PriceAlertValidation.TryNormalizePrice(quote.Price, out var triggerPrice))
            {
                logger.LogWarning("Price alert quote price out of range for {Symbol}; skipping the symbol.", logSymbol);
                await RecordGroupAsync(group, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                    budget.BackOff(group.Key, AlertMonitoringReason.QuoteIneligible), cancellationToken);
                continue;
            }

            var detectedAt = timeProvider.GetUtcNow();
            var triggeredAtUtc = detectedAt.UtcDateTime;
            var eligibility = quoteFreshnessPolicy.Evaluate(quote, detectedAt);
            if (eligibility != QuoteActionStatus.Eligible || group.All(alert => quote.AsOfUtc.UtcDateTime < alert.UpdatedAtUtc))
            {
                var reason = eligibility == QuoteActionStatus.MarketClosed
                    ? AlertMonitoringReason.MarketClosed : AlertMonitoringReason.QuoteIneligible;
                await RecordGroupAsync(group, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                    budget.BackOff(group.Key, reason), cancellationToken);
                continue;
            }
            var quoteSource = quote.Source?.ToString();
            var quoteObservedAtUtc = quote.AsOfUtc.ToUniversalTime();
            var currencyMismatchCount = 0;
            foreach (var alert in group)
            {
                if (!string.Equals(alert.Currency, quote.Currency, StringComparison.OrdinalIgnoreCase))
                {
                    currencyMismatchCount++;
                    await RecordStateAsync(alert, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                        new(AlertMonitoringReason.CurrencyMismatch, null), null, cancellationToken);
                    continue;
                }

                if (quoteObservedAtUtc.UtcDateTime < alert.UpdatedAtUtc)
                {
                    await RecordStateAsync(alert, cycleStartedAtUtc, AlertMonitoringStatus.Unavailable,
                        new(AlertMonitoringReason.QuoteIneligible, null), null, cancellationToken);
                    continue;
                }

                var conditionReached = alert.Condition switch
                {
                    "Above" => triggerPrice > alert.TargetPrice,
                    "Below" => triggerPrice < alert.TargetPrice,
                    _ => false
                };
                if (!conditionReached)
                {
                    await RecordStateAsync(alert, cycleStartedAtUtc, AlertMonitoringStatus.Monitoring,
                        default, triggeredAtUtc, cancellationToken);
                    continue;
                }

                // A state change or edit since the read invalidates this evaluation, even if the alert is active again.
                await using var transaction = await dbContext.Database.BeginTransactionAsync(cancellationToken);
                var written = await dbContext.PriceAlerts
                    .Where(current => current.Id == alert.Id && current.Status == "Active" && current.Version == alert.Version)
                    .ExecuteUpdateAsync(setters => setters
                        .SetProperty(current => current.Status, "Triggered")
                        .SetProperty(current => current.TriggeredPrice, triggerPrice)
                        .SetProperty(current => current.TriggeredAtUtc, triggeredAtUtc)
                        .SetProperty(current => current.QuoteSource, quoteSource)
                        .SetProperty(current => current.QuoteObservedAtUtc, quoteObservedAtUtc)
                        .SetProperty(current => current.UpdatedAtUtc, triggeredAtUtc), cancellationToken);
                if (written != 1) continue;

                var entry = dbContext.DomainEventOutbox.Add(OutboxMessage.Create(Guid.NewGuid(), triggeredAtUtc,
                    new PriceAlertTriggered(alert.Id, alert.UserId, alert.Symbol, alert.Currency,
                        alert.Condition, alert.TargetPrice, triggerPrice, quoteObservedAtUtc)));
                try
                {
                    await dbContext.SaveChangesAsync(cancellationToken);
                    await transaction.CommitAsync(cancellationToken);
                }
                finally
                {
                    entry.State = EntityState.Detached;
                }
                matches.Add(new PriceAlertMatch(alert.Id, alert.UserId, alert.Symbol, alert.Currency,
                    alert.Condition, alert.TargetPrice, quote.Price, quoteObservedAtUtc));
            }

            if (currencyMismatchCount > 0)
            {
                logger.LogWarning("Price alert currency mismatch for {Symbol}; skipped {AlertCount} alerts.",
                    logSymbol, currencyMismatchCount);
            }
        }

        var result = new PriceAlertMonitoringResult(alerts.Length, groups.Length, quoteCount, failedQuoteCount, matches.AsReadOnly(), deferredSymbolCount);
        logger.LogInformation(
            "Price alert monitoring: {ActiveAlertCount} active alerts, {DistinctSymbolCount} distinct symbols, {QuoteCount} quotes retrieved, {MatchCount} triggers recorded, {FailedQuoteCount} failures, {DeferredSymbolCount} symbols deferred by capacity or cooldown.",
            result.ActiveAlertCount, result.DistinctSymbolCount, result.QuoteCount, result.Matches.Count, result.FailedQuoteCount, result.DeferredSymbolCount);
        return result;
    }

    private async Task RecordGroupAsync(IEnumerable<ActiveAlert> alerts, DateTime cycleStartedAtUtc,
        AlertMonitoringStatus status, QuoteAdmission admission, CancellationToken cancellationToken)
    {
        foreach (var alert in alerts)
            await RecordStateAsync(alert, cycleStartedAtUtc, status, admission, null, cancellationToken);
    }

    private async Task RecordStateAsync(ActiveAlert alert, DateTime cycleStartedAtUtc, AlertMonitoringStatus status,
        QuoteAdmission admission, DateTime? lastSuccessfulCheckAtUtc, CancellationToken cancellationToken)
    {
        var previous = alert.MonitoringState;
        if (lastSuccessfulCheckAtUtc is null && previous?.AlertVersion is not null
            && previous.AlertVersion.AsSpan().SequenceEqual(alert.Version) && previous.AlertUpdatedAtUtc == alert.UpdatedAtUtc
            && previous.Status == status && previous.Reason == admission.Reason && previous.NextCheckAtUtc == admission.NextCheckAtUtc)
            return;

        // Keep operational writes separate from the rule's rowversion and reject results for obsolete revisions.
        await dbContext.PriceAlertMonitoringStates
            .Where(state => state.PriceAlertId == alert.Id && state.PriceAlert.Status == "Active"
                && state.PriceAlert.Version == alert.Version && state.PriceAlert.UpdatedAtUtc == alert.UpdatedAtUtc
                && (state.CycleStartedAtUtc == null || state.CycleStartedAtUtc <= cycleStartedAtUtc
                    || state.AlertVersion != alert.Version || state.AlertUpdatedAtUtc != alert.UpdatedAtUtc))
            .ExecuteUpdateAsync(setters => setters
                .SetProperty(state => state.AlertVersion, alert.Version)
                .SetProperty(state => state.AlertUpdatedAtUtc, alert.UpdatedAtUtc)
                .SetProperty(state => state.Status, status)
                .SetProperty(state => state.Reason, admission.Reason)
                .SetProperty(state => state.CycleStartedAtUtc, cycleStartedAtUtc)
                .SetProperty(state => state.LastSuccessfulCheckAtUtc, state => lastSuccessfulCheckAtUtc ??
                    (state.AlertVersion == alert.Version && state.AlertUpdatedAtUtc == alert.UpdatedAtUtc
                        ? state.LastSuccessfulCheckAtUtc : null))
                .SetProperty(state => state.NextCheckAtUtc, admission.NextCheckAtUtc), cancellationToken);
    }

    private sealed record ActiveAlert(Guid Id, Guid UserId, string Symbol, string Currency, string Condition,
        decimal TargetPrice, DateTime UpdatedAtUtc, byte[] Version, PriceAlertMonitoringState? MonitoringState);
}
