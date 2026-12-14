using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using StockLab.Infrastructure.Events;
using StockLab.Infrastructure.Persistence;

namespace StockLab.UnitTests.Events;

public sealed class RetrainingEventTests
{
    [Fact]
    public async Task Only_completed_runs_emit_one_event_per_model_even_after_restart()
    {
        var options = new DbContextOptionsBuilder<StockLabDbContext>().UseSqlite("Data Source=:memory:").Options;
        await using var db = new StockLabDbContext(options);
        await db.Database.OpenConnectionAsync();
        await db.Database.EnsureCreatedAsync();
        var runId = Guid.NewGuid();
        var first = Guid.NewGuid();
        var second = Guid.NewGuid();
        var journal = JsonSerializer.SerializeToUtf8Bytes(new
        {
            schema_version = 1,
            runs = new object[]
            {
                new { status = "SKIPPED" },
                new { status = "FAILED" },
                new { status = "PARTIAL_PUBLICATION" },
                new
                {
                    status = "COMPLETED", run_id = runId, completed_at_utc = "2026-12-02T10:00:00+00:00",
                    models = new
                    {
                        logistic_regression = new { status = "COMPLETED", training_run_id = first,
                            model_name = "logistic_regression_baseline", model_version = "v1" },
                        random_forest = new { status = "COMPLETED", training_run_id = second,
                            model_name = "random_forest", model_version = "v2" }
                    }
                }
            }
        });
        for (var i = 0; i < 2; i++)
        {
            await using var stream = new MemoryStream(journal);
            await RetrainingEventWorker.ImportAsync(db, stream, default);
            db.ChangeTracker.Clear();
        }

        var messages = await db.DomainEventOutbox.ToDictionaryAsync(row => row.EventId);
        Assert.Equal(2, messages.Count);
        Assert.Contains("logistic_regression_baseline", messages[first].Body);
        Assert.Contains("v2", messages[second].Body);
        Assert.All(messages.Values, message =>
        {
            Assert.Equal("ModelRetrained", message.EventType);
            Assert.Contains(runId.ToString(), message.Body);
            Assert.Null(message.PublishedAtUtc);
        });
    }
}
