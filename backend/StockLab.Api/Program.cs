using System.Text;
using System.Globalization;
using System.Threading.RateLimiting;
using System.Net;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.AspNetCore.RateLimiting;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.Extensions.Diagnostics.HealthChecks;
using Microsoft.IdentityModel.Tokens;
using Microsoft.OpenApi;
using StockLab.Application.Interfaces;
using StockLab.Infrastructure.MarketData;
using StockLab.Api.Middleware;
using StockLab.Api.Validation;
using StockLab.Api.Configuration;
using StockLab.Api.DTOs;

using StockLab.Infrastructure.MarketEnrichment;
using StockLab.Infrastructure.Persistence;
using StockLab.Infrastructure.Identity;
using StockLab.Infrastructure.Trading;
using StockLab.Infrastructure.Portfolios;
using StockLab.Infrastructure.Watchlists;
using StockLab.Infrastructure.Alerts;
using StockLab.Infrastructure.AiTraderMetadata;
using StockLab.Api.Operations;
using StockLab.Api.Health;

if (args.Any(argument => argument == "--diagnose-boosted" || argument.StartsWith("--diagnose-boosted=", StringComparison.Ordinal)))
{
    Environment.ExitCode = await BoostedDiagnosticCommand.RunAsync(args, Console.Out, Console.Error);
    return;
}

var initializeAiTrader = args.Contains("--initialize-ai-trader", StringComparer.Ordinal);
var checkAiTrader = args.Contains("--check-ai-trader", StringComparer.Ordinal);
var runAiDecisions = args.Contains("--run-ai-decisions", StringComparer.Ordinal);
var executeAiDecisions = args.Contains("--execute-ai-decisions", StringComparer.Ordinal);
var captureAiPerformance = args.Contains("--capture-ai-performance", StringComparer.Ordinal);
var runAiTraderCycle = args.Contains("--run-ai-trader-cycle", StringComparer.Ordinal);
if (new[] { initializeAiTrader, checkAiTrader, runAiDecisions, executeAiDecisions, captureAiPerformance, runAiTraderCycle }.Count(selected => selected) > 1)
{
    Console.Error.WriteLine("Choose one operator command: --initialize-ai-trader, --check-ai-trader, --run-ai-decisions, --execute-ai-decisions, --capture-ai-performance or --run-ai-trader-cycle.");
    Environment.ExitCode = 1;
    return;
}
var applicationArgs = args.Where(argument =>
    argument is not "--initialize-ai-trader" and not "--check-ai-trader" and not "--run-ai-decisions" and not "--execute-ai-decisions" and not "--capture-ai-performance" and not "--run-ai-trader-cycle").ToArray();
if (runAiTraderCycle) applicationArgs = ["--AiTradingCycle:RiskPolicy=baseline-v1", .. applicationArgs];
var builder = WebApplication.CreateBuilder(applicationArgs);
var cyclePolicy = builder.Configuration["AiTradingCycle:RiskPolicy"];
var bulkCycle = runAiTraderCycle && cyclePolicy == AiTradingCycleJournal.DailyBulkPolicy;
var diversifiedCycle = runAiTraderCycle
    && cyclePolicy is AiTradingCycleJournal.DailyDiversifiedPolicy or AiTradingCycleJournal.DailyBulkPolicy;
// Provider logs can reveal private database errors before the operator's sanitized catch runs.
if (runAiDecisions || executeAiDecisions || captureAiPerformance || runAiTraderCycle) builder.Logging.ClearProviders();

const string frontendCorsPolicy = "Frontend";

builder.Services.AddControllers().ConfigureApiBehaviorOptions(ApiValidation.Configure);
builder.Services.AddOpenApi(options =>
{
    options.AddDocumentTransformer((document, _, _) =>
    {
        document.Components ??= new OpenApiComponents();
        document.Components.SecuritySchemes = new Dictionary<string, IOpenApiSecurityScheme>
        {
            ["Bearer"] = new OpenApiSecurityScheme
            {
                Type = SecuritySchemeType.Http,
                Scheme = "bearer",
                In = ParameterLocation.Header,
                BearerFormat = "JWT"
            }
        };
        return Task.CompletedTask;
    });
    options.AddOperationTransformer((operation, context, _) =>
    {
        var metadata = context.Description.ActionDescriptor.EndpointMetadata;
        if (metadata.OfType<IAllowAnonymous>().Any() || !metadata.OfType<IAuthorizeData>().Any())
        {
            return Task.CompletedTask;
        }

        operation.Security ??= [];
        operation.Security.Add(new OpenApiSecurityRequirement
        {
            [new OpenApiSecuritySchemeReference("Bearer", context.Document)] = []
        });
        return Task.CompletedTask;
    });
});
builder.Services.AddHealthChecks().AddCheck<SqlServerReadinessHealthCheck>("sql_server",
    failureStatus: HealthStatus.Unhealthy, tags: ["ready"], timeout: SqlServerReadinessHealthCheck.ProbeTimeout);
