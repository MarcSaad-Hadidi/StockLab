import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createMarketDataApi } from '../src/api/marketDataApi.ts'
import { marketDataApi } from '../src/api/marketDataClient.ts'
import { watchlistApi } from '../src/api/watchlistApi.ts'
import { saveAuthSession } from '../src/auth/authStorage.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/node_modules/') && (url.endsWith('.js') || url.endsWith('.cjs')) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })
const dom = new JSDOM('', { url: 'http://localhost/watchlist', pretendToBeVisual: true })
Object.assign(globalThis, {
  React, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
})
const { createRoot } = await import('react-dom/client')
const { i18n } = await import('../src/i18n/i18n.ts')
const { default: WatchlistPage } = await import('../src/watchlist/WatchlistPage.tsx')
const now = Date.parse('2026-12-14T15:00:00Z')
const history = (symbol: string, values: [string, number][], source: 'TwelveData' | 'Mock' = 'TwelveData') => ({
  symbol, interval: 'Day', currency: 'USD', source, bars: values.map(([periodDate, close]) => ({
    openTimeUtc: null, periodDate, open: close, high: close + 1, low: close - 1, close, volume: null,
  })),
})

async function setup(t: TestContext, symbols: string[], fetchHistory: (symbol: string, url: URL) => Response | Promise<Response>, clock = () => now) {
  window.localStorage.clear()
  saveAuthSession({
    accessToken: 'test-token', tokenType: 'Bearer', expiresAtUtc: '2099-01-01T00:00:00Z',
    user: { id: 'user-a', displayName: 'User A', email: 'a@example.test' },
  })
  await i18n.changeLanguage('en')
  t.mock.method(Date, 'now', clock)
  t.mock.method(watchlistApi, 'getWatchlist', async () => symbols.map(symbol => ({ symbol, createdAtUtc: '2026-12-08T20:00:00Z' })))
  t.mock.method(marketDataApi, 'quote', async (symbol: string) => ({
    symbol, name: symbol, price: 101, priceDecimal: '101', change: 1, changePercent: 1, volume: null, currency: 'USD',
    asOfUtc: '2026-12-14T13:00:00Z', exchange: 'NASDAQ', open: null, high: null, low: null, previousClose: null,
    averageVolume: null, isMarketOpen: null, fiftyTwoWeek: null,
  }))
  const client = createMarketDataApi('http://localhost', async input => {
    const url = new URL(String(input))
    const symbol = decodeURIComponent(url.pathname.split('/')[3])
    return fetchHistory(symbol, url)
  })
  t.mock.method(marketDataApi, 'history', client.history)
}

async function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(React.createElement(WatchlistPage)))
  return {
    container,
    row: (symbol: string) => [...container.querySelectorAll('.watchlist-row')].find(
      row => row.querySelector('.watchlist-symbol strong')?.textContent === symbol,
    )!,
    async close() { await act(async () => root.unmount()); container.remove() },
  }
}

test('Watchlist plots observed closes in chronological order and colors the seven-day move independently of the quote', async t => {
  const originalTimezone = process.env.TZ
  t.after(() => {
    if (originalTimezone === undefined) delete process.env.TZ
    else process.env.TZ = originalTimezone
  })
  process.env.TZ = 'America/Toronto'
  const requests: URL[] = []
  await setup(t, ['GAIN', 'LOSS', 'FLAT'], (symbol, url) => {
    requests.push(url)
    const first = symbol === 'GAIN' ? 100 : symbol === 'LOSS' ? 125 : 120
    return Response.json(history(symbol, [
      ['2026-12-14', 120], ['2026-12-07', 300], ['2026-12-08', first],
      ['2026-12-11', 130], ['2026-12-11', 130], ['2026-12-15', 400],
    ]))
  })
  const view = await mount()
  try {
    assert.equal(requests.length, 3)
    for (const url of requests) assert.deepEqual(Object.fromEntries(url.searchParams), {
      from: '2026-12-08', to: '2026-12-15', interval: 'Day',
    })
    for (const [symbol, tone, change] of [['GAIN', 'positive', '+20.00%'], ['LOSS', 'negative', '-4.00%'], ['FLAT', 'neutral', '0.00%']]) {
      const row = view.row(symbol)
      const chart = row.querySelector('.watchlist-trend [role="img"]')
      assert.ok(chart?.classList.contains(tone))
      assert.ok(chart?.getAttribute('aria-label')?.includes(change))
      assert.match(chart?.getAttribute('aria-label') ?? '', /3 closes from Dec 8, 2026 to Dec 14, 2026/)
      assert.ok(chart?.querySelector('svg path[data-series][d]'))
      assert.match(row.querySelector('.watchlist-change')?.textContent ?? '', /\+1\.00%/)
    }
    await act(async () => i18n.changeLanguage('fr'))
    assert.match(view.row('LOSS').querySelector('.watchlist-trend [role="img"]')?.getAttribute('aria-label') ?? '',
      /3 clôtures du 8 déc\. 2026 au 14 déc\. 2026.*-4,00\s*%/)
    assert.equal(requests.length, 3)
  } finally { await view.close() }
})

