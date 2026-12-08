import { isPositiveOperand } from './decimalAmount'

export type MarketDataSource = 'Mock' | 'TwelveData' | 'AlphaVantage';
export type QuoteProvenance = {
  source?: MarketDataSource | null;
  asOfUtc?: string | null;
  receivedAtUtc?: string | null;
};

const persistedQuoteSources = ['Mock', 'TwelveData'] as const;
export type PersistedQuoteProvenance = {
  quoteSource?: typeof persistedQuoteSources[number] | null;
  quoteObservedAtUtc?: string | null;
};

export type CompanyLogo = {
  symbol: string;
  pngUrl: string | null;
  svgUrl: string | null;
};
export type StockEarnings = { symbol: string; nextEarningsDate: string | null };
export type StockFundamentals = {
  symbol: string;
  name?: string | null;
  exchange?: string | null;
  currency?: string | null;
  fiftyTwoWeekLow?: number | null;
  fiftyTwoWeekHigh?: number | null;
  marketCap: number | null;
  peRatio: number | null;
  epsTtm: number | null;
  dividendYield: number | null;
  beta: number | null;
  analystTargetPrice: number | null;
  description?: string | null;
  sector?: string | null;
  industry?: string | null;
  revenueTtm?: number | null;
  grossProfitTtm?: number | null;
  ebitda?: number | null;
  profitMargin?: number | null;
  operatingMarginTtm?: number | null;
  returnOnEquityTtm?: number | null;
  revenuePerShareTtm?: number | null;
  quarterlyRevenueGrowthYoy?: number | null;
  quarterlyEarningsGrowthYoy?: number | null;
  bookValue?: number | null;
  pegRatio?: number | null;
  fiftyDayMovingAverage?: number | null;
  twoHundredDayMovingAverage?: number | null;
  analystRatings: {
    strongBuy: number | null;
    buy: number | null;
    hold: number | null;
    sell: number | null;
    strongSell: number | null;
  } | null;
};
export type MarketMovers = QuoteProvenance & {
  lastUpdated: string | null;
  gainers: MarketMover[];
  losers: MarketMover[];
  mostActive: MarketMover[];
};
export type StockNews = { symbol: string; articles: Array<{ title: string; url: string; source: string; publishedAtUtc: string }> };
export type MarketMover = {
  symbol: string;
  price: number;
  change: number;
  changePercent: number;
  volume: number;
};
export type StockQuote = QuoteProvenance & {
  symbol: string;
  price: number;
  priceDecimal: string;
  change: number | null;
  changePercent: number | null;
  volume: number | null;
  currency: string;
  asOfUtc: string;
  name: string | null;
  exchange: string | null;
  open: number | null;
  high: number | null;
  low: number | null;
  previousClose: number | null;
  averageVolume: number | null;
  isMarketOpen: boolean | null;
  fiftyTwoWeek: {
    low: number | null;
    high: number | null;
    range: string | null;
  } | null;
};
export type StockSearchResult = {
  symbol: string;
  companyName: string;
  exchange: string | null;
  currency: string | null;
  instrumentType?: string | null;
};
export type MarketAssetCategory = "stocks" | "etfs" | "indices" | "crypto";
export type HistoryInterval = "Minute" | "Hour" | "Day" | "Week" | "Month";
export type HistoryRange = "1D" | "5D" | "1M" | "3M" | "6M" | "YTD" | "1Y" | "5Y" | "MAX";
export type HistoryBar = {
  openTimeUtc: string | null;
  periodDate: string | null;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
};
export type StockHistory = QuoteProvenance & {
  symbol: string;
  currency: string;
  interval: HistoryInterval;
  bars: HistoryBar[];
};
export type HistoryQuery = {
  from: string;
  to: string;
  interval: HistoryInterval;
  latest?: boolean;
};
export class MarketDataError extends Error {
  readonly status: number;
  readonly providerRateLimited: boolean;
  readonly historyUnavailable: boolean;
  constructor(status: number, providerRateLimited = false, historyUnavailable = false) {
    super("Market data request failed");
    this.status = status;
    this.providerRateLimited = providerRateLimited;
    this.historyUnavailable = historyUnavailable;
  }
}
export function errorKey(error: unknown) {
  if (error instanceof MarketDataError && error.providerRateLimited) return "marketApi.providerRateLimited";
  if (error instanceof MarketDataError && error.historyUnavailable) return "marketApi.noHistory";
  const status = error instanceof MarketDataError ? error.status : 0;
  return `marketApi.${({ 400: "invalid", 404: "notFound", 429: "rateLimited", 502: "invalidResponse", 503: "unavailable", 504: "timeout", 500: "serverError" } as Record<number, string>)[status] ?? "offline"}`;
}
const record = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;
const number = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const nullableNumber = (v: unknown) => v === null || number(v);
const nullableString = (v: unknown) => v === null || typeof v === "string";
const volume = (v: unknown) =>
  v === null || (number(v) && Number.isSafeInteger(v) && v >= 0);