builder.Services.AddPersistence(builder.Configuration);
builder.Services.AddUserRegistration();
builder.Services.AddPasswordRecovery(builder.Configuration, builder.Environment);
builder.Services.AddGoogleAuthentication(builder.Configuration, builder.Environment);
builder.Services.AddWatchlist();
builder.Services.AddPriceAlerts();
builder.Services.AddPriceAlertMonitoring(builder.Configuration);
builder.Services.AddPaperTrading();
builder.Services.AddScoped<IPortfolioService, PortfolioService>();
builder.Services.AddSingleton<BankOfCanadaExchangeRate>();
builder.Services.AddHttpClient(BankOfCanadaExchangeRate.ClientName, client =>
{
    client.BaseAddress = new Uri("https://www.bankofcanada.ca/valet/");
    client.Timeout = TimeSpan.FromSeconds(5);
    client.MaxResponseContentBufferSize = 128 * 1024;
}).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddPersonalPortfolioHistory(builder.Configuration);
builder.Services.AddAiTraderPortfolio();
builder.Services.AddAiCurrentPositions();
builder.Services.AddAiRiskManager(builder.Configuration);
builder.Services.AddAiTradeExecution(reuseCycleQuotes: diversifiedCycle);
builder.Services.AddAiDecisionHistory();
builder.Services.Configure<AiDecisionPipelineOptions>(builder.Configuration.GetSection(AiDecisionPipelineOptions.SectionName));
builder.Services.AddScoped<IAiDecisionInferenceProvider, PythonAiDecisionInferenceProvider>();
builder.Services.AddScoped<IAiDecisionPipelineService, AiDecisionPipelineService>();
builder.Services.AddScoped<IAiRiskExecutionService, AiRiskExecutionService>();
builder.Services.AddAiRejectedDecisionHistory();
builder.Services.AddAiTradesHistory();
builder.Services.AddAiTraderPerformance();
builder.Services.AddAiPerformanceCycle(builder.Configuration);
builder.Services.AddScoped<IAiDecisionOutcomeReadService, AiDecisionOutcomeReadService>();
builder.Services.Configure<AiTraderMetadataOptions>(builder.Configuration.GetSection(AiTraderMetadataOptions.SectionName));
builder.Services.AddScoped<IAiModelCatalogReadService, JsonAiModelCatalogReadService>();
builder.Services.AddScoped<IAiBacktestCatalogReadService, JsonAiBacktestCatalogReadService>();
builder.Services.AddOptions<JwtOptions>()
    .Bind(builder.Configuration.GetSection(JwtOptions.SectionName))
    .Validate(options => options.IsValid(), JwtOptions.ValidationMessage)
    .ValidateOnStart();
builder.Services.AddAuthentication(JwtBearerDefaults.AuthenticationScheme)
    .AddJwtBearer();
builder.Services.AddOptions<JwtBearerOptions>(JwtBearerDefaults.AuthenticationScheme)
    .Configure<Microsoft.Extensions.Options.IOptions<JwtOptions>>((options, jwtOptionsAccessor) =>
    {
        var jwtConfiguration = jwtOptionsAccessor.Value;
        options.MapInboundClaims = false;
        options.TokenValidationParameters = new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = jwtConfiguration.Issuer,
            ValidateAudience = true,
            ValidAudience = jwtConfiguration.Audience,
            ValidateLifetime = true,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = string.IsNullOrWhiteSpace(jwtConfiguration.SigningKey)
                ? null
                : new SymmetricSecurityKey(Encoding.UTF8.GetBytes(jwtConfiguration.SigningKey)),
            ValidAlgorithms = [SecurityAlgorithms.HmacSha256],
            ClockSkew = TimeSpan.FromSeconds(30)
        };
        options.Events = new JwtBearerEvents
        {
            OnTokenValidated = StockLab.Api.Authentication.SessionTokenValidation.ValidateAsync,
            OnChallenge = async context =>
            {
                context.HandleResponse();
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                await context.Response.WriteAsJsonAsync(
                    new ApiErrorResponse("unauthorized", "Authentication is required."),
                    context.HttpContext.RequestAborted);
            }
        };
    });
