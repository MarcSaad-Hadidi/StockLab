import { getAuthorizationHeader } from '../auth/authStorage'
import { handleUnauthorized } from '../auth/handleUnauthorized'
import { isNonNegativeAmount, isPositiveAmount } from './decimalAmount'
import { hasValidPersistedQuoteProvenance, type PersistedQuoteProvenance } from './marketDataApi'

export type PortfolioApiPosition = {
  symbol: string
  quantity: string
  averageCost: string
}

export type PortfolioExchangeRate = {
  baseCurrency: 'USD'
  currency: 'CAD'
  rate: string
  observedOn: string
  source: 'BankOfCanada'
}

export type PortfolioApiResponse = {
  cashBalance: string
  investedValue: string
  totalValue: string
  currency: string
  positions: PortfolioApiPosition[]
  initialCapital: string
}

export type PortfolioApiTransaction = PersistedQuoteProvenance & {
  id: string
  side: 'BUY' | 'SELL'
  symbol: string
  companyName?: string | null
  quantity: string
  executionPrice: string
  totalAmount: string
  executedAtUtc: string
}

export const performanceRanges = ['1D', '1W', '1M', '3M', '1Y', 'YTD', 'ALL'] as const
export type PortfolioPerformanceRange = typeof performanceRanges[number]
export type PortfolioPerformanceHistory = {
  range: PortfolioPerformanceRange
  currency: string
  fromUtc: string | null
  toUtc: string
  sampleCount: number
  resolution: 'observation' | 'hour' | 'day' | 'month' | 'year'
  firstRecordedAtUtc: string | null
  lastRecordedAtUtc: string | null
  points: Array<{ recordedAtUtc: string; totalValue: string; source: 'Cash' | 'Mock' | 'TwelveData'; quoteAsOfUtc: string | null }>
}

export type TransactionHistoryQuery = {
  page: number
  pageSize: number
  search?: string
  side?: 'BUY' | 'SELL'
  from?: string
  to?: string
}

export type TransactionHistoryResponse = {
  items: PortfolioApiTransaction[]
  page: number
  pageSize: number
  totalCount: number
  currency: string
  summary: { totalTrades: number; totalInvested: string; totalProceeds: string }
}

export type PortfolioApiErrorCode =
  | 'unauthorized'
  | 'portfolio_not_found'
  | 'offline'
  | 'invalid_response'
  | 'server_error'

export class PortfolioApiError extends Error {
  readonly status: number
  readonly code: PortfolioApiErrorCode

