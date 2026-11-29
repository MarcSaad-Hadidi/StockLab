import { isPositiveAmount } from '../api/decimalAmount'
import type { PersistedQuoteProvenance } from '../api/marketDataApi'

export type AlertStatus = 'active' | 'triggered' | 'disabled'
export type AlertCondition = 'above' | 'below'

export const monitoringStatuses = ['Monitoring', 'Deferred', 'Unavailable', 'Disabled', 'Pending'] as const
export const monitoringReasons = [
  'BudgetExhausted', 'CapacityWindow', 'QuoteUnavailable', 'QuoteIneligible', 'MarketClosed',
  'CurrencyMismatch', 'WorkerDisabled', 'RateLimited',
] as const

export type AlertMonitoring = {
  status: typeof monitoringStatuses[number]
  reason: typeof monitoringReasons[number] | null
  lastSuccessfulCheckAtUtc: string | null
  nextCheckAtUtc: string | null
}

export type AlertTerms = {
  condition: AlertCondition
  targetPrice: string
}

export type PriceAlert = AlertTerms & PersistedQuoteProvenance & {
  id: string
  symbol: string
  currency: string
  status: AlertStatus
  triggeredPrice: string | null
  triggeredAtUtc: string | null
  createdAtUtc: string
  monitoring?: AlertMonitoring | null
}

export function isAlertPrice(value: unknown): value is string {
  return isPositiveAmount(value) && /^\d{1,15}(?:\.\d{1,4})?$/.test(value)
}

export function parseAlertTarget(input: string): string | null {
  const price = input.trim().replace(',', '.').replace(/^0+(?=\d)/, '').replace(/^\./, '0.')
  return isAlertPrice(price) ? price : null
}
