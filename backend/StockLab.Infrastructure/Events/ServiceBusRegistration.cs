using System.Text.RegularExpressions;
using Azure.Identity;
using Azure.Messaging.ServiceBus;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace StockLab.Infrastructure.Events;

public static class ServiceBusRegistration
{
    public static IServiceCollection AddDomainEventBus(this IServiceCollection services, IConfiguration configuration)
    {
        if (!configuration.GetValue<bool>("ServiceBus:Enabled")) return services;

        var host = configuration["ServiceBus:FullyQualifiedNamespace"];
        if (host == null || !Regex.IsMatch(host,
                @"\A[a-zA-Z][a-zA-Z0-9-]{4,48}[a-zA-Z0-9]\.servicebus\.windows\.net\z"))
            throw new InvalidOperationException("Set ServiceBus:FullyQualifiedNamespace to the Azure namespace host.");

        services.AddSingleton(_ => new ServiceBusClient(host, new DefaultAzureCredential(), new ServiceBusClientOptions
        {
            RetryOptions = { MaxRetries = 2, TryTimeout = TimeSpan.FromSeconds(20) }
        }));
        services.AddSingleton(provider => provider.GetRequiredService<ServiceBusClient>().CreateSender("domain-events"));
        services.AddSingleton(provider => provider.GetRequiredService<ServiceBusClient>().CreateReceiver(
            "domain-events", "stocklab-receipts", new ServiceBusReceiverOptions { ReceiveMode = ServiceBusReceiveMode.PeekLock }));
        services.AddScoped<OutboxPublisher>();
        services.AddScoped<ReceiptConsumer>();
        services.AddHostedService<ServiceBusWorker>();
        return services;
    }
}

internal sealed class ServiceBusWorker(
    IServiceScopeFactory scopes, ServiceBusReceiver receiver, ILogger<ServiceBusWorker> logger) : BackgroundService
{
    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(RunAsync(PublishAsync, stoppingToken), RunAsync(ReceiveAsync, stoppingToken));

    private async Task RunAsync(Func<CancellationToken, Task> operation, CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await operation(stoppingToken);
            }
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Service Bus {Operation} failed ({ErrorType}). Retrying in 10 seconds.",
                    operation.Method.Name, error.GetType().Name);
                await Task.Delay(TimeSpan.FromSeconds(10), stoppingToken);
            }
        }
    }

    private async Task PublishAsync(CancellationToken cancellationToken)
    {
        await using (var scope = scopes.CreateAsyncScope())
            await scope.ServiceProvider.GetRequiredService<OutboxPublisher>().PublishAsync(cancellationToken);
        await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken);
    }

    private async Task ReceiveAsync(CancellationToken cancellationToken)
    {
        var message = await receiver.ReceiveMessageAsync(TimeSpan.FromSeconds(20), cancellationToken);
        if (message == null) return;

        await using var scope = scopes.CreateAsyncScope();
        await scope.ServiceProvider.GetRequiredService<ReceiptConsumer>().ConsumeAsync(message, cancellationToken);
    }
}
