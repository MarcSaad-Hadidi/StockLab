import { i18n } from "../src/i18n/i18n.ts";
import { registerHooks } from "node:module";

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { createElement, act, StrictMode } from "react";

import { useMarketRequest } from "../src/market/useMarketRequest.ts";
import { createMarketDataApi } from "../src/api/marketDataApi.ts";
import type { AlertTerms } from "../src/alerts/alertsData.ts";
import type { StockQuote } from "../src/api/marketDataApi.ts";
const dom = new JSDOM('<!doctype html><div id="root"></div>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css"))
      return {
        format: "module",
        shortCircuit: true,
        source: "export default {}",
      };
    // This failure-path test must never render a chart; avoid loading the canvas library in Node.
    if (url.includes('/components/charts/FinancialLineChart')) return { format: 'module', shortCircuit: true, source: 'export function FinancialLineChart() { throw new Error("Chart rendered without history") }' };
    return nextLoad(url, context);
  },
});
const pause = (ms = 20) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
function marketQuote(symbol: string): StockQuote {
  return { symbol, name: symbol, exchange: "NASDAQ", currency: "USD", price: 123.45, priceDecimal: '123.45',
    change: -0.5, changePercent: -0.4, volume: null, asOfUtc: "2026-09-04T20:00:00Z", source: 'Mock',
    open: null, high: null, low: null, previousClose: null, averageVolume: null,
    isMarketOpen: false, fiftyTwoWeek: null };
}
function Probe({
  query,
  load,
  enabled = true,
  delay = 0,
}: {
  query: string;
  load: (s: AbortSignal) => Promise<string>;
  enabled?: boolean;
  delay?: number;
}) {
  const state = useMarketRequest(query, load, enabled, delay);
  return createElement(
    "div",
    null,
    state.data ?? state.error ?? (state.loading ? "loading" : "idle"),
  );
}
test("debounce, StrictMode replay, stale response, empty query, and unmount cancellation", async () => {
  const root = createRoot(document.getElementById("root")!);
  const signals: AbortSignal[] = [];
  const pending: Array<(v: string) => void> = [];
  const load = (s: AbortSignal) => {
    signals.push(s);
    return new Promise<string>((resolve) => pending.push(resolve));
  };
  const render = async (query: string, enabled = true) =>
    act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(Probe, { query, load, delay: 450, enabled }),
        ),
      );
    });
  try {
    await render("", false);
    await pause();
    assert.equal(signals.length, 0);
    await render("a");
    await pause(50);
    await render("ap");
    await pause(50);
    await render("apple");
    await pause(480);
    assert.equal(signals.length, 1);
    await render("microsoft");
    assert.equal(signals[0].aborted, true);
    await act(async () => pending[0]("stale apple"));
    assert.doesNotMatch(document.body.textContent!, /stale apple/);
    await pause(480);
    assert.equal(signals.length, 2);
    await act(async () => pending[1]("MSFT"));
    assert.match(document.body.textContent!, /MSFT/);
    await render("", false);
    assert.equal(document.body.textContent, "idle");
    await render("NVDA");
    await pause(480);
    assert.equal(signals.length, 3);
  } finally {
    await act(async () => root.unmount());
  }
  assert.equal(signals.at(-1)?.aborted, true);
});
test("independent quote and history failures preserve successful price; no polling", async () => {
  const root = createRoot(document.getElementById("root")!);
  const calls: string[] = [];
  const api = createMarketDataApi("", async (url) => {
    calls.push(String(url));
    return String(url).endsWith("/quote")
      ? Response.json({
          symbol: "AAPL",
          price: 204.5, priceDecimal: '204.5',
          change: 1,
          changePercent: 0.5,
          volume: 100,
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
        })
      : new Response("", { status: 504 });
  });
  const loadQuote = async (s: AbortSignal) =>
    String((await api.quote("AAPL", s)).price);
  const loadHistory = async (s: AbortSignal) =>
    String(
      (
        await api.history(
          "AAPL",
          { from: "2026-06-01", to: "2026-09-08", interval: "Day" },
          s,
        )
      ).bars.length,
    );
  try {
    await act(async () =>
      root.render(
        createElement(
          "div",
          null,
          createElement(Probe, { query: "quote", load: loadQuote }),
          createElement(Probe, { query: "history", load: loadHistory }),
        ),
      ),
    );
    await pause();
    assert.match(document.body.textContent!, /204.5/);
    assert.match(document.body.textContent!, /marketApi.timeout/);
    await pause(500);
    assert.equal(calls.length, 2);
  } finally {
    await act(async () => root.unmount());
  }
});

