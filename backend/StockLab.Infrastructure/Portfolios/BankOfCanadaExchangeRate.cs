using System.Globalization;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace StockLab.Infrastructure.Portfolios;

public sealed record PortfolioExchangeRate(string BaseCurrency, string Currency, string Rate, DateOnly ObservedOn, string Source);

public sealed class BankOfCanadaExchangeRate(IHttpClientFactory clients, TimeProvider clock) : IDisposable
{
    public const string ClientName = "BankOfCanadaExchangeRates";
    private readonly SemaphoreSlim gate = new(1);
    private PortfolioExchangeRate? cached;
    private DateTimeOffset refreshAt;

    public async Task<PortfolioExchangeRate?> GetAsync(CancellationToken cancellationToken)
    {
        await gate.WaitAsync(cancellationToken);
        try
        {
            var now = clock.GetUtcNow();
            var today = DateOnly.FromDateTime(now.UtcDateTime);
            if (now < refreshAt && (cached is null || today.DayNumber - cached.ObservedOn.DayNumber <= 7))
                return cached;
            cached = await ReadAsync(today, cancellationToken);
            refreshAt = clock.GetUtcNow().AddMinutes(cached is null ? 1 : 30);
            return cached;
        }
        finally { gate.Release(); }
    }

    private async Task<PortfolioExchangeRate?> ReadAsync(DateOnly today, CancellationToken cancellationToken)
    {
        try
        {
            using var client = clients.CreateClient(ClientName);
            using var response = await client.GetAsync("observations/FXUSDCAD/json?recent=7", cancellationToken);
            response.EnsureSuccessStatusCode();
            var data = await response.Content.ReadFromJsonAsync<ValetResponse>(cancellationToken);
            PortfolioExchangeRate? latest = null;
            foreach (var observation in data?.Observations ?? [])
            {
                if (!DateOnly.TryParseExact(observation?.Date, "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
                    || date > today || today.DayNumber - date.DayNumber > 7
                    || (latest is not null && date <= latest.ObservedOn)
                    || !decimal.TryParse(observation?.UsdCad?.Value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var rate)
                    || rate <= 0m || decimal.Round(rate, 12) != rate)
                    continue;
                latest = new("USD", "CAD", rate.ToString("0.############", CultureInfo.InvariantCulture), date, "BankOfCanada");
            }
            return latest;
        }
        catch (Exception error) when (error is HttpRequestException or JsonException
            || error is OperationCanceledException && !cancellationToken.IsCancellationRequested)
        {
            return null;
        }
    }

    public void Dispose() => gate.Dispose();

    private sealed record ValetResponse(Observation?[]? Observations);
    private sealed record Observation([property: JsonPropertyName("d")] string? Date,
        [property: JsonPropertyName("FXUSDCAD")] RateValue? UsdCad);
    private sealed record RateValue([property: JsonPropertyName("v")] string? Value);
}
