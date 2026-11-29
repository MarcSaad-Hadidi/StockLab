using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using StockLab.Api.DTOs;
using StockLab.Infrastructure.Portfolios;

namespace StockLab.Api.Controllers;

[ApiController]
[Authorize]
[Route("api/portfolio/exchange-rate")]
public sealed class PortfolioExchangeRateController(BankOfCanadaExchangeRate exchangeRate) : ControllerBase
{
    [HttpGet]
    [ResponseCache(NoStore = true, Location = ResponseCacheLocation.None)]
    [ProducesResponseType(typeof(PortfolioExchangeRate), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ApiErrorResponse), StatusCodes.Status503ServiceUnavailable)]
    public async Task<ActionResult<PortfolioExchangeRate>> GetAsync(CancellationToken cancellationToken)
    {
        var rate = await exchangeRate.GetAsync(cancellationToken);
        return rate is null
            ? StatusCode(StatusCodes.Status503ServiceUnavailable,
                new ApiErrorResponse("exchange_rate_unavailable", "The Bank of Canada exchange rate is unavailable."))
            : Ok(rate);
    }
}
