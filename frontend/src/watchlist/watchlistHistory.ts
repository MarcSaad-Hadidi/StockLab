import { errorKey, type HistoryQuery } from '../api/marketDataApi'
import { marketDataApi } from '../api/marketDataClient'

const day = 86_400_000
const cacheLifetime = 5 * 60_000
const retryDelay = 60_000
const cacheLimit = 100
const maxConcurrentRequests = 2

export type WatchlistHistory =
  | { status: 'ready'; values: number[]; timestamps: number[]; start: number; end: number }
  | { status: 'empty' | 'insufficient' | 'simulated' | 'rateLimited' | 'unavailable'; detail?: string }

const cache = new Map<string, { result: WatchlistHistory; expires: number }>()
const pending = new Map<string, { promise: Promise<WatchlistHistory | undefined>; callers: Set<AbortSignal> }>()
const queue: Array<() => Promise<void>> = []
let activeRequests = 0
let rateLimitedUntil = 0

async function fetchHistory(symbol: string, query: HistoryQuery, start: number, end: number): Promise<WatchlistHistory> {
  // A request already sent can populate the public market cache after its row unmounts.
  const signal = AbortSignal.timeout(20_000)
  try {
    const history = await marketDataApi.history(symbol, query, signal)
    if (history.source === 'Mock') return { status: 'simulated' }
    if (history.interval !== 'Day') return { status: 'unavailable' }

    const observations = new Map<number, number>()
    for (const { periodDate, close } of history.bars) {
      if (!periodDate || periodDate < query.from || periodDate >= query.to) continue
      const time = Date.parse(periodDate)
      if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== periodDate) continue
      const previous = observations.get(time)
      if (previous !== undefined && previous !== close) return { status: 'unavailable' }
      observations.set(time, close)
    }
    if (observations.size === 0) return { status: 'empty' }
    if (observations.size === 1) return { status: 'insufficient' }
    const timestamps = [...observations.keys()].sort((a, b) => a - b)
    return { status: 'ready', timestamps, values: timestamps.map(time => observations.get(time)!), start, end }
  } catch (error) {
    const detail = signal.aborted ? 'marketApi.timeout' : errorKey(error)
    if (detail === 'marketApi.noHistory' || detail === 'marketApi.notFound') return { status: 'empty', detail }
    if (detail === 'marketApi.rateLimited' || detail === 'marketApi.providerRateLimited') {
      rateLimitedUntil = Date.now() + retryDelay
      return { status: 'rateLimited', detail }
    }
    return { status: 'unavailable', detail }
  }
}

function startNext() {
  while (activeRequests < maxConcurrentRequests && queue.length) {
    const request = queue.shift()!
    activeRequests++
    void request().finally(() => {
      activeRequests--
      startNext()
    })
  }
}

export function loadWatchlistHistory(symbol: string, signal: AbortSignal) {
  // Use seven UTC calendar dates including today; the API's upper bound is exclusive.
  const end = Math.floor(Date.now() / day) * day
  const start = end - 6 * day
  const from = new Date(start).toISOString().slice(0, 10)
  const to = new Date(end + day).toISOString().slice(0, 10)
  const key = `${symbol}:${from}`
  const cached = cache.get(key)
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.result)

  const existing = pending.get(key)
  if (existing) {
    existing.callers.add(signal)
    return existing.promise
  }

  const callers = new Set([signal])
  const promise = new Promise<WatchlistHistory | undefined>(resolve => {
    queue.push(async () => {
      try {
        // Leave the queue without consuming a provider credit when every row disappeared.
        if ([...callers].every(caller => caller.aborted)) { resolve(undefined); return }
        if (rateLimitedUntil > Date.now()) { resolve({ status: 'rateLimited' }); return }

        const result = await fetchHistory(symbol, { from, to, interval: 'Day' }, start, end)
        if (cache.size >= cacheLimit) cache.delete(cache.keys().next().value!)
        const temporary = result.status === 'unavailable' || result.status === 'rateLimited'
        cache.set(key, { result, expires: Date.now() + (temporary ? retryDelay : cacheLifetime) })
        resolve(result)
      } finally {
        pending.delete(key)
      }
    })
  })
  pending.set(key, { promise, callers })
  startNext()
  return promise
}