test("stock badges keep account-linked symbols local by default", async () => {
  Object.assign(globalThis, { React: await import("react") });
  const { StockLogo } = await import("../src/market/StockLogo.tsx");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(StockLogo, { symbol: "MSFT:NASDAQ" })));
    assert.equal(host.querySelectorAll("img").length, 0, "a private symbol must not issue an image request");
    assert.equal(host.textContent, "MSFT");
    assert.equal(host.querySelector("span")?.title, "MSFT:NASDAQ");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("public market logos use a fixed provider and broken images retain the ticker fallback", async () => {
  // The node test harness uses classic JSX for imported components.
  Object.assign(globalThis, { React: await import("react") });
  const { StockLogo } = await import("../src/market/StockLogo.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = marketDataApi.logo;
  let calls = 0;
  marketDataApi.logo = async (symbol) => {
    calls++;
    return {
      symbol,
      pngUrl: "https://cdn.alphavantage.co/logos/MSFT.png",
      svgUrl: null,
    };
  };
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(createElement(StockLogo, { symbol: "MSFT", allowExternalLogo: true })),
    );
    await pause();
    assert.equal(calls, 0);
    const img = host.querySelector("img")!;
    assert.ok(img);
    assert.equal(img.getAttribute("src"), "https://api.elbstream.com/logos/symbol/MSFT");
    await act(async () => img.dispatchEvent(new dom.window.Event("error")));
    assert.equal(host.textContent, "MSFT");
    assert.equal(calls, 0);
    await act(async () => root.render(createElement(StockLogo, { symbol: "TSLA:NASDAQ", allowExternalLogo: true })));
    assert.equal(host.querySelector('img')?.getAttribute('src'), 'https://api.elbstream.com/logos/symbol/TSLA');
    await act(async () => root.render(createElement(StockLogo, { symbol: "ABC:LSE", allowExternalLogo: true })));
    assert.equal(host.querySelector('img'), null, 'Never substitute a US logo for a foreign ticker');
    await act(async () => root.render(createElement(StockLogo, { symbol: "https://example.test/ticker", allowExternalLogo: true })));
    assert.equal(host.querySelectorAll('img').length, 0, 'Never allow a symbol to supply an arbitrary URL');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    marketDataApi.logo = original;
  }
});


test("Stock Details keeps a real supplied quote when enrichment/history fail and never restores a mock on quote failure", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { StockDetailsPage } = await import("../src/market/StockDetailsPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const { MarketDataError } = await import("../src/api/marketDataApi.ts");
  const original = { search: marketDataApi.search, quote: marketDataApi.quote, history: marketDataApi.history, logo: marketDataApi.logo, fundamentals: marketDataApi.fundamentals, earnings: marketDataApi.earnings };
  marketDataApi.search = async ticker => ticker === "TSLA"
    ? [{ symbol: "TSLA:NASDAQ", instrumentType: "Common Stock", exchange: "NASDAQ", companyName: "Test Tesla", currency: "USD" }]
    : [];
  let quoteCalls = 0;
  marketDataApi.quote = async symbol => {
    quoteCalls++;
    if (symbol === "UNKNOWN") throw new MarketDataError(404);
    return { symbol, name: "Test Tesla", exchange: "NASDAQ", currency: "USD", price: 321.45, priceDecimal: '321.45', change: 1, changePercent: .3, volume: 100, asOfUtc: "2026-09-04T20:00:00Z", open: null, high: null, low: null, previousClose: null, averageVolume: null, isMarketOpen: false, fiftyTwoWeek: null };
  };
  marketDataApi.history = async () => { throw new MarketDataError(503); };
  marketDataApi.logo = async () => { throw new MarketDataError(503); };
  marketDataApi.fundamentals = async () => { throw new MarketDataError(503); };
  marketDataApi.earnings = async () => { throw new MarketDataError(503); };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: "TSLA", onBack() {} })));
    await pause(120);
    assert.match(document.body.textContent!, /321.45/);
    assert.match(document.body.textContent!, /Test Tesla/);
    assert.equal(document.querySelector(".market-stock-logo-symbol")?.textContent, "TSLA");
    assert.equal(document.querySelectorAll(".market-stock-logo img, .stock-logo-attribution").length, 0);
    const loadInsights = Array.from(document.querySelectorAll('button')).find(button => button.textContent?.trim() === i18n.t('marketApi.loadInsights'));
    assert.ok(loadInsights);
    await act(async () => loadInsights.click());
    await pause(350);
    assert.match(document.body.textContent!, /321.45/);
    assert.ok(document.querySelectorAll('[role="alert"]').length >= 3);

    assert.equal(document.querySelector("canvas"), null);
    assert.ok(document.querySelector('.stock-trade-submit[disabled]'));
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: "UNKNOWN", onBack() {} })));
    await pause(120);
    assert.doesNotMatch(document.body.textContent!, /321.45|191.45|415.60|892.72/);
    assert.equal(document.querySelector("canvas"), null);
    assert.equal(quoteCalls, 2);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});


