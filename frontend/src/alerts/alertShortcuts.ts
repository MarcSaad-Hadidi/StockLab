import type { StockSearchResult } from '../api/marketDataApi'
import { parseMarketSearch } from '../market/marketData'
import { routeFor } from '../navigation/routes'

export function normalizeAlertShortcutSymbol(value: string) {
  const { term } = parseMarketSearch(value)
  return term.length <= 32 && /^[A-Z0-9][A-Z0-9._-]*(?::[A-Z0-9][A-Z0-9 ._-]*)?$/u.test(term) ? term : ''
}

export function alertShortcutRoute(symbol: string, exchange?: string | null) {
  const normalized = normalizeAlertShortcutSymbol(symbol)
  if (!normalized) return null
  const qualified = exchange && !normalized.includes(':') ? normalizeAlertShortcutSymbol(`${normalized}:${exchange}`) : ''
  return `${routeFor('alerts')}?${new URLSearchParams({ symbol: qualified || normalized })}`
}

export function matchAlertShortcut(symbol: string, assets: StockSearchResult[]) {
  const exact = assets.find(asset => asset.symbol.toUpperCase() === symbol)
  if (exact) return exact.symbol

  const [ticker, exchange] = symbol.split(':', 2)
  if (exchange) return assets.find(asset => asset.symbol.toUpperCase() === ticker
    && asset.exchange?.trim().toUpperCase() === exchange)?.symbol

  const listings = assets.filter(asset => asset.symbol.split(':', 1)[0].toUpperCase() === ticker)
  return listings.length === 1 ? listings[0].symbol : undefined
}