  constructor(status: number, code: PortfolioApiErrorCode, message: string) {
    super(message)
    this.name = 'PortfolioApiError'
    this.status = status
    this.code = code
  }
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const finiteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

function validPosition(value: unknown): value is PortfolioApiPosition {
  return record(value)
    && nonEmptyString(value.symbol)
    && isPositiveAmount(value.quantity)
    && isPositiveAmount(value.averageCost)
}

function validResponse(value: unknown): value is PortfolioApiResponse {
  if (!record(value)
    || !isNonNegativeAmount(value.cashBalance)
    || !isNonNegativeAmount(value.investedValue)
    || !isNonNegativeAmount(value.totalValue)
    || !nonEmptyString(value.currency) || !/^[A-Z]{3}$/.test(value.currency)
    || !Array.isArray(value.positions)
    || !value.positions.every(validPosition)) {
    return false
  }

  return isPositiveAmount(value.initialCapital)
}

function validTransaction(value: unknown): value is PortfolioApiTransaction {
  return record(value)
    && nonEmptyString(value.id)
    && (value.side === 'BUY' || value.side === 'SELL')
    && nonEmptyString(value.symbol)
    && (value.companyName === undefined || value.companyName === null || nonEmptyString(value.companyName))
    && isPositiveAmount(value.quantity)
    && isPositiveAmount(value.executionPrice)
    && isPositiveAmount(value.totalAmount)
    && typeof value.executedAtUtc === 'string'
    && Number.isFinite(Date.parse(value.executedAtUtc))
    && hasValidPersistedQuoteProvenance(value)
}

function validHistory(value: unknown): value is TransactionHistoryResponse {
  if (!record(value) || !Array.isArray(value.items) || !value.items.every(validTransaction)
    || !finiteNumber(value.page) || !Number.isInteger(value.page) || value.page < 1
    || !finiteNumber(value.pageSize) || !Number.isInteger(value.pageSize) || value.pageSize < 1 || value.pageSize > 50
    || !finiteNumber(value.totalCount) || !Number.isInteger(value.totalCount) || value.totalCount < 0
    || !nonEmptyString(value.currency) || !/^[A-Z]{3}$/.test(value.currency)
    || !record(value.summary)) return false
  const summary = value.summary
  return value.items.length <= value.pageSize
    && value.items.length <= value.totalCount
    && value.page <= Math.max(1, Math.ceil(value.totalCount / value.pageSize))
    && finiteNumber(summary.totalTrades) && Number.isInteger(summary.totalTrades) && summary.totalTrades >= value.totalCount
    && isNonNegativeAmount(summary.totalInvested)
    && isNonNegativeAmount(summary.totalProceeds)
}

const utcTime = (value: unknown): value is string => typeof value === 'string'
  && value.endsWith('Z') && Number.isFinite(Date.parse(value))

function validPerformanceHistory(value: unknown, range: PortfolioPerformanceRange): value is PortfolioPerformanceHistory {
  if (!record(value) || value.range !== range || typeof value.currency !== 'string' || !/^[A-Z]{3}$/.test(value.currency)
    || !utcTime(value.toUtc) || (range === 'ALL' ? value.fromUtc !== null : !utcTime(value.fromUtc))
    || !Number.isSafeInteger(value.sampleCount) || (value.sampleCount as number) < 0
    || !['observation', 'hour', 'day', 'month', 'year'].includes(String(value.resolution))
    || !Array.isArray(value.points) || value.points.length > 500 || value.points.length > (value.sampleCount as number)
    || (value.sampleCount === 0) !== (value.points.length === 0)
    || (value.resolution === 'observation' && value.sampleCount !== value.points.length)) return false
  const from = value.fromUtc === null ? -Infinity : Date.parse(value.fromUtc as string)
  const to = Date.parse(value.toUtc)
  if (from > to) return false
  if (value.sampleCount === 0) return value.firstRecordedAtUtc === null && value.lastRecordedAtUtc === null
  if (!utcTime(value.firstRecordedAtUtc) || !utcTime(value.lastRecordedAtUtc)) return false
  const first = Date.parse(value.firstRecordedAtUtc), last = Date.parse(value.lastRecordedAtUtc)
  if (first < from || last > to || first > last) return false
  let previous = -Infinity
  return value.points.every(point => {
    if (!record(point) || !utcTime(point.recordedAtUtc) || !isNonNegativeAmount(point.totalValue)
      || !['Cash', 'Mock', 'TwelveData'].includes(String(point.source))
      || (point.quoteAsOfUtc !== null && !utcTime(point.quoteAsOfUtc))) return false
    const time = Date.parse(point.recordedAtUtc)
    if (time < first || time > last || time < previous
      || (point.quoteAsOfUtc !== null && Date.parse(point.quoteAsOfUtc as string) > time)) return false
    previous = time
    return true
  })
}

function codeFor(status: number, value: unknown): PortfolioApiErrorCode {
  if (value === 'portfolio_not_found') return 'portfolio_not_found'
  if (status === 401) return 'unauthorized'
  if (status === 404) return 'portfolio_not_found'
  if (status >= 500) return 'server_error'
  return 'server_error'
}

function messageFor(code: PortfolioApiErrorCode): string {
  return ({
    unauthorized: 'Your session has expired. Please sign in again.',
    portfolio_not_found: 'Your paper portfolio could not be found.',
    offline: 'StockLab is unreachable. Check that the backend is running.',
    invalid_response: 'The portfolio service returned an invalid response.',
    server_error: 'The portfolio service is temporarily unavailable.',
  } satisfies Record<PortfolioApiErrorCode, string>)[code]
}

export function createPortfolioApi(
  baseUrl: string,
  fetcher: typeof fetch = fetch,
  authorization: () => { Authorization: string } | null = getAuthorizationHeader,
) {
  async function getJson(path: string, signal?: AbortSignal, expectedAuthorization?: string): Promise<unknown> {
    const authHeader = authorization()
    if (!authHeader)
      throw new PortfolioApiError(401, 'unauthorized', messageFor('unauthorized'))
    if (expectedAuthorization !== undefined && authHeader.Authorization !== expectedAuthorization)
      throw new PortfolioApiError(401, 'unauthorized', messageFor('unauthorized'))

    let response: Response
    try {
      response = await fetcher(`${baseUrl.replace(/\/$/, '')}${path}`, {
        headers: { Accept: 'application/json', ...authHeader },
        signal,
      })
    } catch {
      if (signal?.aborted) throw new DOMException('The request was aborted.', 'AbortError')
      throw new PortfolioApiError(0, 'offline', messageFor('offline'))
    }

    handleUnauthorized(response, authHeader.Authorization, signal)
    let body: unknown = null
    try {
      body = await response.json()
    } catch {
      if (response.ok)
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))
    }
    if (!response.ok) {
      const details = record(body) ? body : {}
      const code = codeFor(response.status, details.error)
      throw new PortfolioApiError(response.status, code, messageFor(code))
    }
    return body
  }

  return {
    async getExchangeRate(signal?: AbortSignal, expectedAuthorization?: string): Promise<PortfolioExchangeRate> {
      const body = await getJson('/api/portfolio/exchange-rate', signal, expectedAuthorization)
      if (!record(body) || body.baseCurrency !== 'USD' || body.currency !== 'CAD' || body.source !== 'BankOfCanada'
        || !isPositiveAmount(body.rate) || typeof body.observedOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.observedOn)
        || !Number.isFinite(Date.parse(body.observedOn))) {
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))
      }
      return { baseCurrency: 'USD', currency: 'CAD', source: 'BankOfCanada', rate: body.rate, observedOn: body.observedOn }
    },
    async getPerformanceHistory(range: PortfolioPerformanceRange, signal?: AbortSignal, expectedAuthorization?: string): Promise<PortfolioPerformanceHistory> {
      const body = await getJson(`/api/portfolio/performance/history?range=${encodeURIComponent(range)}`, signal, expectedAuthorization)
      if (!validPerformanceHistory(body, range))
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))
      return body
    },
    async getTransactionHistory(query: TransactionHistoryQuery, signal?: AbortSignal, expectedAuthorization?: string): Promise<TransactionHistoryResponse> {
      const params = new URLSearchParams({ page: String(query.page), pageSize: String(query.pageSize) })
      for (const key of ['search', 'side', 'from', 'to'] as const) {
        const value = query[key]?.trim()
        if (value) params.set(key, value)
      }
      const body = await getJson(`/api/portfolio/transactions/history?${params}`, signal, expectedAuthorization)
      if (!validHistory(body))
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))
      return body
    },
    async getPortfolio(signal?: AbortSignal, expectedAuthorization?: string): Promise<PortfolioApiResponse> {
      const body = await getJson('/api/portfolio', signal, expectedAuthorization)
      if (!validResponse(body))
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))

      return body
    },
    async getRecentTransactions(limit = 5, signal?: AbortSignal, expectedAuthorization?: string): Promise<PortfolioApiTransaction[]> {
      const body = await getJson(`/api/portfolio/transactions?limit=${encodeURIComponent(String(limit))}`, signal, expectedAuthorization)
      if (!Array.isArray(body) || !body.every(validTransaction))
        throw new PortfolioApiError(502, 'invalid_response', messageFor('invalid_response'))
      return body
    },
  }
}

const environment = (import.meta as ImportMeta & { env?: { VITE_STOCKLAB_API_BASE_URL?: string } }).env
export const portfolioApi = createPortfolioApi(environment?.VITE_STOCKLAB_API_BASE_URL ?? '')
