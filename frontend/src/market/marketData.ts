import { errorKey, type MarketAssetCategory, type StockQuote, type StockSearchResult } from "../api/marketDataApi.ts";

export const assetCategories = ["stocks", "etfs", "indices", "crypto"] as const;
export type MarketAssetFilter = "all" | MarketAssetCategory;

const categoryForType: Record<string, MarketAssetCategory> = {
  "Common Stock": "stocks",
  "Preferred Stock": "stocks",
  "American Depositary Receipt": "stocks",
  "Global Depositary Receipt": "stocks",
  "Depositary Receipt": "stocks",
  REIT: "stocks",
  ETF: "etfs",
  Index: "indices",
  Indices: "indices",
  "Digital Currency": "crypto",
  Cryptocurrency: "crypto",
};

export function matchesAssetFilter(asset: StockSearchResult, filter: MarketAssetFilter) {
  return filter === "all" || (asset.instrumentType != null && categoryForType[asset.instrumentType] === filter);
}

function normalizeSearchText(value: string) {
  return value.trim().replace(/\s+/gu, " ").toUpperCase();
}

export function parseMarketSearch(value: string) {
  const term = normalizeSearchText(value);
  const listing = /^([^\s:]+)\s*:\s*([A-Z0-9][A-Z0-9 ._-]*)$/u.exec(term);
  // Twelve Data's search expects the bare ticker. Keep the exchange for ranking the returned listings.
  return listing ? { term: `${listing[1]}:${listing[2]}`, lookup: listing[1] } : { term, lookup: term };
}

const corporateSuffix = /(?:[, ]+(?:INC|INCORPORATED|CORP|CORPORATION|LTD|LIMITED|PLC)\.?)+$/u;
const usStockExchanges = new Set(["NASDAQ", "NYSE", "AMEX"]);

function searchRelevance(symbol: string, name: string, query: string, issuer: string) {
  const ticker = symbol.split(":", 1)[0];
  if (symbol === query && symbol.includes(":")) return 0;
  if (ticker === query) return 1;
  if (name === query) return 2;
  if (name.replace(corporateSuffix, "") === issuer) return query === issuer ? 2 : 3;
  if (ticker.startsWith(query) || name.startsWith(query)) return 4;
  if (symbol.includes(query) || name.includes(query)) return 5;
  return 6;
}

export function rankMarketSearchResults(assets: StockSearchResult[], query: string, filter: MarketAssetFilter) {
  const issuer = query.replace(corporateSuffix, "");
  const seen = new Set<string>();
  const ranked = [];
  for (const asset of assets) {
    const symbol = normalizeSearchText(asset.symbol);
    if (seen.has(symbol) || !matchesAssetFilter(asset, filter)) continue;
    seen.add(symbol);

    const relevance = searchRelevance(symbol, normalizeSearchText(asset.companyName), query, issuer);
    // For equally exact matches, favor the USD listings on the main US exchanges used in Market.
    const preferredListing = relevance <= 3 && asset.instrumentType === "Common Stock" && asset.currency === "USD"
      && usStockExchanges.has(normalizeSearchText(asset.exchange ?? ""));
    ranked.push({ asset, relevance, preferredListing });
  }
  return ranked
    .sort((left, right) => left.relevance - right.relevance || Number(right.preferredListing) - Number(left.preferredListing))
    .map(({ asset }) => asset);
}

export function canWatchSymbol(symbol: string) {
  return symbol.length <= 32 && !symbol.includes("/");
}

export async function loadMarketCatalog(
  filter: MarketAssetFilter,
  browse: (category: MarketAssetCategory, signal: AbortSignal) => Promise<StockSearchResult[]>,
  signal: AbortSignal,
) {
  const categories = filter === "all" ? assetCategories : [filter];
  const responses = await Promise.allSettled(categories.map(category => browse(category, signal)));
  signal.throwIfAborted();
  const groups = responses.flatMap(response => response.status === "fulfilled" ? [response.value] : []);
  const failure = responses.find(response => response.status === "rejected");
  if (!groups.length && failure) throw failure.reason;

  const assets = Array.from({ length: Math.max(0, ...groups.map(group => group.length)) }, (_, index) =>
    groups.flatMap(group => group[index] ? [group[index]] : []),
  ).flat();
  return { assets, partial: failure !== undefined };
}

export type MarketQuoteResult = { quote: StockQuote; error?: never } | { quote?: never; error: string };

export function createMarketQuoteLoader(
  load: (symbol: string, signal: AbortSignal) => Promise<StockQuote>,
  onUpdate: (results: Map<string, MarketQuoteResult>) => void,
) {
  let requested = new Set<string>();
  const inFlight = new Map<string, AbortController>();
  const settled = new Map<string, MarketQuoteResult>();
  const publish = () => onUpdate(new Map(settled));

  async function request(symbol: string, { signal }: AbortController) {
    let result: MarketQuoteResult;
    try {
      result = { quote: await load(symbol, signal) };
    } catch (error) {
      result = { error: errorKey(error) };
    }
    if (signal.aborted) return;
    inFlight.delete(symbol);
    settled.set(symbol, result);
    publish();
    startNext();
  }

  function startNext() {
    for (const symbol of requested) {
      if (inFlight.size === 3) break;
      if (settled.has(symbol) || inFlight.has(symbol)) continue;
      const controller = new AbortController();
      inFlight.set(symbol, controller);
      void request(symbol, controller);
    }
  }

  return {
    setSymbols(symbols: readonly string[]) {
      requested = new Set(symbols);
      // Preserve overlapping rows while a filter, search source, or page changes.
      for (const [symbol, controller] of inFlight) {
        if (!requested.has(symbol)) {
          controller.abort();
          inFlight.delete(symbol);
        }
      }
      const count = settled.size;
      for (const symbol of settled.keys()) {
        if (!requested.has(symbol)) settled.delete(symbol);
      }
      if (settled.size !== count) publish();
      queueMicrotask(startNext);
    },
    retry() {
      for (const symbol of requested) {
        if (settled.get(symbol)?.error) settled.delete(symbol);
      }
      publish();
      startNext();
    },
    dispose() {
      requested.clear();
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
      settled.clear();
    },
  };
}
