using System.Text.Json;
using Microsoft.Data.SqlClient;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using StockLab.Application.DTOs.AiTrader;
using StockLab.Application.DTOs.MarketData;
using StockLab.Application.Interfaces;
using StockLab.Domain.Entities;
using StockLab.Infrastructure.Persistence;

namespace StockLab.Infrastructure.Trading;

public sealed class AiTraderPortfolioService(
    IDbContextFactory<StockLabDbContext> dbContextFactory,
    IMarketDataProvider marketDataProvider,
    TimeProvider timeProvider,
    [FromKeyedServices(AiClosingMarksProvider.ServiceKey)] IMarketDataProvider? closingMarks = null) : IAiTraderPortfolioService
{
    public Task<AiTraderPortfolioState> GetOrCreateAsync(CancellationToken cancellationToken = default) =>
        GetStateAsync(cancellationToken);

    public async Task<AiTraderPortfolioState> GetStateAsync(CancellationToken cancellationToken = default, bool initializeIfMissing = true)
    {
        // Own the unit of work so initialization cannot save another scoped service's pending edits.
        await using var context = await dbContextFactory.CreateDbContextAsync(cancellationToken);
        var portfolio = await LoadAsync(context, cancellationToken);
        if (portfolio is null)
        {
            if (!initializeIfMissing)
                throw new InvalidOperationException("The AI Trader portfolio must be initialized before risk evaluation.");

            var now = timeProvider.GetUtcNow().UtcDateTime;
            portfolio = new AiTraderPortfolio
            {
                Id = Guid.NewGuid(),
                CreatedAtUtc = now,
                UpdatedAtUtc = now
            };
            context.AiTraderPortfolios.Add(portfolio);
            context.AiTraderValuationSnapshots.Add(new()
            {
                Id = Guid.NewGuid(), AiTraderPortfolioId = portfolio.Id, CaptureId = Guid.NewGuid(),
                ValuedAtUtc = now, CashBalance = portfolio.InitialCapital, IsInitialBaseline = true
            });
            try
            {
                await context.SaveChangesAsync(cancellationToken);
            }
            catch (DbUpdateException exception) when (exception.InnerException is SqlException { Number: 2601 or 2627 })
            {
                // A concurrent creator won the unique-key insert. Never reset its cash or positions.
                var existing = await LoadAsync(context, cancellationToken);
                if (existing is null) throw;
                portfolio = existing;
            }
        }

        return new AiTraderPortfolioState(portfolio.Id, portfolio.Currency, portfolio.InitialCapital,
            portfolio.CashBalance, portfolio.Positions.OrderBy(position => position.Symbol, StringComparer.Ordinal)
                .Select(position => new AiTraderPositionState(position.Symbol, position.Quantity, position.AverageCost))
                .ToArray()) { Version = portfolio.Version.ToArray(), UpdatedAtUtc = portfolio.UpdatedAtUtc };
    }

    public async Task<AiTraderPortfolioSnapshot> GetSnapshotAsync(CancellationToken cancellationToken = default, bool initializeIfMissing = true)
    {
        var state = await GetStateAsync(cancellationToken, initializeIfMissing);
        // Large portfolios can be read without making one external request per holding.
        var stored = closingMarks is null && state.Positions.Count > 25
            ? await ReadStoredMarksAsync(state, cancellationToken)
            : null;
        var provider = closingMarks ?? marketDataProvider;
        var positions = new List<AiTraderPositionSnapshot>(state.Positions.Count);
        foreach (var position in state.Positions)
        {
            var quote = stored?.GetValueOrDefault(position.Symbol)
                ?? await provider.GetQuoteAsync(position.Symbol, cancellationToken);
            if (quote is null || quote.Price <= 0m || !string.Equals(quote.Symbol, position.Symbol, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"No valid market quote is available for {position.Symbol}.");
            }
            if (!string.Equals(quote.Currency, state.Currency, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException($"Quote currency for {position.Symbol} does not match portfolio currency {state.Currency}.");
            }

            var marketValue = position.Quantity * quote.Price;
            positions.Add(new AiTraderPositionSnapshot(position.Symbol, position.Quantity, position.AverageCost,
                quote.Price, marketValue, marketValue - position.Quantity * position.AverageCost) { QuoteAsOfUtc = quote.AsOfUtc });
        }

        var positionsMarketValue = positions.Sum(position => position.MarketValue);
        var totalValue = state.CashBalance + positionsMarketValue;
        return new AiTraderPortfolioSnapshot(state.PortfolioId, state.Currency, state.InitialCapital,
            state.CashBalance, positionsMarketValue, totalValue, totalValue - state.InitialCapital, positions.ToArray())
        {
            PortfolioVersion = state.Version, PortfolioUpdatedAtUtc = state.UpdatedAtUtc,
            ValuationTimestampUtc = timeProvider.GetUtcNow().UtcDateTime
        };
    }

    private async Task<Dictionary<string, StockQuote>> ReadStoredMarksAsync(AiTraderPortfolioState state,
        CancellationToken cancellationToken)
    {
        await using var db = await dbContextFactory.CreateDbContextAsync(cancellationToken);
        var now = timeProvider.GetUtcNow();
        var captured = await db.AiTraderValuationSnapshots.AsNoTracking()
            .Where(point => point.AiTraderPortfolioId == state.PortfolioId && !point.IsInitialBaseline
                && point.ValuedAtUtc <= now.UtcDateTime)
            .OrderByDescending(point => point.ValuedAtUtc).ThenByDescending(point => point.Id)
            .Select(point => point.QuoteObservationsJson).FirstOrDefaultAsync(cancellationToken);
        var marks = new Dictionary<string, StockQuote>(StringComparer.Ordinal);
        if (captured is not null)
        {
            foreach (var observation in JsonSerializer.Deserialize<AiTraderQuoteObservation[]>(captured) ?? [])
                if (observation.Price > 0m && observation.AsOfUtc.Offset == TimeSpan.Zero
                    && observation.AsOfUtc != default && observation.AsOfUtc <= now)
                    marks[observation.Symbol] = new(observation.Symbol, state.Currency, observation.Price,
                        null, null, null, observation.AsOfUtc);
        }

        var missing = state.Positions.Where(position => !marks.ContainsKey(position.Symbol))
            .Select(position => position.Symbol).ToArray();
        if (missing.Length == 0) return marks;
        var trades = await db.AiTrades.AsNoTracking()
            .Where(trade => trade.AiTraderPortfolioId == state.PortfolioId && missing.Contains(trade.Symbol)
                && trade.ExecutionPrice > 0m && trade.ExecutedAtUtc <= now.UtcDateTime)
            .OrderByDescending(trade => trade.ExecutedAtUtc).ThenByDescending(trade => trade.Id)
            .Select(trade => new { trade.Symbol, trade.ExecutionPrice, trade.ExecutedAtUtc })
            .ToArrayAsync(cancellationToken);
        foreach (var trade in trades)
            marks.TryAdd(trade.Symbol, new(trade.Symbol, state.Currency, trade.ExecutionPrice, null, null, null,
                DateTime.SpecifyKind(trade.ExecutedAtUtc, DateTimeKind.Utc)));
        return marks;
    }

    private static Task<AiTraderPortfolio?> LoadAsync(StockLabDbContext context, CancellationToken cancellationToken) =>
        context.AiTraderPortfolios.AsNoTracking().Include(portfolio => portfolio.Positions)
            .SingleOrDefaultAsync(portfolio => portfolio.PortfolioKey == AiTraderPortfolio.MainPortfolioKey, cancellationToken);
}