builder.Services.AddAuthorization();
builder.Services.AddOptions<ForwardedHeadersOptions>()
    .Configure<IConfiguration>((options, configuration) =>
    {
        var trustedForwardedHeaderProxies = configuration
            .GetSection("ForwardedHeaders:KnownProxies")
            .GetChildren()
            .Select(proxyConfiguration => proxyConfiguration.Value)
            .Where(proxyAddress => !string.IsNullOrWhiteSpace(proxyAddress))
            .Select(proxyAddress => proxyAddress!)
            .ToArray();
        var parsedTrustedForwardedHeaderProxies = new List<IPAddress>(trustedForwardedHeaderProxies.Length);
        foreach (var proxyAddress in trustedForwardedHeaderProxies)
        {
            if (!IPAddress.TryParse(proxyAddress, out var parsedProxyAddress))
            {
                throw new InvalidOperationException("ForwardedHeaders:KnownProxies must contain valid IP addresses.");
            }

            parsedTrustedForwardedHeaderProxies.Add(parsedProxyAddress);
        }

        options.ForwardedHeaders = parsedTrustedForwardedHeaderProxies.Count > 0
            ? ForwardedHeaders.XForwardedFor
            : ForwardedHeaders.None;
        options.ForwardLimit = 1;
        options.KnownProxies.Clear();
        options.KnownIPNetworks.Clear();
        foreach (var proxyAddress in parsedTrustedForwardedHeaderProxies)
        {
            options.KnownProxies.Add(proxyAddress);
        }
    });
builder.Services.AddOptions<LoginRateLimitOptions>()
    .Bind(builder.Configuration.GetSection(LoginRateLimitOptions.SectionName))
    .Validate(options => options.IsValid(), LoginRateLimitOptions.ValidationMessage)
    .ValidateOnStart();
builder.Services.AddRateLimiter(options =>
{
    options.RejectionStatusCode = StatusCodes.Status429TooManyRequests;
    options.OnRejected = async (context, cancellationToken) =>
    {
        var retryAfter = context.Lease.TryGetMetadata(MetadataName.RetryAfter, out var delay)
            ? delay
            : context.HttpContext.RequestServices
                .GetRequiredService<Microsoft.Extensions.Options.IOptions<LoginRateLimitOptions>>().Value.Window;
        var retryAfterSeconds = (int)Math.Max(1, Math.Ceiling(retryAfter.TotalSeconds));
        context.HttpContext.Response.Headers.RetryAfter = retryAfterSeconds.ToString(CultureInfo.InvariantCulture);
        await context.HttpContext.Response.WriteAsJsonAsync(
            new ApiRateLimitErrorResponse("too_many_requests", "Too many attempts. Try again later.", retryAfterSeconds),
            cancellationToken);
    };
    options.AddPolicy(LoginRateLimitOptions.PolicyName, httpContext =>
    {
        var remoteAddress = httpContext.Connection.RemoteIpAddress;
        var partitionKey = remoteAddress is null
            ? "unknown"
            : remoteAddress.IsIPv4MappedToIPv6
                ? remoteAddress.MapToIPv4().ToString()
                : remoteAddress.ToString();
        var loginRateLimitOptions = httpContext.RequestServices
            .GetRequiredService<Microsoft.Extensions.Options.IOptions<LoginRateLimitOptions>>().Value;
        return RateLimitPartition.GetFixedWindowLimiter(
            partitionKey,
            _ => loginRateLimitOptions.CreateLimiterOptions());
    });
    foreach (var policy in new[] { "PasswordForgot", "PasswordReset", "GoogleOAuth" })
        options.AddPolicy(policy, httpContext =>
        {
            var address = httpContext.Connection.RemoteIpAddress;
            var key = address is null ? "unknown" : address.IsIPv4MappedToIPv6
                ? address.MapToIPv4().ToString() : address.ToString();
            return RateLimitPartition.GetFixedWindowLimiter(key, _ => new FixedWindowRateLimiterOptions
            {
                PermitLimit = 10, Window = TimeSpan.FromMinutes(15), QueueLimit = 0, AutoReplenishment = true
            });
        });
});
builder.Services.AddOptions<MarketDataCacheOptions>()
    .Bind(builder.Configuration.GetSection(MarketDataCacheOptions.SectionName))
    .Validate(options => options.HasValidTtls(), "Cache TTLs must be positive and at most 365 days.")
    .Validate(options => options.SizeLimit > 0, "Cache SizeLimit must be positive.")
    .ValidateOnStart();
