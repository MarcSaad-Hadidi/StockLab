import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMarketDataApi,
  errorKey,
  MarketDataError,
} from "../src/api/marketDataApi.ts";
import {
  loadMarketCatalog,
  createMarketQuoteLoader,
  type MarketQuoteResult,
} from "../src/market/marketData.ts";
import { stockDetailsRoute } from "../src/market/marketRoutes.ts";
const signal = () => new AbortController().signal;
const quote = {
  symbol: "AAPL",
  price: 204.5, priceDecimal: '204.5',
  change: null,
  changePercent: null,
  volume: null,
  currency: "USD",
  asOfUtc: "2026-09-04T20:00:00Z",
  name: "Apple",
  exchange: "NASDAQ",
  open: null,
  high: null,
  low: null,
  previousClose: null,
  averageVolume: null,
  isMarketOpen: null,
  fiftyTwoWeek: null,
};

test('quote receipts stay distinct from source observation and do not change on a cache hit', async t => {
  let now = Date.parse('2026-10-31T12:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const api = createMarketDataApi('', async () => Response.json({ ...quote, source: 'Mock' }));
  const first = await api.quote('AAPL', signal());
  assert.equal(first.source, 'Mock');
  assert.equal(first.asOfUtc, '2026-09-04T20:00:00Z');
  assert.equal(first.receivedAtUtc, '2026-10-31T12:00:00.000Z');
  now += 1_000;
  const cached = await api.quote('AAPL', signal());
  assert.equal(cached.receivedAtUtc, first.receivedAtUtc);
  const refreshed = await api.quote('AAPL', signal(), { refresh: true });
  assert.equal(refreshed.receivedAtUtc, '2026-10-31T12:00:01.000Z');
  assert.equal(refreshed.asOfUtc, first.asOfUtc);
});

test('invalid or timezone-less quote provenance is rejected rather than presented as recent', async () => {
  for (const payload of [{ ...quote, source: 'unknown-provider' }, { ...quote, source: { name: 'Mock' } },
    { ...quote, asOfUtc: '2026-09-04T20:00:00' }]) {
    const api = createMarketDataApi('', async () => Response.json(payload));
    await assert.rejects(api.quote('AAPL', signal()), error => error instanceof MarketDataError && error.status === 502);
  }
});

test('quote parsing retains the original decimal operand beside an approximate chart price', async () => {
  const priceDecimal = '999999999999999.9999';
  const api = createMarketDataApi('', async () => Response.json({ ...quote, price: Number(priceDecimal), priceDecimal }));
  const result = await api.quote('AAPL', signal());
  assert.equal(result.priceDecimal, priceDecimal);
  assert.equal(result.price, 1000000000000000);
  for (const invalid of [undefined, 204.5, '', '0', '-1', '1e3', 'Infinity', '0.00000000000000000000000000001']) {
    const bad = createMarketDataApi('', async () => Response.json({ ...quote, priceDecimal: invalid }));
    await assert.rejects(bad.quote('AAPL', signal()), (error: unknown) => error instanceof MarketDataError && error.status === 502);
  }
});
test("details routes preserve exchange suffixes, pairs, and asset types", () => {
  assert.equal(
    stockDetailsRoute("TSLA:NASDAQ"),
    "/market?symbol=tsla%3Anasdaq",
  );
  assert.equal(stockDetailsRoute("BTC/USD:BINANCE", "Digital Currency"),
    "/market?symbol=btc%2Fusd%3Abinance&instrumentType=Digital+Currency");
});

test("the All catalog shows each available category even when one catalog fails", async () => {
  const catalog = await loadMarketCatalog("all", async category => {
    if (category === "etfs") throw new MarketDataError(503);
    return (category === "stocks" ? ["AAPL", "MSFT"] : category === "indices" ? ["SPX"] : ["BTC/USD"])
      .map(symbol => ({ symbol, companyName: symbol, exchange: null, currency: "USD" }));
  }, signal());
  assert.deepEqual(catalog.assets.map(asset => asset.symbol), ["AAPL", "SPX", "BTC/USD", "MSFT"]);
  assert.equal(catalog.partial, true);
});
test("encodes symbols and queries and leaves quote loading to the search caller", async () => {
  const calls: string[] = [];
  const token = signal();
  const api = createMarketDataApi(
    "http://localhost:5274/",
    async (url, options) => {
      calls.push(String(url));
      assert.equal(options?.signal, token);
      return Response.json(
        String(url).includes("/search?")
          ? [
              {
                symbol: "BRK.B:NYSE",
                companyName: "Berkshire",
                exchange: "NYSE",
                currency: null,
                instrumentType: "Common Stock",
              },
            ]
          : quote,
      );
    },
  );
  await api.quote(" brk.b:nyse ", token);
  await api.search("a & b", token);
  assert.deepEqual(calls, [
    "http://localhost:5274/api/stocks/BRK.B%3ANYSE/quote",
    "http://localhost:5274/api/stocks/search?query=a+%26+b",
  ]);
  assert.equal(api.metadata("BRK.B:NYSE")?.companyName, "Berkshire");
  assert.equal(api.metadata("BRK.B:NYSE")?.instrumentType, "Common Stock");
});

test("crypto quotes use a query parameter that preserves the pair through routing", async () => {
  const api = createMarketDataApi("", async (url) => {
    const request = new URL(String(url), "http://localhost");
    assert.equal(request.pathname, "/api/stocks/by-symbol/quote");
    assert.equal(request.searchParams.get("symbol"), "BTC/USD:BINANCE");
    return Response.json({ ...quote, symbol: "BTC/USD:BINANCE" });
  });
  assert.equal((await api.quote("BTC/USD:BINANCE", signal())).symbol, "BTC/USD:BINANCE");
});
test("empty query and previously cached search generate no requests", async () => {
  let count = 0;
  const api = createMarketDataApi("", async () => {
    count++;
    return Response.json([]);
  });
  assert.deepEqual(await api.search("  ", signal()), []);
  await api.search("unknown", signal());
  await api.search("unknown", signal());
  assert.equal(count, 1);
});
for (const [status, key] of [
  [400, "invalid"],
  [404, "notFound"],
  [429, "rateLimited"],
  [500, "serverError"],
  [502, "invalidResponse"],
  [503, "unavailable"],
  [504, "timeout"],
] as const) {
  test(`safe ${status} message, no automatic retry or cached error`, async () => {
    let count = 0;
    const api = createMarketDataApi("", async () => {
      count++;
      return new Response("technical provider details", { status });
    });
    await assert.rejects(
      api.quote("AAPL", signal()),
      (error) =>
        error instanceof MarketDataError &&
        errorKey(error) === `marketApi.${key}` &&
        !error.message.includes("technical"),
    );
    assert.equal(count, 1);
    await assert.rejects(api.quote("AAPL", signal()));
    assert.equal(count, 2);
  });
}
test("malformed numeric quote rejected; null optional fields retained", async () => {
  const valid = createMarketDataApi("", async () => Response.json(quote));
  const { receivedAtUtc, ...parsed } = await valid.quote("AAPL", signal());
  assert.ok(Number.isFinite(Date.parse(receivedAtUtc!)));
  assert.deepEqual(parsed, quote);
  for (const bad of [
    { ...quote, price: "204" },
    { ...quote, volume: -1 },
    { ...quote, price: 0, priceDecimal: '0' },
  ]) {
    const api = createMarketDataApi("", async () => Response.json(bad));
    await assert.rejects(
      api.quote("AAPL", signal()),
      (error) => error instanceof MarketDataError && error.status === 502,
    );
  }
});
test("network failure is safe; already cancelled request has zero calls", async () => {
  let count = 0;
  const api = createMarketDataApi("", async () => {
    count++;
    throw Error("network internals");
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(api.quote("AAPL", controller.signal), {
    name: "AbortError",
  });
  assert.equal(count, 0);
  await assert.rejects(
    api.quote("AAPL", signal()),
    (error) =>
      error instanceof MarketDataError &&
      errorKey(error) === "marketApi.offline",
  );
});
test("aborted late response is discarded and not cached", async () => {
  let complete!: (value: Response) => void;
  let count = 0;
  const api = createMarketDataApi("", () => {
    count++;
    return new Promise((resolve) => {
      complete = resolve;
    });
  });
  const controller = new AbortController();
  const request = api.quote("AAPL", controller.signal);
  controller.abort();
  complete(Response.json(quote));
  await assert.rejects(request, { name: "AbortError" });
  const next = api.quote("AAPL", signal());
  complete(Response.json(quote));
  await next;
  assert.equal(count, 2);
});

test("visible quotes use at most three concurrent calls and publish successes alongside failures", async () => {
  let active = 0,
    maximum = 0,
    calls = 0;
  const symbols = ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL", "SPY:NYSE"];
  const { promise, resolve } = Promise.withResolvers<Map<string, MarketQuoteResult>>();
  const loader = createMarketQuoteLoader(async (symbol) => {
    calls++;
    active++;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active--;
    if (symbol === "NVDA") throw new Error("offline");
    return { ...quote, symbol };
  }, current => {
    if (current.size === symbols.length) resolve(current);
  });
  loader.setSymbols([...symbols, "SPY:NYSE"]);
  const rows = await promise;
  assert.equal(calls, 6);
  assert.equal(maximum, 3);
  assert.equal([...rows.values()].filter((row) => row.quote).length, 5);
  assert.equal(rows.get("SPY:NYSE")?.quote?.price, 204.5);
  assert.equal(rows.get("NVDA")?.error, "marketApi.offline");
});
test("enrichment uses StockLab only, has independent long caches and safe failures", async () => {
  const calls: string[] = [];
  const api = createMarketDataApi("", async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/fundamentals"))
      return new Response("", { status: 503 });
    return Response.json({ symbol: "MSFT", pngUrl: null, svgUrl: null });
  });
  await assert.rejects(api.fundamentals("MSFT", signal()));
  assert.equal((await api.logo("MSFT", signal())).pngUrl, null);
  await api.logo("MSFT", signal());
  assert.deepEqual(calls, [
    "/api/stocks/MSFT/fundamentals",
    "/api/stocks/MSFT/logo",
  ]);
});

test("cached logo consumers are notified without issuing their own external request", async () => {
  let calls = 0;
  let notifications = 0;
  const api = createMarketDataApi("", async () => {
    calls++;
    return Response.json({
      symbol: "MSFT",
      pngUrl: "https://cdn.alphavantage.co/logos/MSFT.png",
      svgUrl: null,
    });
  });
  const unsubscribe = api.subscribeLogos(() => notifications++);
  assert.equal(api.cachedLogo("MSFT"), undefined);
  await api.logo("MSFT", signal());
  assert.equal(api.cachedLogo("msft")?.symbol, "MSFT");
  assert.equal(notifications, 1);
  assert.equal(calls, 1);
  await api.logo("MSFT", signal());
  assert.equal(calls, 1);
  assert.equal(notifications, 1);
  unsubscribe();
});


test("one movers response fills all lists and invalid mover numerics are rejected", async () => {
  let calls = 0;
  const row = { symbol: "TSLA", price: 123.4, change: 2.3, changePercent: 1.9, volume: 12345 };
  const payload = { lastUpdated: "2026-09-04", gainers: [row], losers: [], mostActive: [row] };
  const api = createMarketDataApi("", async () => { calls++; return Response.json(payload); });
  const first = await api.movers(signal());
  const { receivedAtUtc, ...parsed } = first;
  assert.ok(Number.isFinite(Date.parse(receivedAtUtc!)));
  assert.deepEqual(parsed, payload);
  assert.deepEqual(await api.movers(signal()), first);
  assert.equal(calls, 1);
  const invalid = createMarketDataApi("", async () => Response.json({ ...payload, gainers: [{ ...row, volume: null }] }));
  await assert.rejects(invalid.movers(signal()), MarketDataError);
});

test("logo cache lasts thirty days with no repeated request during its lifetime", async () => {
  const originalNow = Date.now;
  let time = originalNow(); let calls = 0;
  Date.now = () => time;
  try {
    const api = createMarketDataApi("", async () => { calls++; return Response.json({ symbol: "MSFT", pngUrl: null, svgUrl: null }); });
    await api.logo("MSFT", signal());
    time += 29 * 86_400_000;
    await api.logo("MSFT", signal());
    assert.equal(calls, 1);
    time += 2 * 86_400_000;
    await api.logo("MSFT", signal());
    assert.equal(calls, 2);
  } finally { Date.now = originalNow; }
});

test("quote requests stay in flight for overlapping rows and discard results for rows that leave", async () => {
  const inFlight = new Map<string, { complete: () => void; signal: AbortSignal }>();
  const rendered: string[][] = [];
  const calls: string[] = [];
  const loader = createMarketQuoteLoader(async (symbol, signal) => {
    calls.push(symbol);
    await new Promise<void>(complete => inFlight.set(symbol, { complete, signal }));
    return { ...quote, symbol };
  }, results => rendered.push([...results.keys()]));
  loader.setSymbols(["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL"]);
  await Promise.resolve();
  assert.deepEqual([...inFlight.keys()], ["AAPL", "MSFT", "NVDA"]);
  inFlight.get("AAPL")!.complete();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(rendered, [["AAPL"]]);
  assert.ok(inFlight.has("AMZN"));

  loader.setSymbols(["AAPL", "NVDA", "AMZN", "SPY:NYSE"]);
  await Promise.resolve();
  assert.equal(inFlight.get("MSFT")!.signal.aborted, true);
  assert.equal(inFlight.get("NVDA")!.signal.aborted, false);
  assert.deepEqual(calls, ["AAPL", "MSFT", "NVDA", "AMZN", "SPY:NYSE"]);
  inFlight.get("MSFT")!.complete();
  inFlight.get("NVDA")!.complete();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(rendered, [["AAPL"], ["AAPL", "NVDA"]]);
  assert.equal(inFlight.has("GOOGL"), false);

  loader.dispose();
  inFlight.get("AMZN")!.complete();
  inFlight.get("SPY:NYSE")!.complete();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(rendered, [["AAPL"], ["AAPL", "NVDA"]]);
});