const timestamp = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?(?:Z|[+-]\d{2}:\d{2})$/i.test(v)
  && Number.isFinite(Date.parse(v));
const source = (v: unknown, allowed: readonly MarketDataSource[]) => v === undefined || v === null || allowed.includes(v as MarketDataSource);

export function hasValidPersistedQuoteProvenance(value: Record<string, unknown>): value is Record<string, unknown> & PersistedQuoteProvenance {
  return source(value.quoteSource, persistedQuoteSources)
    && (value.quoteObservedAtUtc == null || timestamp(value.quoteObservedAtUtc));
}

const received = <T,>(value: T): T => ({ ...value, receivedAtUtc: new Date(Date.now()).toISOString() });
function quote(v: unknown): v is StockQuote {
  return (
    record(v) &&
    typeof v.symbol === "string" &&
    number(v.price) &&
    v.price > 0 &&
    isPositiveOperand(v.priceDecimal) &&
    nullableNumber(v.change) &&
    nullableNumber(v.changePercent) &&
    volume(v.volume) &&
    typeof v.currency === "string" &&
    timestamp(v.asOfUtc) &&
    source(v.source, ['Mock', 'TwelveData']) &&
    nullableString(v.name) &&
    nullableString(v.exchange) &&
    [v.open, v.high, v.low, v.previousClose].every(nullableNumber) &&
    volume(v.averageVolume) &&
    (v.isMarketOpen === null || typeof v.isMarketOpen === "boolean") &&
    (v.fiftyTwoWeek === null ||
      (record(v.fiftyTwoWeek) &&
        nullableNumber(v.fiftyTwoWeek.low) &&
        nullableNumber(v.fiftyTwoWeek.high) &&
        nullableString(v.fiftyTwoWeek.range)))
  );
}
function search(v: unknown): v is StockSearchResult[] {
  return (
    Array.isArray(v) &&
    v.every(
      (s) =>
        record(s) &&
        typeof s.symbol === "string" &&
        typeof s.companyName === "string" &&
        nullableString(s.exchange) &&
        nullableString(s.currency) &&
        (s.instrumentType === undefined || nullableString(s.instrumentType)),
    )
  );
}
function pricingPath(symbol: string, operation: "quote" | "history", query = new URLSearchParams()) {
  const normalized = symbol.trim().toUpperCase();
  if (normalized.includes("/")) {
    query.set("symbol", normalized);
    return `/api/stocks/by-symbol/${operation}?${query}`;
  }
  return `/api/stocks/${encodeURIComponent(normalized)}/${operation}${query.size ? `?${query}` : ""}`;
}
function history(v: unknown): v is StockHistory {
  if (
    !record(v) ||
    typeof v.symbol !== "string" ||
    typeof v.currency !== "string" ||
    !source(v.source, ['Mock', 'TwelveData']) ||
    !["Minute", "Hour", "Day", "Week", "Month"].includes(String(v.interval)) ||
    !Array.isArray(v.bars)
  )
    return false;
  const intraday = v.interval === "Minute" || v.interval === "Hour";
  return v.bars.every(
    (b) =>
      record(b) &&
      [b.open, b.high, b.low, b.close].every((n) => number(n) && n > 0) &&
      number(b.high) &&
      number(b.low) &&
      number(b.open) &&
      number(b.close) &&
      b.high >= Math.max(b.open, b.close, b.low) &&
      b.low <= Math.min(b.open, b.close) &&
      volume(b.volume) &&
      (intraday
        ? b.periodDate === null &&
          typeof b.openTimeUtc === "string" &&
          /(?:Z|\+00:00)$/.test(b.openTimeUtc) &&
          Number.isFinite(Date.parse(b.openTimeUtc))
        : b.openTimeUtc === null &&
          typeof b.periodDate === "string" &&
          /^\d{4}-\d{2}-\d{2}$/.test(b.periodDate)),
  );
}
/** Memory only, bounded and expiring. Errors and aborted responses are never cached. */
export function createMarketDataApi(
  baseUrl: string,
  fetcher: typeof fetch = fetch,
) {
  const cache = new Map<string, { value: unknown; expires: number }>();
  const metadata = new Map<string, StockSearchResult>();
  const logoListeners = new Set<() => void>();
  async function get<T>(
    path: string,
    valid: (v: unknown) => v is T,
    signal: AbortSignal,
    ttl: number,
    cacheKey = path,
    refresh = false,
    decorate?: (value: T) => T,
  ): Promise<T> {
    signal.throwIfAborted();
    const cached = cache.get(cacheKey);
    if (!refresh && cached && cached.expires > Date.now()) return cached.value as T;
    let response: Response;
    try {
      response = await fetcher(`${baseUrl.replace(/\/$/, "")}${path}`, {
        signal,
        headers: { Accept: "application/json" },
      });
    } catch {
      signal.throwIfAborted();
      throw new MarketDataError(0);
    }
    if (!response.ok) {
      const problem: unknown = response.status === 503 || response.status === 404
        ? await response.json().catch(() => null) : null;
      signal.throwIfAborted();
      const code = record(problem) ? problem.error : undefined;
      throw new MarketDataError(response.status,
        response.status === 503 && code === "market_data_provider_rate_limited",
        response.status === 404 && code === "market_data_history_unavailable");
    }
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      signal.throwIfAborted();
      throw new MarketDataError(502);
    }
    signal.throwIfAborted();
    if (!valid(value)) throw new MarketDataError(502);
    const result = decorate ? decorate(value) : value;
    if (cache.size >= 40) cache.delete(cache.keys().next().value!);
    cache.set(cacheKey, { value: result, expires: Date.now() + ttl });
    if (path.endsWith("/logo")) logoListeners.forEach((listener) => listener());
    return result;
  }
  return {
    subscribeLogos(listener: () => void) {
      logoListeners.add(listener);
      return () => {
        logoListeners.delete(listener);
      };
    },
    cachedLogo(symbol: string): CompanyLogo | undefined {
      const entry = cache.get(
        `/api/stocks/${encodeURIComponent(symbol.trim().toUpperCase())}/logo`,
      );
      return entry && entry.expires > Date.now()
        ? (entry.value as CompanyLogo)
        : undefined;
    },
    fundamentals(symbol: string, signal: AbortSignal) {
      return get(
        `/api/stocks/${encodeURIComponent(symbol.trim().toUpperCase())}/fundamentals`,
        (v: unknown): v is StockFundamentals =>
          record(v) &&
          typeof v.symbol === "string" &&
          ["name", "exchange", "currency", "description", "sector", "industry"].every(key => v[key] === undefined || nullableString(v[key])) &&
          ["revenueTtm", "grossProfitTtm", "ebitda", "profitMargin", "operatingMarginTtm", "returnOnEquityTtm", "revenuePerShareTtm", "quarterlyRevenueGrowthYoy", "quarterlyEarningsGrowthYoy", "bookValue", "pegRatio", "fiftyDayMovingAverage", "twoHundredDayMovingAverage"].every(key => v[key] === undefined || nullableNumber(v[key])) &&
          ["fiftyTwoWeekLow", "fiftyTwoWeekHigh"].every(key => v[key] === undefined || nullableNumber(v[key])) &&
          [
            "marketCap",
            "peRatio",
            "epsTtm",
            "dividendYield",
            "beta",
            "analystTargetPrice",
          ].every((k) => nullableNumber(v[k])) &&
          (v.analystRatings === null ||
            (record(v.analystRatings) &&
              Object.values(v.analystRatings).every(
                (count) =>
                  count === null ||
                  (typeof count === "number" &&
                    Number.isSafeInteger(count) &&
                    count >= 0),
              ))),
        signal,
        86_400_000,
      );
    },
    earnings(symbol: string, signal: AbortSignal) {
      return get(
        `/api/stocks/${encodeURIComponent(symbol.trim().toUpperCase())}/earnings`,
        (v: unknown): v is StockEarnings =>
          record(v) &&
          typeof v.symbol === "string" &&
          nullableString(v.nextEarningsDate),
        signal,
        86_400_000,
      );
    },
    logo(symbol: string, signal: AbortSignal) {
      return get(
        `/api/stocks/${encodeURIComponent(symbol.trim().toUpperCase())}/logo`,
        (v: unknown): v is CompanyLogo =>
          record(v) &&
          typeof v.symbol === "string" &&
          [v.pngUrl, v.svgUrl].every(
            (u) =>
              u === null || (typeof u === "string" && /^https:\/\//.test(u)),
          ),
        signal,
        2_592_000_000,
      );
    },
    news(symbol: string, signal: AbortSignal) {
      return get(`/api/stocks/${encodeURIComponent(symbol.trim().toUpperCase())}/news`,
        (v: unknown): v is StockNews => record(v) && typeof v.symbol === "string" && Array.isArray(v.articles) &&
          v.articles.length <= 10 && v.articles.every(a => record(a) && typeof a.title === "string" &&
            typeof a.source === "string" && typeof a.url === "string" && /^https:\/\//.test(a.url) &&
            typeof a.publishedAtUtc === "string" && /(?:Z|\+00:00)$/.test(a.publishedAtUtc) && Number.isFinite(Date.parse(a.publishedAtUtc))),
        signal, 3_600_000);
    },
    movers(signal: AbortSignal) {
      return get(
        "/api/market/movers",
        (v: unknown): v is MarketMovers =>
          record(v) &&
          source(v.source, ['AlphaVantage']) &&
          nullableString(v.lastUpdated) &&
          [v.gainers, v.losers, v.mostActive].every(
            (rows) =>
              Array.isArray(rows) &&
              rows.every(
                (r) =>
                  record(r) &&
                  typeof r.symbol === "string" &&
                  number(r.price) && r.price > 0 &&
                  number(r.change) &&
                  number(r.changePercent) &&
                  number(r.volume) && Number.isSafeInteger(r.volume) && r.volume >= 0,
              ),
          ),
        signal,
        43_200_000,
        undefined,
        false,
        received,
      );
    },
    quote(symbol: string, signal: AbortSignal, options: { refresh?: boolean } = {}) {
      const path = pricingPath(symbol, "quote");
      return get(
        path,
        quote,
        signal,
        15_000,
        path,
        options.refresh,
        received,
      );
    },
    async search(query: string, signal: AbortSignal, commonStocksOnly = false) {
      signal.throwIfAborted();
      if (!query.trim()) return [];
      const params = new URLSearchParams({ query: query.trim() });
      if (commonStocksOnly) params.set("commonStocksOnly", "true");
      const results = await get(
        `/api/stocks/search?${params}`,
        search,
        signal,
        300_000,
      );
      for (const result of results) {
        if (metadata.size >= 100)
          metadata.delete(metadata.keys().next().value!);
        metadata.set(result.symbol.toUpperCase(), result);
      }
      return results;
    },
    browse(category: MarketAssetCategory, signal: AbortSignal, query = "") {
      const params = new URLSearchParams({ category });
      if (query.trim()) params.set("query", query.trim());
      return get(`/api/stocks/assets?${params}`, search, signal, 300_000);
    },
    metadata(symbol: string) {
      return metadata.get(symbol.trim().toUpperCase());
    },
    history(symbol: string, query: HistoryQuery, signal: AbortSignal, range?: HistoryRange) {
      const { latest, ...bounds } = query;
      const params = new URLSearchParams(bounds);
      if (latest) params.set("latest", "true");
      return get(
        pricingPath(symbol, "history", params),
        history,
        signal,
        300_000,
        range ? `history:${symbol.trim().toUpperCase()}:${range}:${latest ? "latest" : "bounded"}` : undefined,
        false,
        received,
      );
    },
  };
}