test('Watchlist explains missing, insufficient, simulated, and temporarily unavailable history without plotting data', async t => {
  await setup(t, ['EMPTY', 'ONE', 'MOCKDATA', 'UNAVAILABLE', 'OFFLINE'], symbol => {
    if (symbol === 'UNAVAILABLE') return Response.json({ error: 'market_data_history_unavailable' }, { status: 404 })
    if (symbol === 'OFFLINE') return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
    if (symbol === 'MOCKDATA') return Response.json(history(symbol, [['2026-12-09', 100], ['2026-12-10', 101]], 'Mock'))
    return Response.json(history(symbol, symbol === 'ONE' ? [['2026-12-11', 104]] : []))
  })
  const view = await mount()
  try {
    for (const [symbol, expected] of [
      ['EMPTY', 'No history'], ['ONE', 'Insufficient data'], ['MOCKDATA', 'Simulated data'],
      ['UNAVAILABLE', 'No history'], ['OFFLINE', 'Temporarily unavailable'],
    ]) {
      const cell = view.row(symbol).querySelector('.watchlist-trend')!
      assert.equal(cell.querySelector('.watchlist-trend-status')?.textContent, expected)
      assert.equal(cell.querySelector('svg'), null)
    }
    await act(async () => i18n.changeLanguage('fr'))
    assert.equal(view.row('ONE').querySelector('.watchlist-trend-status')?.textContent, 'Données insuffisantes')
    assert.equal(view.row('OFFLINE').querySelector('.watchlist-trend-status')?.textContent, 'Indisponible temporairement')
  } finally { await view.close() }
})

test('Watchlist bounds concurrent history requests and reuses pending and recent history on price refresh', async t => {
  const symbols = ['QUEUEA', 'QUEUEB', 'QUEUEC', 'QUEUED', 'QUEUEE']
  const calls: string[] = []
  const pending = new Map<string, (response: Response) => void>()
  await setup(t, symbols, symbol => {
    calls.push(symbol)
    return new Promise(resolve => pending.set(symbol, resolve))
  })
  const view = await mount()
  const finish = (symbol: string) => {
    const resolve = pending.get(symbol)!
    pending.delete(symbol)
    resolve(Response.json(history(symbol, [['2026-12-08', 100], ['2026-12-10', 105]])))
  }
  try {
    assert.ok(calls.length >= 1 && calls.length < symbols.length, 'some requests must wait')
    const batch = calls.length
    const refresh = () => (view.container.querySelector('.panel-action') as HTMLButtonElement).click()
    await act(async () => refresh())
    assert.equal(calls.length, batch, 'refresh during a request must reuse it')
    while (pending.size) {
      assert.ok(pending.size <= batch)
      await act(async () => { for (const symbol of [...pending.keys()]) finish(symbol) })
    }
    assert.deepEqual([...calls].sort(), symbols)
    assert.equal(view.container.querySelectorAll('.watchlist-trend > [role="img"]').length, symbols.length)
    await act(async () => refresh())
    assert.equal(calls.length, symbols.length)
  } finally { await view.close() }
})

test('provider quota limits are clear and stop additional requests on immediate refresh', async t => {
  const symbols = ['QUOTAA', 'QUOTAB', 'QUOTAC', 'QUOTAD', 'QUOTAE']
  const calls: string[] = []
  let currentTime = now
  await setup(t, symbols, symbol => {
    calls.push(symbol)
    return currentTime === now
      ? Response.json({ error: 'market_data_provider_rate_limited' }, { status: 503 })
      : Response.json(history(symbol, [['2026-12-08', 100], ['2026-12-10', 105]]))
  }, () => currentTime)
  const view = await mount()
  try {
    assert.ok(calls.length >= 1 && calls.length < symbols.length)
    assert.equal(view.container.querySelectorAll('.watchlist-trend svg').length, 0)
    for (const symbol of symbols)
      assert.equal(view.row(symbol).querySelector('.watchlist-trend-status')?.textContent, 'Rate limited')
    const beforeRefresh = calls.length
    const refresh = () => (view.container.querySelector('.panel-action') as HTMLButtonElement).click()
    await act(async () => refresh())
    assert.equal(calls.length, beforeRefresh)
    currentTime += 61_000
    await act(async () => refresh())
    assert.equal(calls.length, beforeRefresh + symbols.length)
    assert.equal(view.container.querySelectorAll('.watchlist-trend > [role="img"]').length, symbols.length)
  } finally { await view.close() }
})
