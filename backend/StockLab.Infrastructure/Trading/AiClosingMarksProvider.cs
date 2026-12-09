using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Interfaces;

namespace StockLab.Infrastructure.Trading;

/// <summary>Bulk closing observations for portfolio valuation. Orders use the separate execution provider.</summary>
public sealed class AiClosingMarksProvider : IMarketDataProvider
{
    public const string ServiceKey = "AiPortfolioMarks";
    private const int MaximumBytes = 2 * 1024 * 1024;
    private readonly Dictionary<string, StockQuote> quotes;
    private readonly IMarketDataProvider fallback;

    public AiClosingMarksProvider(IMarketDataProvider fallback, TimeProvider clock, string path, string digest,
        DateOnly session)
    {
        this.fallback = fallback;
        if (!Path.IsPathFullyQualified(path) || !Regex.IsMatch(digest, "\\A[a-f0-9]{64}\\z")
            || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint))
            throw new InvalidOperationException("Invalid closing observations file.");
        using var stream = File.OpenRead(path);
        if (stream.Length is <= 0 or > MaximumBytes)
            throw new InvalidOperationException("Invalid closing observations file.");
        var bytes = new byte[(int)stream.Length];
        stream.ReadExactly(bytes);
        if (Convert.ToHexStringLower(SHA256.HashData(bytes)) != digest)
            throw new InvalidOperationException("Closing observations do not match their snapshot.");
        var payload = JsonSerializer.Deserialize<ClosingMarks>(bytes, new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
            AllowDuplicateProperties = false
        });
        if (payload?.Session != session || payload.Marks is null || payload.Marks.Count == 0)
            throw new InvalidOperationException("Closing observations are missing for the decision session.");

        var now = clock.GetUtcNow();
        quotes = new(payload.Marks.Count, StringComparer.Ordinal);
        foreach (var (symbol, mark) in payload.Marks)
        {
            if (!Regex.IsMatch(symbol, "\\A[A-Z0-9][A-Z0-9.\\^/-]{0,31}\\z")
                || mark is null || mark.Price <= 0m || mark.AsOfUtc == default || mark.AsOfUtc.Offset != TimeSpan.Zero
                || mark.AsOfUtc > now || DateOnly.FromDateTime(mark.AsOfUtc.UtcDateTime) > session)
                throw new InvalidOperationException("An invalid closing observation was published.");
            quotes.Add(symbol, new(symbol, "USD", mark.Price, null, null, null, mark.AsOfUtc));
        }
    }

    public Task<StockQuote?> GetQuoteAsync(string symbol, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        return quotes.TryGetValue(symbol, out var quote) ? Task.FromResult<StockQuote?>(quote)
            : fallback.GetQuoteAsync(symbol, cancellationToken);
    }

    public Task<IReadOnlyList<StockSearchResult>> SearchStocksAsync(string query, CancellationToken cancellationToken = default)
        => fallback.SearchStocksAsync(query, cancellationToken);

    public Task<IReadOnlyList<StockSearchResult>> BrowseAssetsAsync(MarketAssetCategory category,
        CancellationToken cancellationToken = default) => fallback.BrowseAssetsAsync(category, cancellationToken);

    public Task<StockHistory?> GetHistoryAsync(StockHistoryRequest request, CancellationToken cancellationToken = default)
        => fallback.GetHistoryAsync(request, cancellationToken);

    private sealed record ClosingMarks(DateOnly Session, Dictionary<string, Mark> Marks);
    private sealed record Mark(decimal Price, DateTimeOffset AsOfUtc);
}
