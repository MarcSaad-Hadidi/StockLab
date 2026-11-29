using Microsoft.Extensions.Options;
using StockLab.Domain.Entities;

namespace StockLab.Infrastructure.Alerts;

public sealed class PriceAlertMonitoringBudget(IOptions<PriceAlertMonitoringOptions> options, TimeProvider timeProvider)
{
    private static readonly TimeSpan FailureCooldown = TimeSpan.FromMinutes(5);
    private readonly object gate = new();
    private readonly int dailyQuoteBudget = options.Value.DailyQuoteBudget;
    private readonly Dictionary<string, QuoteAdmission> cooldowns = new(StringComparer.Ordinal);
    private DateTime budgetHourUtc = HourStart(timeProvider.GetUtcNow().UtcDateTime);
    private int used;
    private string? lastAttemptedSymbol;

    public string? LastAttemptedSymbol
    {
        get { lock (gate) return lastAttemptedSymbol; }
    }

    public bool TryAcquire(string symbol) => Reserve(symbol).Reason is null;

    internal QuoteAdmission Reserve(string symbol)
    {
        lock (gate)
        {
            var now = timeProvider.GetUtcNow().UtcDateTime;
            var hour = HourStart(now);
            if (hour > budgetHourUtc)
            {
                if (hour.Date > budgetHourUtc.Date) used = 0;
                budgetHourUtc = hour;
                foreach (var expired in cooldowns.Where(entry => entry.Value.NextCheckAtUtc <= now).Select(entry => entry.Key).ToArray())
                    cooldowns.Remove(expired);
            }
            if (used >= dailyQuoteBudget)
                return new(AlertMonitoringReason.BudgetExhausted, budgetHourUtc.Date.AddDays(1));
            if (used >= ReleasedBy(budgetHourUtc.Hour))
            {
                var nextHour = budgetHourUtc.Hour + 1;
                while (ReleasedBy(nextHour) <= used) nextHour++;
                return new(AlertMonitoringReason.CapacityWindow, budgetHourUtc.Date.AddHours(nextHour));
            }
            if (cooldowns.TryGetValue(symbol, out var cooldown) && cooldown.NextCheckAtUtc > now)
                return cooldown;

            // Count every attempted facade lookup, including cached, missing and failed quotes.
            // A failure may already have consumed upstream credits; reservations are not refunded.
            used++;
            lastAttemptedSymbol = symbol;
            return default;
        }
    }

    internal QuoteAdmission BackOff(string symbol, AlertMonitoringReason reason)
    {
        lock (gate)
        {
            var cooldown = new QuoteAdmission(reason, timeProvider.GetUtcNow().UtcDateTime + FailureCooldown);
            cooldowns[symbol] = cooldown;
            return cooldown;
        }
    }

    // Unused capacity carries across hours within the same UTC day.
    private int ReleasedBy(int hour) => (int)(((long)dailyQuoteBudget * (hour + 1) + 23) / 24);

    private static DateTime HourStart(DateTime utc) => utc.Date.AddHours(utc.Hour);
}

internal readonly record struct QuoteAdmission(AlertMonitoringReason? Reason, DateTime? NextCheckAtUtc);