test("chart clicks debounce to the selected period and cancel abandoned queued history", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { StockDetailsPage } = await import("../src/market/StockDetailsPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { quote: marketDataApi.quote, history: marketDataApi.history };
  const requests: Array<{ range?: string; latest?: boolean; signal: AbortSignal; complete: () => void }> = [];
  marketDataApi.quote = async () => { throw new Error("offline quote fixture"); };
  marketDataApi.history = (symbol, query, signal, range) => new Promise((resolve, reject) => {
    requests.push({ range, latest: "latest" in query && query.latest === true, signal: signal!, complete: () => resolve({ symbol, interval: query.interval, currency: 'USD', bars: [] }) });
    signal!.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  });
  const root = createRoot(document.getElementById("root")!);
  const clickRange = async (name: string) => {
    const button = [...document.querySelectorAll('.stock-range-tabs button')].find(b => b.textContent === name) as HTMLButtonElement;
    assert.ok(button, name);
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: 'AAPL', onBack() {} })));
    await pause(350);
    assert.deepEqual(requests.map(r => r.range), ['3M']);
    await clickRange('1M');
    await clickRange('6M');
    await clickRange('1Y');
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests.length, 1);
    await pause(350);
    assert.deepEqual(requests.map(r => r.range), ['3M', '1Y']);
    assert.match(document.querySelector('.stock-price-chart')!.textContent!, /Loading price history/);
    assert.equal(document.querySelector('.stock-price-chart [role="alert"]'), null);
    await act(async () => requests[1].complete());
    assert.match(document.querySelector('.stock-price-chart')!.textContent!, new RegExp(i18n.t('marketApi.noHistory')));
    await pause(350);
    assert.equal(requests.length, 2, 'No polling or automatic retries');
    await clickRange('1D');
    await pause(350);
    assert.equal(requests[2]?.range, '1D', 'an unavailable quote must not block the chart');
    assert.equal(requests[2].latest, true);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("a confirmed empty history is a status while a provider failure offers a retry", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { StockDetailsPage } = await import("../src/market/StockDetailsPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { quote: marketDataApi.quote, history: marketDataApi.history };
  marketDataApi.quote = async () => { throw new Error("offline quote fixture"); };
  let historyCalls = 0;
  marketDataApi.history = createMarketDataApi("", async () => {
    historyCalls++;
    return historyCalls === 1
      ? Response.json({ error: "market_data_provider_rate_limited" }, { status: 503 })
      : Response.json({ error: "market_data_history_unavailable" }, { status: 404 });
  }).history;
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: 'AAPL', instrumentType: 'Common Stock', onBack() {} })));
    await pause(350);
    const chart = document.querySelector('.stock-price-chart')!;
    const retry = chart.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    assert.ok(retry);
    assert.match(chart.textContent!, /request limit/);
    await act(async () => retry.click());
    await pause(350);
    assert.equal(chart.querySelector('[role="alert"]'), null);
    assert.equal(chart.querySelector('[role="status"]')?.textContent, i18n.t('marketApi.noHistory'));
    assert.equal(historyCalls, 2);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("alert market search is debounced, limits results to USD, and requires a selected stock and valid target", async t => {
  Object.assign(globalThis, { React: await import("react") });
  const { AlertForm } = await import("../src/alerts/AlertForm.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const search = t.mock.method(marketDataApi, "search", async () => [
    { symbol: "TSLA", companyName: "Test Tesla", exchange: "NASDAQ", currency: "USD" },
    { symbol: "TSLA:TSX", companyName: "Test Canadian Listing", exchange: "TSX", currency: "CAD" },
  ]);
  const onSave = t.mock.fn<(terms: AlertTerms & { symbol: string }) => Promise<boolean>>(async () => true);
  const root = createRoot(document.getElementById("root")!);
  const fill = (selector: string, value: string) => act(async () => {
    const input = document.querySelector<HTMLInputElement>(selector);
    assert.ok(input, selector);
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  try {
    await act(async () => root.render(createElement(AlertForm, {
      editing: null, disabled: false, saving: false, onCancel: () => {}, onSave,
    })));
    const form = document.querySelector<HTMLFormElement>("#create-alert-form")!;
    const submit = () => act(async () => form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
    await fill("#alert-market-search", "tesla");
    await submit();
    assert.equal(onSave.mock.callCount(), 0);
    await pause(520);
    assert.match(form.textContent!, /Test Tesla/);
    assert.doesNotMatch(form.textContent!, /Test Canadian Listing/);
    assert.equal(search.mock.callCount(), 1);
    await act(async () => form.querySelector<HTMLButtonElement>(".alert-search-results button")!.click());
    await submit();
    assert.equal(onSave.mock.callCount(), 0);
    await fill("#inline-alert-target", "180,1234");
    await submit();
    assert.deepEqual(onSave.mock.calls[0].arguments[0], { symbol: "TSLA", condition: "above", targetPrice: "180.1234" });
    await pause(520);
    assert.equal(search.mock.callCount(), 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Market shows search results below the filters and restores discovery with the selected filter", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { MarketPage } = await import("../src/market/MarketPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { browse: marketDataApi.browse, search: marketDataApi.search, quote: marketDataApi.quote, movers: marketDataApi.movers };
  const asset = (symbol: string, instrumentType: string) => ({ symbol, instrumentType, companyName: symbol, exchange: null, currency: "USD" });
  const stocks = Array.from({ length: 11 }, (_, i) => asset(`STOCK${i + 1}`, "Common Stock"));
  const etf = asset("SPY:NYSE", "ETF");
  const index = asset("000001:SSE", "Index");
  const indexedSearchResult = asset("NDX:INDEX", "Index");
  const crypto = asset("BTC/USD:BINANCE", "Digital Currency");
  const fixtures = { stocks, etfs: [etf], indices: [index], crypto: [crypto] };
  marketDataApi.browse = async category => fixtures[category];
  marketDataApi.search = async () => [...stocks, etf, crypto, indexedSearchResult];
  const requests: string[] = [];
  marketDataApi.quote = async symbol => {
    requests.push(symbol);
    const quote = marketQuote(symbol);
    if (symbol === crypto.symbol) return { ...quote, price: 0.00000019, priceDecimal: '0.00000019' };
    if (symbol === index.symbol) return { ...quote, currency: 'CNY' };
    return quote;
  };
  marketDataApi.movers = async () => ({ lastUpdated: null, gainers: [], losers: [], mostActive: [] });
  const opened: Array<[string, string | null | undefined]> = [];
  const root = createRoot(document.getElementById("root")!);
  const symbols = () => [...document.querySelectorAll(".market-results-table .market-symbol-cell strong")]
    .map(node => node.textContent);
  const filter = async (name: string) => {
    const button = [...document.querySelectorAll<HTMLButtonElement>(".market-filter-tab")]
      .find(node => node.textContent === name)!;
    await act(async () => button.click());
    assert.equal(button.getAttribute("aria-pressed"), "true");
  };
  try {
    await act(async () => root.render(createElement(MarketPage, { onOpenStock: (symbol, type) => opened.push([symbol, type]) })));
    await pause();
    const searchInput = document.querySelector<HTMLInputElement>(".market-search-bar input")!;
    const query = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(searchInput, value);
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const panel = document.querySelector(".market-results-panel")!;
    const filters = document.querySelector(".market-filter-row")!;
    const discoveryCards = () => document.querySelectorAll(".market-overview-card").length;
    assert.equal(discoveryCards(), 3);
    await pause();
    assert.equal(requests.length, 10, "featured and catalogue rows share the same quotes");
    assert.deepEqual(new Set(requests), new Set(symbols()), "the catalogue only requests the current page");
    requests.length = 0;

    await query("test");
    assert.equal(discoveryCards(), 0, "discovery is removed as soon as a query is entered");
    assert.ok(filters.nextElementSibling === panel, "results are directly after the filters");
    assert.equal(panel.querySelector("h2")?.textContent, i18n.t("market.searchResults"));
    assert.equal(panel.querySelector('[role="status"]')?.textContent, i18n.t("marketApi.loading"));
    await pause(520);
    assert.equal(symbols().length, 10);
    await pause();
    assert.deepEqual(new Set(requests), new Set(symbols()), "search quotes only the current result page");
    requests.length = 0;
    await act(async () => document.querySelectorAll<HTMLButtonElement>(".market-page-arrow")[1].click());
    assert.deepEqual(symbols(), ["STOCK11", etf.symbol, crypto.symbol, indexedSearchResult.symbol, index.symbol]);
    await pause();
    assert.deepEqual(new Set(requests), new Set(symbols()));
    const table = panel.querySelector(".market-results-table")!;
    assert.match(table.textContent!, /\$0\.00000019/);
    assert.match(table.textContent!, /-0\.40%/);
    const indexRow = [...table.querySelectorAll("tbody tr")].find(row => row.querySelector("strong")?.textContent === index.symbol)!;
    assert.equal(indexRow.children[3].textContent, 'CNY', "the quote supplies the currency actually used");

    await filter("Stocks");
    assert.deepEqual(symbols(), stocks.slice(0, 10).map(stock => stock.symbol));
    await filter("ETFs");
    assert.deepEqual(symbols(), [etf.symbol]);
    await filter("Indices");
    await pause(520);
    assert.deepEqual(symbols(), [indexedSearchResult.symbol, index.symbol]);
    await filter("Crypto");
    await pause(520);
    assert.deepEqual(symbols(), [crypto.symbol]);
    await act(async () => document.querySelector<HTMLButtonElement>(".market-results-table .market-symbol-cell")!.click());
    assert.deepEqual(opened, [[crypto.symbol, crypto.instrumentType]]);

    await query("   ");
    assert.equal(discoveryCards(), 3, "clearing the query restores all discovery cards");
    assert.equal(panel.querySelector("h2")?.textContent, i18n.t("market.availableAssets"));
    assert.equal(document.querySelector('.market-filter-tab[aria-pressed="true"]')?.textContent, "Crypto");
    assert.deepEqual(symbols(), [crypto.symbol]);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("Market ranks exact NVIDIA names and tickers ahead of partial matches while keeping listings distinct", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { MarketPage } = await import("../src/market/MarketPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { browse: marketDataApi.browse, search: marketDataApi.search, movers: marketDataApi.movers };
  const warrant = { symbol: "FD8PTX:MTA", companyName: "Put Warrant on NVIDIA Corp.", exchange: "MTA", currency: "EUR", instrumentType: "Warrant" };
  const italian = { symbol: "4NVDA:MTA", companyName: "NVIDIA", exchange: "MTA", currency: "EUR", instrumentType: "Common Stock" };
  const nasdaq = { symbol: "NVDA:NASDAQ", companyName: "NVIDIA Corporation", exchange: "NASDAQ", currency: "USD", instrumentType: "Common Stock" };
  const toronto = { symbol: "NVDA:TSX", companyName: "Nvidia Corporation", exchange: "TSX", currency: "CAD", instrumentType: "Depositary Receipt" };
  const etf = { symbol: "NVDX:NASDAQ", companyName: "NVIDIA Leveraged ETF", exchange: "NASDAQ", currency: "USD", instrumentType: "ETF" };
  const terms: string[] = [];
  marketDataApi.browse = async () => [];
  marketDataApi.search = async term => {
    terms.push(term);
    if (term.includes(":")) return [];
    return [italian, warrant, etf, toronto, nasdaq, nasdaq];
  };
  marketDataApi.movers = async () => ({ lastUpdated: null, gainers: [], losers: [], mostActive: [] });
  const root = createRoot(document.getElementById("root")!);
  const symbols = () => [...document.querySelectorAll(".market-results-table .market-symbol-cell strong")].map(node => node.textContent);
  try {
    await act(async () => root.render(createElement(MarketPage, { onOpenStock() {} })));
    const input = document.querySelector<HTMLInputElement>(".market-search-bar input")!;
    const query = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await pause(520);
    };

    await query("   nViDiA  ");
    assert.deepEqual(symbols(), [nasdaq.symbol, italian.symbol, toronto.symbol, etf.symbol, warrant.symbol]);
    await query("NVIDIA");
    assert.deepEqual(terms, ["NVIDIA"], "case and whitespace changes reuse the same search");
    await query("  NVIDIA   Corporation ");
    assert.equal(terms.at(-1), "NVIDIA CORPORATION");
    assert.equal(symbols()[0], nasdaq.symbol);
    await query("NVDA");
    assert.deepEqual(symbols().slice(0, 2), [nasdaq.symbol, toronto.symbol]);
    await query(" nvda : tsx ");
    assert.equal(terms.at(-1), "NVDA", "an exchange qualifier reuses the provider lookup for the ticker");
    assert.equal(symbols()[0], toronto.symbol);
    await query("NVID");
    assert.ok(symbols().indexOf(etf.symbol) < symbols().indexOf(warrant.symbol), "a name prefix outranks an internal match");
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("Market distinguishes empty results, an unavailable API, and the upstream credit limit", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { MarketPage } = await import("../src/market/MarketPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { browse: marketDataApi.browse, search: marketDataApi.search, movers: marketDataApi.movers };
  const api = createMarketDataApi("https://stocklab.example.test", async input => {
    const term = new URL(String(input)).searchParams.get("query")?.toLowerCase();
    if (term === "empty") return Response.json([]);
    if (term === "quota") return Response.json({ error: "market_data_provider_rate_limited" }, { status: 503 });
    return Response.json({ error: "market_data_provider_unavailable" }, { status: 503 });
  });
  marketDataApi.search = api.search;
  marketDataApi.browse = async () => [];
  marketDataApi.movers = async () => ({ lastUpdated: null, gainers: [], losers: [], mostActive: [] });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(MarketPage, { onOpenStock() {} })));
    const panel = document.querySelector(".market-results-panel")!;
    const input = document.querySelector<HTMLInputElement>(".market-search-bar input")!;
    for (const [term, message] of [["empty", "market.noAssetsFound"], ["offline", "marketApi.unavailable"], ["quota", "marketApi.providerRateLimited"]]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, term);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await pause(520);
      assert.equal(document.querySelectorAll(".market-overview-grid").length, 0);
      assert.ok(document.querySelector(".market-filter-row")?.nextElementSibling === panel);
      if (term === "empty") {
        assert.equal(panel.querySelector(".market-empty-state")?.textContent?.trim(), i18n.t(message));
        assert.equal(panel.querySelectorAll('[role="alert"]').length, 0);
      } else {
        assert.equal(panel.querySelector('[role="alert"] p')?.textContent, i18n.t(message));
        assert.equal(panel.querySelectorAll(".market-empty-state").length, 0);
      }
    }
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

for (const mode of ["partial", "total"] as const) {
  test("Market renders " + mode + " featured failure and explicit retry", async () => {
    Object.assign(globalThis, { React: await import("react") });
    await i18n.changeLanguage("en");
    const { MarketPage } = await import("../src/market/MarketPage.tsx");
    const { marketDataApi } = await import("../src/api/marketDataClient.ts");
    const { MarketDataError } = await import("../src/api/marketDataApi.ts");
    const original = { browse: marketDataApi.browse, quote: marketDataApi.quote, logo: marketDataApi.logo, movers: marketDataApi.movers };
    let recovered = false;
    const requests: string[] = [];
    marketDataApi.browse = async category => category === "stocks"
      ? ["AAPL", "MSFT", "NVDA", "AMZN", "GOOGL"].map(symbol => ({
          symbol, companyName: symbol, exchange: "NASDAQ", currency: "USD", instrumentType: "Common Stock",
        }))
      : [];
    marketDataApi.quote = async symbol => {
      requests.push(symbol);
      if (!recovered && (mode === "total" || symbol === "NVDA")) throw new MarketDataError(503, mode === "partial");
      return marketQuote(symbol);
    };
    marketDataApi.logo = async symbol => ({ symbol, pngUrl: null, svgUrl: null });
    marketDataApi.movers = async () => { throw new MarketDataError(503); };
    const root = createRoot(document.getElementById("root")!);
    try {
      await act(async () => root.render(createElement(MarketPage, { onOpenStock() {} })));
      await pause();
      const popular = document.querySelector(".market-overview-card-popular")!;
      const results = document.querySelector(".market-results-panel")!;
      assert.equal(popular.querySelector(".market-stock-logo img")?.getAttribute("src"), "https://api.elbstream.com/logos/symbol/AAPL");
      assert.equal(document.querySelector(".stock-logo-attribution a")?.getAttribute("href"), "https://elbstream.com");
      assert.equal(document.querySelectorAll('.market-overview-card-positive .market-overview-row, .market-overview-card-negative .market-overview-row').length, 0, 'Unavailable rankings never fall back to popular quotes');
      assert.ok(results.querySelector('[role="alert"]'));
      assert.equal(popular.querySelectorAll(".market-stock-quote strong").length, 5);
      assert.doesNotMatch(popular.textContent!, /191.45|415.60|892.72/);
      if (mode === "partial") {
        assert.ok(results.querySelector('[role="alert"]')?.textContent?.includes(i18n.t("marketApi.providerRateLimited")));
        assert.match(popular.textContent!, /123.45/);
        const failed = Array.from(popular.querySelectorAll(".market-overview-row")).find(row => row.textContent?.includes("NVDA"))!;
        assert.match(failed.textContent!, /unavailable/i);
        assert.doesNotMatch(failed.textContent!, /123.45/);
      } else assert.doesNotMatch(popular.textContent!, /123\.45/);
      recovered = true;
      requests.length = 0;
      const retry = results.querySelector('[role="alert"] button') as HTMLButtonElement;
      assert.ok(retry);
      await act(async () => retry.click());
      await pause();
      assert.equal(results.querySelector('[role="alert"]'), null);
      assert.deepEqual(requests, mode === 'partial' ? ['NVDA'] : ['AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL']);
      assert.equal(popular.querySelectorAll(".market-overview-row").length, 5);
      assert.ok(Array.from(popular.querySelectorAll(".market-stock-quote strong")).every(node => node.textContent?.includes("123.45")));
      const quotedCells = [...document.querySelectorAll('.market-results-table td')].filter(cell => cell.textContent?.includes('123.45'));
      assert.equal(quotedCells.length, 5);
      for (const cell of quotedCells) {
        assert.match(cell.textContent!, /Mock · simulated data/);
        assert.equal(cell.querySelector('time')?.getAttribute('datetime'), '2026-09-04T20:00:00Z');
      }
    } finally {
      await act(async () => root.unmount());
      Object.assign(marketDataApi, original);
    }
  });
}

test("history 1M then 1Y then 5D cannot display an older response", async () => {
  const root = createRoot(document.getElementById("root")!);
  const requests: Array<{ signal: AbortSignal; complete: (value: string) => void }> = [];
  const load = (signal: AbortSignal) => new Promise<string>(complete => requests.push({ signal, complete }));
  try {
    for (const range of ["TSLA:1M", "TSLA:1Y", "TSLA:5D"]) {
      await act(async () => root.render(createElement(Probe, { query: range, load })));
      await pause();
    }
    assert.equal(requests.length, 3);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].signal.aborted, true);
    await act(async () => requests[2].complete("current 5D"));
    await act(async () => requests[1].complete("stale 1Y"));
    await act(async () => requests[0].complete("stale 1M"));
    assert.equal(document.getElementById("root")!.textContent, "current 5D");
  } finally { await act(async () => root.unmount()); }
});

test("Market ranks actual market movers by direction without substituting popular symbols", async () => {
  Object.assign(globalThis, { React: await import("react") });
  const { MarketPage } = await import("../src/market/MarketPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { quote: marketDataApi.quote, movers: marketDataApi.movers };
  marketDataApi.quote = async () => { throw new Error("offline quote fixture"); };
  const row = (symbol: string, changePercent: number) => ({ symbol, price: 20, change: 1, changePercent, volume: 50 });
  let calls = 0;
  marketDataApi.movers = async () => { calls++; return { lastUpdated: "2026-09-18", gainers: [row("SECOND", 2), row("WRONG", -2), row("FIRST", 10), row("FLAT", 0)], losers: [row("DOWN", -3), row("UP", 3), row("LOWEST", -20)], mostActive: [] }; };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(MarketPage, { onOpenStock() {} })));
    await pause();
    const symbols = (className: string) => [...document.querySelectorAll(`${className} .market-stock-copy strong`)].map(e => e.textContent);
    assert.deepEqual(symbols('.market-overview-card-positive'), ["FIRST", "SECOND"]);
    assert.deepEqual(symbols('.market-overview-card-negative'), ["LOWEST", "DOWN"]);
    assert.equal(calls, 1, 'One shared market request supplies both rankings');
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("trade inputs accept supported fractions and enforce the API precision", async () => {
  Object.assign(globalThis, { React: await import("react") });
  const { StockDetailsPage } = await import("../src/market/StockDetailsPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { quote: marketDataApi.quote, history: marketDataApi.history };
  marketDataApi.quote = async symbol => ({ symbol, name: "Quantity Fixture", exchange: "NASDAQ", currency: "USD", price: 100, priceDecimal: '100', change: null, changePercent: null, volume: null, asOfUtc: "2026-09-18T20:00:00Z", open: null, high: null, low: null, previousClose: null, averageVolume: null, isMarketOpen: false, fiftyTwoWeek: null });
  marketDataApi.history = async () => { throw new Error("fixture unavailable history"); };
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: "AAPL", instrumentType: "Common Stock", onBack() {} })));
    await pause();
    const input = document.querySelector<HTMLInputElement>("#stock-quantity");
    assert.ok(input);
    for (const value of ["0.5", "1.5", "0.00000001", "1.12345678", "2"]) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      assert.equal(input.checkValidity(), true, `${value} should be accepted`);
    }
    for (const value of ["", "0", "-1", "0.000000001", "1.123456789"]) {
      input.value = value;
      assert.equal(input.checkValidity(), false, `${value} should be rejected`);
    }
    const orderType = document.querySelector<HTMLSelectElement>("#stock-order-type")!;
    await act(async () => {
      orderType.value = "limit";
      orderType.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const limit = document.querySelector<HTMLInputElement>("#stock-limit-price");
    assert.ok(limit);
    for (const value of ["0.0001", "0.001", "1.2345", "150.25", "2"]) {
      limit.value = value;
      assert.equal(limit.checkValidity(), true, `${value} limit should be accepted`);
    }
    for (const value of ["", "0", "-1", "0.00001", "1.23456"]) {
      limit.value = value;
      assert.equal(limit.checkValidity(), false, `${value} limit should be rejected`);
    }
    await act(async () => {
      orderType.value = "market";
      orderType.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(document.querySelector("#stock-limit-price"), null);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

test("Stock Details tabs show distinct real data, with no duplicate Chart or pretend AI", async () => {
  Object.assign(globalThis, { React: await import("react") });
  await i18n.changeLanguage("en");
  const { StockDetailsPage } = await import("../src/market/StockDetailsPage.tsx");
  const { marketDataApi } = await import("../src/api/marketDataClient.ts");
  const original = { quote: marketDataApi.quote, history: marketDataApi.history, fundamentals: marketDataApi.fundamentals, earnings: marketDataApi.earnings, news: marketDataApi.news };
  let fundamentalCalls = 0;
  let newsCalls = 0;
  marketDataApi.quote = async symbol => ({ symbol, name: "Fixture Company", exchange: "NASDAQ", currency: "USD", price: 100, priceDecimal: '100', change: 2, changePercent: 2, volume: 1000, asOfUtc: "2026-09-18T20:00:00Z", open: 98, high: 101, low: 97, previousClose: 98, averageVolume: 800, isMarketOpen: false, fiftyTwoWeek: null });
  marketDataApi.history = async () => { throw new Error("fixture unavailable history"); };
  marketDataApi.fundamentals = async symbol => { fundamentalCalls++; return { symbol, marketCap: 1000000, peRatio: 20, epsTtm: 5, dividendYield: .01, beta: 1.2, analystTargetPrice: 120, revenueTtm: 7654321, profitMargin: .25, analystRatings: { strongBuy: 2, buy: 3, hold: 1, sell: null, strongSell: null } }; };
  marketDataApi.earnings = async symbol => ({ symbol, nextEarningsDate: null });
  marketDataApi.news = async symbol => { newsCalls++; return { symbol, articles: [{ title: "Fixture Company: Real fixture headline", url: "https://example.com/article", source: "Fixture publisher", publishedAtUtc: "2026-09-18T18:00:00Z" }] }; };
  const root = createRoot(document.getElementById("root")!);
  const clickTab = async (name: string) => {
    const button = [...document.querySelectorAll('.stock-detail-tabs button')].find(b => b.textContent === name) as HTMLButtonElement;
    assert.ok(button, name);
    await act(async () => button.click());
    await pause();
  };
  try {
    await act(async () => root.render(createElement(StockDetailsPage, { requestedSymbol: 'TEST', instrumentType: 'Common Stock', onBack() {} })));
    await pause();
    const labels = [...document.querySelectorAll('.stock-detail-tabs button')].map(b => b.textContent);
    assert.ok(!labels.includes('Chart'));
    assert.ok(!labels.includes('AI Insights'));
    assert.equal(fundamentalCalls, 0);
    assert.equal(newsCalls, 0);
    await clickTab('Financials');
    assert.match(document.querySelector('.stock-data-panel')!.textContent!, /7,654,321/);
    await clickTab('Key Metrics');
    assert.match(document.querySelector('.stock-data-panel')!.textContent!, /P\/E/);
    await clickTab('Forecast');
    assert.match(document.querySelector('.stock-data-panel')!.textContent!, /120.00/);
    assert.match(document.querySelector('.stock-data-panel')!.textContent!, /20.00%/);
    await clickTab('Insights');
    assert.match(document.querySelector('.stock-data-panel')!.textContent!, /calculated from/);
    await clickTab('News');
    assert.equal(document.querySelector('.stock-news-list a')?.getAttribute('href'), 'https://example.com/article');
    assert.match(document.querySelector('.stock-news-list')!.textContent!, /Real fixture headline/);
    assert.equal(newsCalls, 1);
  } finally {
    await act(async () => root.unmount());
    Object.assign(marketDataApi, original);
  }
});

