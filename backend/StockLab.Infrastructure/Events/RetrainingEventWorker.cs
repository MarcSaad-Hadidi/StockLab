using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using StockLab.Domain.Events;
using StockLab.Infrastructure.Persistence;

namespace StockLab.Infrastructure.Events;

// Read the ML orchestrator's atomically replaced journal. Never write to the training volume.
public sealed class RetrainingEventWorker(
    string path, IServiceScopeFactory scopes, ILogger<RetrainingEventWorker> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromMinutes(1));
        do
        {
            try
            {
                await using var scope = scopes.CreateAsyncScope();
                await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
                    FileShare.Read | FileShare.Delete, 4096, FileOptions.Asynchronous);
                await ImportAsync(scope.ServiceProvider.GetRequiredService<StockLabDbContext>(), stream, stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                logger.LogWarning("Retraining event import failed ({ErrorType}). Will retry next minute.", error.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    internal static async Task ImportAsync(StockLabDbContext db, Stream stream, CancellationToken cancellationToken)
    {
        using var journal = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
        if (journal.RootElement.GetProperty("schema_version").GetInt32() != 1)
            throw new InvalidDataException("Unsupported retraining journal version.");

        var known = await db.DomainEventOutbox.Where(row => row.EventType == nameof(ModelRetrained))
            .Select(row => row.EventId).ToHashSetAsync(cancellationToken);
        foreach (var run in journal.RootElement.GetProperty("runs").EnumerateArray())
        {
            if (run.GetProperty("status").GetString() != "COMPLETED") continue;
            var runId = run.GetProperty("run_id").GetGuid();
            var completed = run.GetProperty("completed_at_utc").GetDateTimeOffset();
            foreach (var item in run.GetProperty("models").EnumerateObject())
            {
                var model = item.Value;
                if (model.GetProperty("status").GetString() != "COMPLETED") continue;
                var id = model.GetProperty("training_run_id").GetGuid();
                if (!known.Add(id)) continue;
                var name = model.GetProperty("model_name").GetString();
                var version = model.GetProperty("model_version").GetString();
                if (runId == Guid.Empty || string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(version))
                    throw new InvalidDataException("Incomplete model identity.");
                db.DomainEventOutbox.Add(OutboxMessage.Create(id, completed.UtcDateTime,
                    new ModelRetrained(runId, id, name, version)));
            }
        }
        // Concurrent readers converge on the training_run_id primary key on their next pass.
        await db.SaveChangesAsync(cancellationToken);
    }
}