// A dedicated cache avoids imposing size accounting on unrelated application caches.
builder.Services.AddKeyedSingleton<Microsoft.Extensions.Caching.Memory.IMemoryCache>("MarketData", (services, _) =>
    new Microsoft.Extensions.Caching.Memory.MemoryCache(new Microsoft.Extensions.Caching.Memory.MemoryCacheOptions
    {
        SizeLimit = services.GetRequiredService<Microsoft.Extensions.Options.IOptions<MarketDataCacheOptions>>().Value.SizeLimit
    }));
builder.Services.AddMarketDataTerminal(builder.Configuration);
builder.Services.AddOptions<PriceAlertMonitoringOptions>()
    .Configure<Microsoft.Extensions.Options.IOptions<MarketDataProviderOptions>>((monitoring, marketData) =>
        monitoring.Enabled = monitoring.Enabled
            && (marketData.Value.Provider != "Mock" || marketData.Value.AllowSimulatedData));
builder.Services.AddSingleton(services => new PortfolioPerformanceSource(
    services.GetRequiredService<Microsoft.Extensions.Options.IOptions<MarketDataProviderOptions>>().Value.Provider));
if (runAiTraderCycle)
    builder.Services.AddKeyedSingleton<IMarketDataProvider>("Terminal", (provider, _) =>
        new AiTradingCycleMarketDataProvider(provider.GetRequiredService<TwelveDataProvider>(),
            provider.GetRequiredService<TimeProvider>(), DateOnly.TryParseExact(builder.Configuration[
                builder.Configuration.GetValue<bool>("AiTradingCycle:MarketUniverse")
                    ? "AiTradingCycle:PreparedUtcDate" : "AiTradingCycle:DecisionDate"],
                "yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.None,
                out var cycleSession) ? cycleSession : null));
builder.Services.AddOptions<MarketDataRateLimitOptions>()
    .Bind(builder.Configuration.GetSection(MarketDataRateLimitOptions.SectionName))
    .Validate(options => options.IsValid(), MarketDataRateLimitOptions.ValidationMessage)
    .ValidateOnStart();
if (diversifiedCycle)
{
    builder.Services.PostConfigure<MarketDataCacheOptions>(options => options.QuoteTtl = TimeSpan.FromMinutes(10));
    builder.Services.PostConfigure<MarketDataRateLimitOptions>(options =>
    {
        options.PermitLimit = 1;
        options.Window = TimeSpan.FromSeconds(10);
        options.QueueLimit = 1;
    });
}
builder.Services.AddSingleton<System.Threading.RateLimiting.RateLimiter>(services =>
    services.GetRequiredService<Microsoft.Extensions.Options.IOptions<MarketDataRateLimitOptions>>().Value.CreateLimiter());
builder.Services.AddSingleton<RateLimitedMarketDataProvider>(services => new RateLimitedMarketDataProvider(
    services.GetRequiredKeyedService<IMarketDataProvider>("Terminal"),
    services.GetRequiredService<System.Threading.RateLimiting.RateLimiter>(),
    services.GetRequiredService<ILogger<RateLimitedMarketDataProvider>>()));
builder.Services.AddSingleton<DeduplicatingMarketDataProvider>(services =>
    new DeduplicatingMarketDataProvider(services.GetRequiredService<RateLimitedMarketDataProvider>()));
builder.Services.AddSingleton<IMarketDataProvider>(services => new CachingMarketDataProvider(
    services.GetRequiredService<DeduplicatingMarketDataProvider>(),
    services.GetRequiredKeyedService<Microsoft.Extensions.Caching.Memory.IMemoryCache>("MarketData"),
    services.GetRequiredService<Microsoft.Extensions.Options.IOptions<MarketDataCacheOptions>>()));
