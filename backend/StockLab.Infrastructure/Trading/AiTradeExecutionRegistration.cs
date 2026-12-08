using Microsoft.Extensions.DependencyInjection;
using StockLab.Application.Interfaces;
using StockLab.Infrastructure.MarketData;

namespace StockLab.Infrastructure.Trading;

public static class AiTradeExecutionRegistration
{
    public static IServiceCollection AddAiTradeExecution(this IServiceCollection services, bool reuseCycleQuotes = false)
    {
        // The diversified child shares bounded, session-validated quotes across all of its paper orders.
        services.AddKeyedSingleton<IMarketDataProvider>("Execution", (provider, _) => reuseCycleQuotes
            ? provider.GetRequiredService<IMarketDataProvider>()
            : provider.GetRequiredService<DeduplicatingMarketDataProvider>());
        services.AddScoped<IAiTradeExecutionService, AiPaperTradingEngine>();
        return services;
    }
}
