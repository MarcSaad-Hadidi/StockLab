import { normalizeOperand, amountSign, subtractAmounts } from '../api/decimalMath';
import { isPositiveAmount } from '../api/decimalAmount';
import { alertShortcutRoute } from '../alerts/alertShortcuts';
import { FinancialLineChart } from "../components/charts/FinancialLineChart";
import { memo, useCallback, useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  formatNumber,
  formatSignedPercent,
  localeForLanguage,
} from "../i18n/formatters";
import { marketDataApi } from "../api/marketDataClient";
import type { StockHistory } from "../api/marketDataApi";
import { TradingApiError, tradingApi, type TradingApiErrorCode } from "../api/tradingApi";
import { getAuthSession, type AuthSession } from "../auth/authStorage";
import { subscribeAuthSession, useAuthUser } from "../auth/useAuthUser";
import { useWatchlistData } from "../watchlist/useWatchlistData";
import { WatchlistFeedback } from "../watchlist/WatchlistFeedback";
import { MarketShell } from "./MarketShell";
import { MarketIcon } from "./marketIcons";
import { StockLogo } from "./StockLogo";
import { MarketRequestStatus } from "./MarketRequestStatus";
import { useOrderCash } from "./useOrderCash";
import { useOrderConfirmationFocus } from "./useOrderConfirmationFocus";
import type { PortfolioApiError } from "../api/portfolioApi";
import { StockDataPanel } from "./StockDataPanel";
import { MarketDataProvenance } from '../components/market-data/MarketDataProvenance';
import { PortfolioCurrencyNotice } from '../portfolio/PortfolioCurrencyNotice';
import { usePortfolioDisplay } from '../portfolio/usePortfolioDisplay';
import { useMarketRequest } from "./useMarketRequest";
import {
  calculateTradeTotal,
  chartRanges,
  formatQuotePrice,
  stockChartSeries,
  historyQuery,
  money,
  getTradeExecutionPrice,
  type ChartRange,
  type StockDetails,
  type TradeOrderType,
} from "./stockDetailsData";
type TradeSide = "BUY" | "SELL";
type ToastState = {
  key: string;
  values?: Record<string, string | number>;
  tabKey?: string;
  side?: TradeSide;
  orderType?: TradeOrderType;
};
type PendingTrade = {
  session: AuthSession;
  submitted?: boolean;
  outcomeUncertain?: boolean;
  orderId: string;
  side: TradeSide;
  orderType: TradeOrderType;
  quantity: string;
  limitPrice?: string;
  draft: { quantity: string; limitPrice: string };
  estimatedPrice: string;
  estimatedTotal: string;
};
type EditedRejection = { userId: string; reason: TradingApiErrorCode; inputId: "stock-quantity" | "stock-limit-price" };
const defaultTradeQuantity = "10";
const editableRejections = new Set<TradingApiErrorCode>([
  "insufficient_cash", "insufficient_holdings", "limit_not_reached", "validation_error", "invalid_order",
]);
function sameTradeSession(expected: AuthSession, current: AuthSession | null) {
  return current !== null && expected.user.id === current.user.id
    && expected.accessToken === current.accessToken;
}
const detailTabs = [
  "overview",
  "financials",
  "news",
  "keyMetrics",
  "forecast",
  "insights",
] as const;
function StatCard({
  label,
  value,
  metric = false,
}: {
  label: string;
  value: string;
  metric?: boolean;
}) {
  return (
    <article className={metric ? "stock-metric-item" : "stock-stat-card"}>
      <span>{label}</span>
      <strong>{value}</strong>
    </article>
  );
}
function TradeTicket({
  formRef,
  details,
  side,
  quantity,
  quantityError,
  orderType,
  limitPrice,
  limitPriceError,
  availableCash,
  cashCurrency,
  cashLoading,
  cashError,
  onRetryCash,
  isSubmitting,
  isAuthenticated,
  rejectionReason,
  onSideChange,
  onQuantityChange,
  onOrderTypeChange,
  onLimitPriceChange,
  onSubmit,
}: {
  formRef: RefObject<HTMLFormElement | null>;
  details: StockDetails;
  side: TradeSide;
  quantity: string;
  quantityError: string;
  orderType: TradeOrderType;
  limitPrice: string;
  limitPriceError: string;
  availableCash: string | null;
  cashCurrency: string | null;
  cashLoading: boolean;
  cashError: PortfolioApiError | null;
  onRetryCash: () => void;
  isSubmitting: boolean;
  isAuthenticated: boolean;
  rejectionReason: TradingApiErrorCode | null;
  onSideChange: (side: TradeSide) => void;
  onQuantityChange: (quantity: string) => void;
  onOrderTypeChange: (orderType: TradeOrderType) => void;
  onLimitPriceChange: (limitPrice: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const { t, i18n } = useTranslation();
  const cashDisplay = usePortfolioDisplay(cashCurrency ?? undefined);
  const tradeDisplay = usePortfolioDisplay(details.currency ?? undefined);
  const formatCurrency = (value: number | string) =>
    money(value, details.currency, localeForLanguage(i18n.language), typeof value === "string" ? 12 : 4);
  const estimatedPrice = getTradeExecutionPrice(
    orderType,
    details.price,
    limitPrice,
  );
  const estimatedTotal = calculateTradeTotal(estimatedPrice, quantity);
  const isBuy = side === "BUY";

  return (
    <form className="stock-trade-card" onSubmit={onSubmit} ref={formRef}>
      <div className="stock-card-heading">
        <div className="stock-card-title">
          <span className="stock-card-icon stock-card-icon-trade">
            <MarketIcon name="wallet" size={16} />
          </span>
          <h2>{t("stockDetails.paperTrading")}</h2>
        </div>
        <span className="stock-practice-pill">
          {t("stockDetails.practiceMode")}
        </span>
      </div>
      {rejectionReason && <p className="stock-form-error" role="alert">
        {t("stockDetails.previousOrderRejection", { reason: t(`stockDetails.tradeErrors.${rejectionReason}`) })}
      </p>}
      <div className="stock-trade-tabs">
        <button
          aria-pressed={isBuy}
          className={isBuy ? "stock-trade-tab-active stock-trade-tab-buy" : ""}
          onClick={() => onSideChange("BUY")}
          type="button"
        >
          {t("common.buy")}
        </button>
        <button
          aria-pressed={!isBuy}
          className={
            !isBuy ? "stock-trade-tab-active stock-trade-tab-sell" : ""
          }
          onClick={() => onSideChange("SELL")}
          type="button"
        >
          {t("common.sell")}
        </button>
      </div>
      <div className="stock-trade-field">
        <label htmlFor="stock-order-type">{t("stockDetails.orderType")}</label>
        <select
          id="stock-order-type"
          onChange={(event) =>
            onOrderTypeChange(event.target.value as TradeOrderType)
          }
          value={orderType}
        >
          <option value="market">{t("stockDetails.marketOrder")}</option>
          <option value="limit">{t("stockDetails.limitOrder")}</option>
        </select>
      </div>
      {orderType === "limit" && (
        <div className="stock-trade-field">
          <label htmlFor="stock-limit-price">
            {t("stockDetails.limitPrice")}
          </label>
          <div className="stock-trade-input">
            <input
              aria-describedby={
                limitPriceError ? "stock-limit-price-error" : undefined
              }
              id="stock-limit-price"
              inputMode="decimal"
              min="0.0001"
              onChange={(event) => onLimitPriceChange(event.target.value)}
              required
              step="0.0001"
              type="number"
              value={limitPrice}
            />
            <span>{details.currency ?? "—"}</span>
          </div>
        </div>
      )}
      <div className="stock-trade-field">
        <label htmlFor="stock-quantity">{t("common.quantity")}</label>
        <div className="stock-trade-input">
          <input
            id="stock-quantity"
            inputMode="decimal"
            min="0.00000001"
            onChange={(event) => onQuantityChange(event.target.value)}
            required
            step="0.00000001"
            type="number"
            value={quantity}
          />
          <span>{t("stockDetails.sharesLabel")}</span>
        </div>
      </div>
      {quantityError && (
        <p className="stock-form-error" role="alert">
          {t(quantityError)}
        </p>
      )}
      {limitPriceError && (
        <p
          className="stock-form-error"
          id="stock-limit-price-error"
          role="alert"
        >
          {t(limitPriceError)}
        </p>
      )}
      <div className="stock-trade-summary">
        <div>
          <span>{t("stockDetails.estimatedPriceShort")}</span>
          <strong>
            {isPositiveAmount(estimatedPrice) ? formatCurrency(estimatedPrice) : "—"}
          </strong>
        </div>
        <div>
          <span>{t("stockDetails.estimatedTotalShort")}</span>
          <strong>
            {isPositiveAmount(estimatedPrice) ? formatCurrency(estimatedTotal) : "—"}
          </strong>
        </div>
      </div>
      {details.currency === "USD" && tradeDisplay.currency === "CAD" && isPositiveAmount(estimatedPrice) &&
        <div className="stock-cash-row"><span>{t("portfolioCurrency.tradeEquivalent")}</span>
          <strong>{money(tradeDisplay.amount(estimatedTotal), tradeDisplay.currency, localeForLanguage(i18n.language), 12)}</strong></div>}
      <button
        className={`stock-trade-submit ${isBuy ? "stock-trade-submit-buy" : "stock-trade-submit-sell"}`}
        type="submit"
        disabled={isSubmitting || !isAuthenticated}
        title={!isAuthenticated ? t("stockDetails.signInToTrade") : undefined}
      >
        {t(
          isBuy ? "stockDetails.placeBuyOrder" : "stockDetails.placeSellOrder",
        )}
      </button>
      {isSubmitting && <p role="status">{t("stockDetails.submittingOrder")}</p>}
      <div className="stock-cash-row" aria-busy={cashLoading}>
        <span>{t("stockDetails.availableCashPaper")}</span>
        <strong role={cashLoading ? "status" : undefined}>{cashLoading ? t("marketApi.loading")
          : availableCash == null ? "—" : money(cashDisplay.amount(availableCash), cashDisplay.currency, localeForLanguage(i18n.language), 12)}</strong>
      </div>
      {isAuthenticated && <PortfolioCurrencyNotice />}
      {cashError && <div className="stock-cash-feedback">
        <p className="stock-form-error" role="alert">{t(cashError.code === "unauthorized"
          ? "stockDetails.tradeErrors.unauthorized" : `portfolio.errors.${cashError.code}`)}</p>
        {cashError.code === "unauthorized" ? <a href="/login">{t("login.signIn")}</a>
          : <button type="button" onClick={onRetryCash}>{t("watchlist.retry")}</button>}
      </div>}
    </form>
  );
}

const StockHistoryChart = memo(function StockHistoryChart({
  history, range, locale, currency, ariaLabel, keyboardInstructions,
}: {
  history: StockHistory;
  range: ChartRange;
  locale: string;
  currency: string | null;
  ariaLabel: string;
  keyboardInstructions: string;
}) {
  const chart = stockChartSeries(history, range, locale);
  return <FinancialLineChart
    values={chart.values} labels={chart.labels} min={chart.min} max={chart.max}
    formatAxisLabel={(index) => chart.ticks.get(index) ?? ""}
    stockCursor={{ tickIndexes: chart.tickIndexes, keyboardInstructions }}
    ariaLabel={ariaLabel} formatValue={(value) => money(value, currency, locale, 4)}
    showLatestValue
  />;
});

export function StockDetailsPage({
  requestedSymbol,
  instrumentType,
}: {
  requestedSymbol: string;
  instrumentType?: string | null;
  onBack: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = localeForLanguage(i18n.language);
  const symbol = requestedSymbol.trim().toUpperCase();
  const isPair = symbol.includes("/");
  const [anchor] = useState(() => new Date());
  const watchlist = useWatchlistData(false);
  const { reload: reloadWatchlist } = watchlist;
  const isWatchlisted = watchlist.favorites.has(symbol);
  const watchlistReady = !watchlist.loading && !watchlist.error;
  const watchlistPending = watchlist.pendingSymbols.size > 0;
  const watchable = !isPair && symbol.length <= 32;
  const watchlistDisabled = !watchable || !watchlistReady || watchlistPending;
  const watchlistLabel = !watchable ? t("marketApi.watchlistUnavailable") : watchlist.loading ? t("watchlist.loading")
    : watchlist.error ? t("common.navigation.watchlist")
    : t(isWatchlisted ? "stockDetails.removeFromWatchlist" : "stockDetails.addToWatchlist", { symbol });
  const [watchlistAction, setWatchlistAction] = useState<{ symbol: string; accessToken: string } | null>(null);
  const showWatchlistError = watchlistAction?.symbol === symbol
    && watchlistAction.accessToken === getAuthSession()?.accessToken;

  function toggleWatchlist() {
    if (watchlistDisabled) return;
    const accessToken = getAuthSession()?.accessToken;
    if (!accessToken) return;
    setWatchlistAction({ symbol, accessToken });
    void (isWatchlisted ? watchlist.remove(symbol) : watchlist.add(symbol));
  }

  const [tradeSide, setTradeSide] = useState<TradeSide>("BUY");
  const [orderType, setOrderType] = useState<TradeOrderType>("market");
  const [limitPrice, setLimitPrice] = useState("");
  const [quantity, setQuantity] = useState(defaultTradeQuantity);
  const [quantityError, setQuantityError] = useState("");
  const [limitPriceError, setLimitPriceError] = useState("");
  const [activeRange, setActiveRange] = useState<ChartRange>("3M");
  const [activeTab, setActiveTab] = useState<string>("overview");
  const [toast, setToast] = useState<ToastState | null>(null);
  const [pendingTrade, setPendingTrade] = useState<PendingTrade | null>(null);
  const [tradeError, setTradeError] = useState<TradingApiErrorCode | null>(null);
  const [editedRejection, setEditedRejection] = useState<EditedRejection | null>(null);
  const [hasUncertainOrder, setHasUncertainOrder] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [cashResult, setCashResult] = useState<{ session: AuthSession; balance: string } | null>(null);
  // A trade response is newer than the initial portfolio read, even if that read
  // finishes last. Never show a previous session's result while effects catch up.
  const currentCashResult = cashResult && sameTradeSession(cashResult.session, getAuthSession()) ? cashResult : null;
  const activeRequest = useRef<{ controller: AbortController; sent: boolean } | null>(null);
  const toastTimer = useRef<number | undefined>(undefined);
  const tradeFormRef = useRef<HTMLFormElement>(null);
  const authUser = useAuthUser();
  const isAuthenticated = authUser !== null;

  const cancelChangedSession = useCallback((trade: PendingTrade, current: AuthSession | null) => {
    const submitted = trade.submitted || activeRequest.current?.sent === true;
    // A submitted request may already be committed. Keep its original ID and terms
    // across same-account token rotations so any retry remains idempotent.
    if (submitted && current?.user.id === trade.session.user.id) {
      setPendingTrade({ ...trade, session: current, submitted: true });
      return;
    }
    const uncertain = submitted && (trade.outcomeUncertain || activeRequest.current?.sent === true);
    activeRequest.current?.controller.abort();
    activeRequest.current = null;
    window.clearTimeout(toastTimer.current);
    setPendingTrade(null);
    setIsSubmitting(false);
    setToast(null);
    if (uncertain) setHasUncertainOrder(true);
    setTradeError(uncertain ? null : "session_changed");
  }, [setPendingTrade, setIsSubmitting, setToast, setTradeError, setHasUncertainOrder]);

  useEffect(() => subscribeAuthSession(() => {
    const current = getAuthSession();
    if (pendingTrade && !sameTradeSession(pendingTrade.session, current)) cancelChangedSession(pendingTrade, current);
    if (editedRejection && current?.user.id !== editedRejection.userId) {
      setEditedRejection(null);
      setTradeSide("BUY");
      setOrderType("market");
      setQuantity(defaultTradeQuantity);
      setLimitPrice("");
      setQuantityError("");
      setLimitPriceError("");
    }
    if (cashResult && !sameTradeSession(cashResult.session, current)) {
      setCashResult(null);
      window.clearTimeout(toastTimer.current);
      setToast(null);
    }
  }), [pendingTrade, cashResult, editedRejection, cancelChangedSession]);

  useEffect(() => () => {
    activeRequest.current?.controller.abort();
    activeRequest.current = null;
    window.clearTimeout(toastTimer.current);
  }, []);

  const showToast = (message: ToastState) => {
    setToast(message);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 2500);
  };

  const loadQuote = useCallback(
    (signal: AbortSignal) => marketDataApi.quote(symbol, signal),
    [symbol],
  );
  const quote = useMarketRequest(`quote:${symbol}`, loadQuote);
  const [ticker, requestedExchange] = symbol.split(":", 2);
  const loadListings = useCallback(
    (signal: AbortSignal) => marketDataApi.search(ticker, signal),
    [ticker],
  );
  // Watchlist and direct links can omit the type. Resolve the same listing as
  // the quote rather than assuming stock or picking a partial/wrong-exchange match.
  const listings = useMarketRequest(`listing:${symbol}`, loadListings, !isPair && !instrumentType);
  const listingExchange = requestedExchange || quote.data?.exchange?.trim().toUpperCase();
  const listing = listingExchange
    ? listings.data?.find((asset) => asset.symbol.toUpperCase() === `${ticker}:${listingExchange}`)
      ?? listings.data?.find((asset) => asset.symbol.toUpperCase() === ticker
        && asset.exchange?.trim().toUpperCase() === listingExchange)
    : undefined;
  const assetType = instrumentType || listing?.instrumentType;
  const canTrade = !isPair && assetType === "Common Stock";
  const alertCurrency = quote.data?.currency ?? listing?.currency;
  const alertHref = isAuthenticated && canTrade && alertCurrency === "USD"
    ? alertShortcutRoute(symbol, quote.data?.exchange) : null;
  const resolvingAssetType = !isPair && !instrumentType &&
    (listings.loading || (!listings.error && !requestedExchange && quote.loading));
  const orderCash = useOrderCash(canTrade);
  const [showEnrichment, setShowEnrichment] = useState(false);
  const loadFundamentals = useCallback(
    (signal: AbortSignal) => marketDataApi.fundamentals(symbol, signal),
    [symbol],
  );
  const fundamentals = useMarketRequest(
    `fundamentals:${symbol}`,
    loadFundamentals,
    canTrade && (showEnrichment || ["financials", "keyMetrics", "forecast", "insights"].includes(activeTab)),
  );
  const loadEarnings = useCallback(
    (signal: AbortSignal) => marketDataApi.earnings(symbol, signal),
    [symbol],
  );
  const earnings = useMarketRequest(
    `earnings:${symbol}`,
    loadEarnings,
    canTrade && showEnrichment,
  );
  const loadNews = useCallback((signal: AbortSignal) => marketDataApi.news(symbol, signal), [symbol]);
  const news = useMarketRequest(`news:${symbol}`, loadNews, canTrade && activeTab === "news");

  const loadHistory = useCallback(
    (signal: AbortSignal) =>
      marketDataApi.history(
        symbol,
        historyQuery(activeRange, anchor)!,
        signal,
        activeRange,
      ),
    [symbol, activeRange, anchor],
  );
  const history = useMarketRequest(
    `history:${symbol}:${activeRange}`,
    loadHistory,
    true,
    300,
  );
  const historyEmpty = history.error === "marketApi.noHistory" || history.data?.bars.length === 0;
  const latestMinute = activeRange === "1D" ? history.data?.bars.at(-1)?.openTimeUtc : undefined;
  const metadata = marketDataApi.metadata(symbol);
  const companyName = quote.data?.name ?? metadata?.companyName ?? fundamentals.data?.name ?? symbol;
  const exchange = quote.data?.exchange ?? metadata?.exchange ?? fundamentals.data?.exchange;
  const currency = quote.data?.currency ?? metadata?.currency ?? history.data?.currency ?? fundamentals.data?.currency ?? null;
  const tradeDisplay = usePortfolioDisplay(currency ?? undefined);
  const formatPrice = (value: number | string | null | undefined) =>
    money(typeof value === "string" ? normalizeOperand(value, 4) : value, currency, locale, 4);
  const details: StockDetails | null = canTrade && quote.data
    ? {
        symbol,
        company: companyName,
        price: quote.data.priceDecimal,
        currency,
      }
    : null;
  const submitTrade = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!details || activeRequest.current || pendingTrade?.submitted) return;
    const session = getAuthSession();
    if (!session) {
      setTradeError("unauthorized");
      return;
    }

    const parsedQuantity = normalizeOperand(quantity, 8);
    if (!isPositiveAmount(parsedQuantity) || amountSign(subtractAmounts(parsedQuantity, "99999999999.99999999")) > 0) {
      setQuantityError("stockDetails.errors.quantity");
      return;
    }

    const parsedLimitPrice = normalizeOperand(limitPrice, 4);
    if (orderType === "limit" && (!isPositiveAmount(parsedLimitPrice) || amountSign(subtractAmounts(parsedLimitPrice, "999999999999999.9999")) > 0)) {
      setLimitPriceError("stockDetails.errors.limitPrice");
      return;
    }

    const estimatedPrice = getTradeExecutionPrice(
      orderType,
      details.price,
      parsedLimitPrice ?? undefined,
    );
    if (!isPositiveAmount(estimatedPrice)) {
      setLimitPriceError("stockDetails.errors.limitPrice");
      return;
    }

    setQuantityError("");
    setLimitPriceError("");
    setTradeError(null);
    setEditedRejection(null);
    setPendingTrade({
      session,
      orderId: crypto.randomUUID(),
      side: tradeSide,
      orderType,
      quantity: parsedQuantity,
      draft: { quantity, limitPrice },
      ...(orderType === "limit" && parsedLimitPrice !== null ? { limitPrice: parsedLimitPrice } : {}),
      estimatedPrice,
      estimatedTotal: calculateTradeTotal(estimatedPrice, parsedQuantity),
    });
  };

  const confirmTrade = async () => {
    if (!pendingTrade || activeRequest.current) return;
    const current = getAuthSession();
    if (!sameTradeSession(pendingTrade.session, current)) {
      cancelChangedSession(pendingTrade, current);
      return;
    }
    const controller = new AbortController();
    const attempt = { controller, sent: false };
    activeRequest.current = attempt;
    const submittedTrade = { ...pendingTrade, submitted: true };
    setIsSubmitting(true);
    setTradeError(null);
    try {
      const result = await tradingApi.executeTrade({
        orderId: pendingTrade.orderId,
        side: pendingTrade.side,
        symbol,
        quantity: pendingTrade.quantity,
        orderType: pendingTrade.orderType,
        ...(pendingTrade.orderType === "limit" ? { limitPrice: pendingTrade.limitPrice } : {}),
      }, controller.signal, `${pendingTrade.session.tokenType} ${pendingTrade.session.accessToken}`, () => {
        if (activeRequest.current === attempt) {
          attempt.sent = true;
          setPendingTrade(submittedTrade);
        }
      });
      if (controller.signal.aborted) return;
      const current = getAuthSession();
      // Only the original account can receive the result, even if its token rotated
      // after sending. The request was already authorized with the preparation token.
      if (current?.user.id !== pendingTrade.session.user.id) {
        cancelChangedSession(submittedTrade, current);
        return;
      }
      setCashResult({ session: current, balance: result.cashBalance });
      setPendingTrade(null);
      showToast({
        key: "stockDetails.tradeSuccess",
        values: { quantity: result.quantity, symbol: result.symbol },
        side: result.side,
        orderType: pendingTrade.orderType,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      const current = getAuthSession();
      if (error instanceof TradingApiError && error.code === "session_changed") {
        // The API rejected authorization before fetching; this attempt was never sent.
        controller.abort();
        activeRequest.current = null;
        setIsSubmitting(false);
        cancelChangedSession(pendingTrade, current);
        return;
      }
      if (current?.user.id !== pendingTrade.session.user.id) {
        cancelChangedSession(submittedTrade, current);
        return;
      }
      const code = error instanceof TradingApiError ? error.code : "server_error";
      // A current-account HTTP rejection remains definitive across token rotations.
      // A lost/invalid response or server failure cannot confirm whether a trade committed.
      setPendingTrade({ ...submittedTrade, session: current,
        outcomeUncertain: pendingTrade.outcomeUncertain || !(error instanceof TradingApiError)
          || error.status === 0 || error.status >= 500 });
      setTradeError(code);
    } finally {
      if (activeRequest.current === attempt) {
        activeRequest.current = null;
        setIsSubmitting(false);
      }
    }
  };
  const dismissTrade = () => {
    if (activeRequest.current) return;
    if (pendingTrade?.outcomeUncertain) setHasUncertainOrder(true);
    setPendingTrade(null);
    setTradeError(null);
  };
  const canEditRejectedOrder = details !== null && pendingTrade?.submitted && !pendingTrade.outcomeUncertain
    && tradeError !== null && editableRejections.has(tradeError);
  const editRejectedOrder = () => {
    if (!canEditRejectedOrder || !pendingTrade || !tradeError || activeRequest.current) return;
    const current = getAuthSession();
    if (current?.user.id !== pendingTrade.session.user.id) {
      cancelChangedSession(pendingTrade, current);
      return;
    }
    setTradeSide(pendingTrade.side);
    setOrderType(pendingTrade.orderType);
    setQuantity(pendingTrade.draft.quantity);
    setLimitPrice(pendingTrade.draft.limitPrice);
    setEditedRejection({
      userId: current.user.id,
      reason: tradeError,
      inputId: tradeError === "limit_not_reached" && pendingTrade.orderType === "limit"
        ? "stock-limit-price" : "stock-quantity",
    });
    dismissTrade();
  };
  const confirmationRef = useOrderConfirmationFocus(pendingTrade !== null, isSubmitting, dismissTrade);
  useEffect(() => {
    // The confirmation has released the background and restored the opener by this point.
    if (editedRejection && getAuthSession()?.user.id === editedRejection.userId) {
      tradeFormRef.current?.querySelector<HTMLInputElement>(`#${editedRejection.inputId}`)?.focus();
    }
  }, [editedRejection]);
  const change = quote.data?.changePercent;
  const tone =
    change == null || change === 0
      ? ""
      : change > 0
        ? "stock-positive"
        : "stock-negative";

  return (
    <MarketShell breadcrumb={<strong>{t(canTrade ? 'stockDetails.title' : 'market.assetDetails')}</strong>}>
      <section aria-labelledby="stock-details-title" className="stock-details-page">
        <header className="stock-details-hero">
          <div className="stock-details-identity">
            <StockLogo size="large" symbol={symbol} instrumentType={assetType} />
            <div>
              <div className="stock-title-row">
                <h1 id="stock-details-title">{companyName}</h1>
                <button
                  className={`stock-title-star${watchlistReady && isWatchlisted ? " stock-title-star-active" : ""}`}
                  type="button"
                  aria-label={watchlistLabel}
                  aria-pressed={watchlistReady ? isWatchlisted : undefined}
                  aria-busy={watchlistPending}
                  disabled={watchlistDisabled}
                  title={watchlistLabel}
                  onClick={toggleWatchlist}
                >
                  <MarketIcon name="star" filled={isWatchlisted} size={17} />
                </button>
              </div>
              <p className="stock-details-subtitle">
                {[symbol, assetType, exchange].filter(Boolean).join(" · ")}
              </p>
              <MarketRequestStatus {...quote} />
              {quote.data && (
                <>
                  <div className="stock-price-row">
                    <strong>{formatQuotePrice(quote.data, locale)}</strong>
                    <span className={tone}>
                      {quote.data.change == null
                        ? "—"
                        : `${quote.data.change > 0 ? "+" : ""}${formatPrice(quote.data.change)}`}{" "}
                      ({change == null ? "—" : formatSignedPercent(change)})
                    </span>
                  </div>
                  <p className="stock-details-status">
                    {quote.data.isMarketOpen == null
                      ? t("marketApi.latestQuote")
                      : t(
                          quote.data.isMarketOpen
                            ? "marketApi.marketOpen"
                            : "marketApi.marketClosed",
                        )}{" "}
                  </p>
                  <MarketDataProvenance {...quote.data} />
                </>
              )}
            </div>
          </div>
          <div className="stock-details-actions">
            <button
              aria-label={watchlistLabel}
              aria-pressed={watchlistReady ? isWatchlisted : undefined}
              aria-busy={watchlistPending}
              className={`stock-outline-button${watchlistReady && isWatchlisted ? " stock-outline-button-active" : ""}`}
              disabled={watchlistDisabled}
              title={watchlistLabel}
              onClick={toggleWatchlist}
              type="button"
            >
              <MarketIcon filled={isWatchlisted} name="star" size={15} />{" "}
              {!watchable || !watchlistReady ? watchlistLabel : isWatchlisted
                ? t("stockDetails.inWatchlist")
                : t("stockDetails.addToWatchlist", { symbol })}
            </button>
            {alertHref ? <a className="stock-outline-button" href={alertHref}>{t("alerts.createAlert")}</a>
              : <button className="stock-outline-button" disabled type="button"
                title={t(isAuthenticated ? "alerts.shortcutUnsupported" : "alerts.shortcutSignIn")}>{t("alerts.createAlert")}</button>}
          </div>
        </header>
        <div className="stock-watchlist-feedback">
          <WatchlistFeedback loading={watchlist.loading} error={watchlist.error} retry={reloadWatchlist} />
          <WatchlistFeedback error={showWatchlistError ? watchlist.mutationError : null} />
        </div>
        {canTrade && <nav
          aria-label={t("stockDetails.sectionsLabel")}
          className="stock-detail-tabs"
        >
          {detailTabs.map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={tab === activeTab}
              className={tab === activeTab ? "stock-detail-tab-active" : ""}
              onClick={() => setActiveTab(tab)}
            >
              {t(`stockDetails.tabs.${tab}`)}
            </button>
          ))}
        </nav>}
        {activeTab !== "overview" ? (
          <>
            {activeTab === "news" ? <MarketRequestStatus {...news} label="stockDetails.tabs.news" /> : <MarketRequestStatus {...fundamentals} label="marketApi.fundamentalsLabel" />}
            <StockDataPanel tab={activeTab} quote={quote.data} fundamentals={fundamentals.data} news={news.data} />
          </>
        ) : (
          <div className="stock-details-layout">
            <div className="stock-details-main-column">
              <article className="stock-chart-card">
                <div className="stock-card-heading stock-chart-heading">
                  <div className="stock-card-title">
                    <MarketIcon name="chart" size={16} />
                    <h2>{t("stockDetails.priceChart")}</h2>
                  </div>
                  <div
                    aria-label={t("stockDetails.chartTimeRange")}
                    className="stock-range-tabs"
                  >
                    {chartRanges.map((range) => (
                      <button
                        key={range}
                        type="button"
                        title={
                          range === "MAX" ? t("marketApi.maxWindow") : undefined
                        }
                        aria-pressed={activeRange === range}
                        className={
                          activeRange === range ? "stock-range-active" : ""
                        }
                        onClick={() => setActiveRange(range)}
                      >
                        {t(`common.timeRanges.${range}`)}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="stock-price-chart">
                  <MarketRequestStatus {...history} error={historyEmpty ? undefined : history.error} loadingMessage="marketApi.loadingHistory" />
                  {history.data && history.data.bars.length > 0 && (
                    <StockHistoryChart
                      key={`${symbol}:${activeRange}`}
                      history={history.data}
                      range={activeRange}
                      locale={locale}
                      currency={history.data.currency}
                      ariaLabel={t("stockDetails.historicalPriceChart", {
                        symbol,
                        range: activeRange,
                      })}
                      keyboardInstructions={t("stockDetails.chartKeyboardInstructions")}
                    />
                  )}
                  {historyEmpty && <p role="status">{t("marketApi.noHistory")}</p>}
                </div>
                {history.data && <MarketDataProvenance source={history.data.source} asOfUtc={latestMinute} sourceOnly={!latestMinute} />}
              </article>
              {canTrade && !showEnrichment && (
                <button
                  className="stock-outline-button"
                  onClick={() => setShowEnrichment(true)}
                  type="button"
                >
                  {t("marketApi.loadInsights")}
                </button>
              )}
              <section
                aria-label={t("stockDetails.keyStatistics")}
                className="stock-stats-grid"
              >
                {canTrade && [
                  "marketCap",
                  "peRatio",
                  "eps",
                  "dividendYield",
                  "nextEarnings",
                ].map((key) => (
                  <StatCard
                    key={key}
                    label={t(`stockDetails.stats.${key}`)}
                    value={
                      key === "nextEarnings"
                        ? (earnings.data?.nextEarningsDate ?? "—")
                        : key === "marketCap"
                          ? fundamentals.data?.marketCap == null
                            ? "—"
                            : new Intl.NumberFormat(locale, {
                                notation: "compact",
                                maximumFractionDigits: 2,
                              }).format(fundamentals.data.marketCap)
                          : key === "peRatio"
                            ? (fundamentals.data?.peRatio?.toLocaleString(
                                locale,
                              ) ?? "—")
                            : key === "eps"
                              ? formatPrice(fundamentals.data?.epsTtm)
                              : key === "dividendYield" &&
                                  fundamentals.data?.dividendYield != null
                                ? new Intl.NumberFormat(locale, {
                                    style: "percent",
                                    maximumFractionDigits: 2,
                                  }).format(fundamentals.data.dividendYield)
                                : "—"
                    }
                  />
                ))}
                <StatCard
                  label={t("stockDetails.stats.weekRange")}
                  value={`${formatPrice(quote.data?.fiftyTwoWeek?.low ?? fundamentals.data?.fiftyTwoWeekLow)} – ${formatPrice(quote.data?.fiftyTwoWeek?.high ?? fundamentals.data?.fiftyTwoWeekHigh)}`}
                />
                <StatCard
                  label={t("stockDetails.stats.volume")}
                  value={
                    quote.data?.volume == null
                      ? "—"
                      : formatNumber(quote.data.volume, i18n.language, 0)
                  }
                />
                <StatCard
                  label={t("marketApi.averageVolume")}
                  value={
                    quote.data?.averageVolume == null
                      ? "—"
                      : formatNumber(quote.data.averageVolume, i18n.language, 0)
                  }
                />
              </section>
              <MarketRequestStatus {...fundamentals} label="marketApi.fundamentalsLabel" />
              <MarketRequestStatus {...earnings} label="stockDetails.stats.nextEarnings" />
              <section className="stock-metrics-card">
                {(["open", "high", "low"] as const).map((key) => (
                  <StatCard
                    metric
                    key={key}
                    label={t(`stockDetails.metrics.${key}`)}
                    value={formatPrice(quote.data?.[key])}
                  />
                ))}
                <StatCard
                  metric
                  label={t("stockDetails.metrics.previousClose")}
                  value={formatPrice(quote.data?.previousClose)}
                />
                {canTrade && ["beta", "analystRating", "analystTarget"].map((key) => (
                  <StatCard
                    metric
                    key={key}
                    label={t(`stockDetails.metrics.${key}`)}
                    value={
                      key === "beta"
                        ? (fundamentals.data?.beta?.toLocaleString(locale) ??
                          "—")
                        : key === "analystTarget"
                          ? formatPrice(fundamentals.data?.analystTargetPrice)
                          : fundamentals.data?.analystRatings
                            ? Object.entries(fundamentals.data.analystRatings)
                                .filter(([, count]) => count != null)
                                .map(
                                  ([name, count]) =>
                                    `${t(`marketApi.ratings.${name}`)} ${count}`,
                                )
                                .join(" · ") || "—"
                            : "—"
                    }
                  />
                ))}
              </section>
            </div>
            <aside className="stock-details-side-column">
              {canTrade && <article className="stock-ai-card">
                <div className="stock-card-heading">
                  <div className="stock-card-title">
                    <MarketIcon name="robot" size={16} />
                    <h2>{t("stockDetails.tabs.insights")}</h2>
                  </div>
                </div>
                <p className="stock-ai-copy">{t("stockPanels.priceFact", { price: formatQuotePrice(quote.data, locale), change: quote.data?.changePercent == null ? "—" : formatSignedPercent(quote.data.changePercent) })}</p>
                {quote.data && <MarketDataProvenance {...quote.data} compact />}
                <button className="stock-outline-button" type="button" onClick={() => setActiveTab("insights")}>{t("stockPanels.openInsights")}</button>
              </article>}
              {hasUncertainOrder && <p className="stock-form-error" role="alert">{t("stockDetails.submittedOrderUncertain")}</p>}
              {!pendingTrade && tradeError && <p className="stock-form-error" role="alert">{t(`stockDetails.tradeErrors.${tradeError}`)}</p>}
              {!canTrade && (
                <article className="stock-trade-card">
                  <h2>{t("stockDetails.paperTrading")}</h2>
                  {resolvingAssetType || listings.error ? (
                    <MarketRequestStatus loading={resolvingAssetType} error={listings.error} retry={listings.retry} />
                  ) : (
                    <p>{t(isPair || assetType ? "stockDetails.tradeErrors.unsupported_asset" : "marketApi.notAvailable")}</p>
                  )}
                </article>
              )}
              {canTrade && !details && (
                <article className="stock-trade-card">
                  <h2>{t("stockDetails.paperTrading")}</h2>
                  <p>{t("marketApi.notAvailable")}</p>
                  <button
                    className="stock-primary-button"
                    type="button"
                    disabled
                  >
                    {t("common.buy")}
                  </button>
                </article>
              )}
              {details && (
                <TradeTicket
                  formRef={tradeFormRef}
                  details={details}
                  limitPrice={limitPrice}
                  limitPriceError={limitPriceError}
                  onLimitPriceChange={(value) => {
                    setLimitPrice(value);
                    setLimitPriceError("");
                  }}
                  onOrderTypeChange={setOrderType}
                  onQuantityChange={(value) => {
                    setQuantity(value);
                    setQuantityError("");
                  }}
                  onSideChange={setTradeSide}
                  onSubmit={submitTrade}
                  orderType={orderType}
                  quantity={quantity}
                  quantityError={quantityError}
                  side={tradeSide}
                  availableCash={currentCashResult?.balance ?? orderCash.data?.balance ?? null}
                  cashCurrency={orderCash.data?.currency ?? (currentCashResult ? details.currency : null)}
                  cashLoading={!currentCashResult && orderCash.isLoading}
                  cashError={currentCashResult ? null : orderCash.error}
                  onRetryCash={orderCash.retry}
                  isSubmitting={isSubmitting}
                  isAuthenticated={isAuthenticated}
                  rejectionReason={editedRejection && authUser?.id === editedRejection.userId ? editedRejection.reason : null}
                />
              )}
            </aside>
          </div>
        )}
      </section>
      {toast && (
        <div aria-live="polite" className="stock-toast">
          {t(toast.key, {
            ...toast.values,
            ...(toast.tabKey ? { tab: t(toast.tabKey) } : {}),
            ...(toast.side
              ? { side: t(toast.side === "BUY" ? "common.buy" : "common.sell") }
              : {}),
            ...(toast.orderType
              ? {
                  orderType: t(
                    toast.orderType === "limit"
                      ? "stockDetails.limitOrder"
                      : "stockDetails.marketOrder",
                  ),
                }
              : {}),
          })}
        </div>
      )}
      {pendingTrade && (
        <div
          ref={confirmationRef}
          aria-labelledby="trade-confirmation-title"
          aria-busy={isSubmitting || undefined}
          aria-modal="true"
          className="stock-modal-backdrop"
          role="dialog"
          tabIndex={-1}
        >
          <section className="stock-modal">
            <button
              aria-label={t("stockDetails.closeTradeConfirmation")}
              className="stock-modal-close"
              disabled={isSubmitting}
              onClick={dismissTrade}
              type="button"
            >
              <MarketIcon name="close" size={14} />
            </button>
            <span className={`stock-modal-icon stock-modal-icon-${pendingTrade.side === "BUY" ? "buy" : "sell"}`}>
              <MarketIcon name="wallet" size={17} />
            </span>
            <h2 id="trade-confirmation-title">
              {t("stockDetails.confirmOrder", {
                side: t(pendingTrade.side === "BUY" ? "common.buy" : "common.sell"),
              })}
            </h2>
            <p>{t("stockDetails.reviewOrder")}</p>
            <div className="stock-trade-confirmation-grid">
              <div><span>{t("common.asset")}</span><strong>{symbol}</strong></div>
              <div><span>{t("common.quantity")}</span><strong>{pendingTrade.quantity}</strong></div>
              <div><span>{t("stockDetails.estimatedPrice")}</span><strong>{money(pendingTrade.estimatedPrice, currency, locale, 4)}</strong></div>
              <div><span>{t("stockDetails.estimatedTotal")}</span><strong>{money(pendingTrade.estimatedTotal, currency, locale, 12)}</strong></div>
              {currency === "USD" && tradeDisplay.currency === "CAD" && <div>
                <span>{t("portfolioCurrency.tradeEquivalent")}</span>
                <strong>{money(tradeDisplay.amount(pendingTrade.estimatedTotal), tradeDisplay.currency, locale, 12)}</strong>
              </div>}
            </div>
            <PortfolioCurrencyNotice />
            {pendingTrade.outcomeUncertain && <p className="stock-form-error" role="alert">{t("stockDetails.submittedOutcomeUncertain")}</p>}
            {hasUncertainOrder && <p className="stock-form-error" role="alert">{t("stockDetails.submittedOrderUncertain")}</p>}
            {tradeError && <p className="stock-form-error" role="alert">{t(`stockDetails.tradeErrors.${tradeError}`)}</p>}
            <div className="stock-modal-actions">
              <button
                className="stock-secondary-button"
                disabled={isSubmitting}
                onClick={dismissTrade}
                type="button"
              >
                {t("common.cancel")}
              </button>
              <button
                className={`stock-primary-button ${pendingTrade.side === "SELL" ? "stock-primary-button-sell" : ""}`}
                disabled={isSubmitting}
                onClick={canEditRejectedOrder ? editRejectedOrder : confirmTrade}
                type="button"
              >
                {t(isSubmitting ? "stockDetails.submittingOrder" : canEditRejectedOrder ? "stockDetails.editOrderButton"
                  : pendingTrade.submitted ? "stockDetails.retryOrderButton" : "stockDetails.confirmOrderButton")}
              </button>
            </div>
          </section>
        </div>
      )}
    </MarketShell>
  );
}