if (bulkCycle && !builder.Configuration.GetValue<bool>("AiTradingCycle:CheckOnly"))
    builder.Services.AddKeyedSingleton<IMarketDataProvider>(AiClosingMarksProvider.ServiceKey, (services, _) =>
        new AiClosingMarksProvider(services.GetRequiredService<IMarketDataProvider>(),
            services.GetRequiredService<TimeProvider>(), builder.Configuration["AiTradingCycle:ClosingMarksPath"]!,
            builder.Configuration["AiTradingCycle:ClosingMarksSha256"]!,
            DateOnly.ParseExact(builder.Configuration["AiTradingCycle:DecisionDate"]!, "yyyy-MM-dd", CultureInfo.InvariantCulture)));
builder.Services.AddOptions<AlphaVantageOptions>().Bind(builder.Configuration.GetSection("AlphaVantage"))
    .Validate(o => o.IsValid(), "Invalid Alpha Vantage budget, timeout or cache TTL.").ValidateOnStart();
builder.Services.AddSingleton(TimeProvider.System);
builder.Services.AddHttpClient("AlphaVantage", client =>
{
    client.BaseAddress = new Uri("https://www.alphavantage.co/");
    client.Timeout = Timeout.InfiniteTimeSpan; // Provider owns a bounded timeout, including body reads.
    client.MaxResponseContentBufferSize = 2 * 1024 * 1024;
}).RemoveAllLoggers().ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
builder.Services.AddSingleton<IMarketEnrichmentProvider, AlphaVantageProvider>();
builder.Services.AddCors(options =>
{
    options.AddPolicy(frontendCorsPolicy, policy =>
    {
        var allowedOrigins = builder.Configuration
            .GetSection("Cors:AllowedOrigins")
            .Get<string[]>() ?? [];

        policy.WithOrigins(allowedOrigins)
            .AllowAnyHeader()
            .AllowAnyMethod()
            .WithExposedHeaders("Retry-After", "Date", "ETag");
    });
});

var app = builder.Build();

if (initializeAiTrader || checkAiTrader || runAiDecisions || executeAiDecisions || captureAiPerformance || runAiTraderCycle)
{
    using var cancellation = new CancellationTokenSource();
    ConsoleCancelEventHandler cancel = (_, e) => { e.Cancel = true; cancellation.Cancel(); };
    Console.CancelKeyPress += cancel;
    try
    {
        Environment.ExitCode = runAiTraderCycle
            ? await AiTradingCycleCommand.RunAsync(app.Services, app.Configuration, Console.Out, cancellation.Token)
            : captureAiPerformance
            ? await AiPerformanceCycleCommand.RunAsync(app.Services, Console.Out, cancellation.Token)
            : executeAiDecisions
            ? await AiRiskExecutionCommand.RunAsync(app.Services, app.Configuration, Console.Out, cancellation.Token)
            : runAiDecisions
            ? await AiDecisionPipelineCommand.RunAsync(app.Services, app.Configuration, Console.Out, cancellation.Token)
            : await AiTraderSetupCommand.RunAsync(app.Services, app.Configuration, initializeAiTrader, Console.Out, cancellation.Token);
    }
    finally { Console.CancelKeyPress -= cancel; await app.DisposeAsync(); }
    return;
}

app.UseForwardedHeaders();
app.UseMiddleware<ExceptionHandlingMiddleware>();

if (app.Environment.IsDevelopment())
{
    app.MapOpenApi();
}

app.UseHttpsRedirection();
app.UseRouting();
app.UseCors(frontendCorsPolicy);
app.UseRateLimiter();
app.UseAuthentication();
app.UseAuthorization();

app.MapControllers();
app.MapHealthChecks("/health", new HealthCheckOptions { Predicate = _ => false }).AllowAnonymous();
app.MapHealthChecks("/health/ready", new HealthCheckOptions
{
    Predicate = registration => registration.Tags.Contains("ready"),
    ResultStatusCodes =
    {
        [HealthStatus.Healthy] = StatusCodes.Status200OK,
        [HealthStatus.Degraded] = StatusCodes.Status503ServiceUnavailable,
        [HealthStatus.Unhealthy] = StatusCodes.Status503ServiceUnavailable
    }
}).AllowAnonymous();

app.Run();

public partial class Program { }
