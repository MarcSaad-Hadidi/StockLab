import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { chromium, type Browser } from 'playwright'
import { createServer, type ViteDevServer } from 'vite'

const accountId = 'd98ec5c1-d73a-49e3-9f32-cb61dc68e142'
const timestamp = '2026-11-28T22:00:00Z'
const balance = '999999989999999.999900000001'
const quotePrice = 123456789012345.25
const alertPrice = '999999999999999.9999'

const views = [
  { path: '/dashboard', selector: '.metric-card > strong', amount: balance },
  { path: '/portfolio', selector: '.metric-card > strong', amount: balance, table: '.positions-panel .table-wrap' },
  { path: '/watchlist', selector: '.watchlist-price > strong', amount: quotePrice },
  { path: '/alerts', selector: '.alert-number > strong', amount: alertPrice },
  { path: '/ai-trader', selector: '.metric-card > strong', amount: balance, table: '.positions-panel .table-scroll' },
] as const

function fixtures(currency: 'USD' | 'CAD', darkMode: boolean) {
  const holding = { symbol: 'NVDA', quantity: '1', averageCost: '150' }
  const overview = {
    portfolioId: accountId, currency, initialCapital: balance, cashBalance: balance,
    positionsMarketValue: '150', totalValue: balance, totalPnL: '0', totalReturn: 0,
    winRate: null, maxDrawdown: null, executedTradeCount: 0, openPositionsCount: 1, valuationTimestampUtc: timestamp,
    historicalCoverage: { valuationSampleCount: 0, valuationFirstAtUtc: null, valuationLastAtUtc: null, status: 'Absent' },
  }
  return {
    '/api/profile/preferences': {
      userId: accountId, portfolioCurrency: currency, darkMode,
      emailNotifications: false, tradeAlerts: false, marketingCommunications: false,
    },
    '/api/portfolio': {
      cashBalance: balance, initialCapital: balance, investedValue: '150', totalValue: balance, currency, positions: [holding],
    },
    '/api/portfolio/exchange-rate': { baseCurrency: 'USD', currency: 'CAD', source: 'BankOfCanada', rate: '1', observedOn: '2026-11-27' },
    '/api/portfolio/transactions': [],
    '/api/watchlist': [{ symbol: 'NVDA', createdAtUtc: timestamp }],
    '/api/stocks/NVDA/quote': {
      symbol: 'NVDA', name: 'NVIDIA Corporation', exchange: 'NASDAQ', currency, price: quotePrice, priceDecimal: String(quotePrice),
      change: 1, changePercent: 0.25, volume: null, asOfUtc: timestamp, open: null, high: null, low: null,
      previousClose: null, averageVolume: null, isMarketOpen: false, fiftyTwoWeek: null, source: 'Mock',
    },
    '/api/alerts': [{
      id: 'a09ea65e-acb5-4ea3-a749-2615d15c3838', symbol: 'NVDA', currency, condition: 'Above', status: 'Active',
      targetPriceDecimal: alertPrice, triggeredPriceDecimal: null, triggeredAtUtc: null, createdAtUtc: timestamp,
    }],
    '/api/ai-trader/overview': overview,
    '/api/ai-trader/performance': {
      ...overview, realizedPnL: '0', unrealizedPnL: '0', averageWin: null, averageLoss: null, bestTrade: null, worstTrade: null,
      buyTradeCount: 0, sellTradeCount: 0, winningSellCount: 0, losingSellCount: 0, breakEvenSellCount: 0,
      tradeStatisticsComplete: true, unvaluedLegacySellCount: 0,
    },
    '/api/ai-trader/positions': [{ symbol: 'NVDA', quantity: '1', averagePrice: '150', currentPrice: '150', marketValue: '150', pnL: '0' }],
    '/api/ai-trader/trades': [],
    '/api/ai-trader/decisions': [],
    '/api/ai-trader/rejected-decisions': [],
    '/api/ai-trader/performance/history': [],
    '/api/ai-trader/models': [],
    '/api/ai-trader/backtests': [],
  } satisfies Record<string, unknown>
}

let server: ViteDevServer | undefined
let browser: Browser | undefined
let origin: string

before(async () => {
  server = await createServer({ envFile: false, logLevel: 'silent', server: { host: '127.0.0.1', port: 0 } })
  await server.listen()
  const address = server.httpServer?.address()
  assert.ok(address && typeof address !== 'string')
  origin = `http://127.0.0.1:${address.port}`
  browser = await chromium.launch({ channel: process.env.STOCKLAB_LAYOUT_BROWSER_CHANNEL || undefined, ignoreDefaultArgs: ['--hide-scrollbars'] })
})

after(async () => {
  await browser?.close()
  await server?.close()
})

for (const width of [320, 390]) for (const language of ['en', 'fr'] as const) {
  for (const darkMode of [false, true]) for (const currency of ['USD', 'CAD'] as const) {
    test(`${width}px ${language} ${darkMode ? 'dark' : 'light'} ${currency}`, async t => {
      const api: Record<string, unknown> = fixtures(currency, darkMode)
      const context = await browser!.newContext({ viewport: { width, height: 600 }, reducedMotion: 'reduce' })
      t.after(() => context.close())
      await context.addInitScript(({ accountId, language }) => {
        localStorage.setItem('stocklab-language', language)
        localStorage.setItem('stocklab-auth', JSON.stringify({
          accessToken: 'layout-test-token', tokenType: 'Bearer', expiresAtUtc: '2099-01-01T00:00:00Z',
          user: { id: accountId, displayName: 'Narrow Layout QA', email: 'layout@example.test', preferredLanguage: language },
        }))
      }, { accountId, language })
      await context.route('**/*', async route => {
        const { origin: requestOrigin, pathname, searchParams } = new URL(route.request().url())
        if (requestOrigin !== origin) return route.abort()
        if (pathname === '/api/portfolio/performance/history') {
          return route.fulfill({ json: { range: searchParams.get('range'), currency, fromUtc: timestamp,
            toUtc: timestamp, sampleCount: 0, resolution: 'observation', points: [], firstRecordedAtUtc: null, lastRecordedAtUtc: null } })
        }
        if (Object.hasOwn(api, pathname)) return route.fulfill({ json: api[pathname] })
        if (pathname.startsWith('/api/')) return route.fulfill({ status: 404, json: {} })
        return route.continue()
      })
      const page = await context.newPage()
      for (const view of views) {
        await t.test(view.path, async () => {
          await page.goto(`${origin}${view.path}`)
          // Force a classic 15 px scrollbar even where Chromium normally overlays it.
          await page.addStyleTag({ content: 'html { overflow-y: scroll; scrollbar-gutter: stable; } html::-webkit-scrollbar { width: 15px; }' })
          await page.waitForFunction(({ language, darkMode }) => document.documentElement.lang === language
            && (document.documentElement.dataset.stocklabTheme === 'dark') === darkMode, { language, darkMode }, { timeout: 8000 })
          const formatter = new Intl.NumberFormat(language === 'fr' ? 'fr-FR' : 'en-US', {
            style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 12,
          })
          const expected = formatter.format(view.amount as number)
          const symbol = formatter.formatToParts(view.amount as number).find(part => part.type === 'currency')!.value
          const amount = page.locator(view.selector).filter({ hasText: expected }).first()
          await amount.waitFor({ state: 'visible', timeout: 8000 })
          assert.equal(await amount.textContent(), expected, 'the full amount keeps its exact localized digits and currency')
          const layout = await amount.evaluate((element, { symbol, language }) => {
            const range = document.createRange()
            range.selectNodeContents(element)
            const box = element.getBoundingClientRect()
            const container = element.closest('.metric-card, .watchlist-price, .alert-number')!.getBoundingClientRect()
            const viewport = document.documentElement.clientWidth
            const left = Math.max(0, box.left, container.left)
            const right = Math.min(viewport, box.right, container.right)
            const text = Array.from(range.getClientRects(), rect => ({ left: Math.round(rect.left), right: Math.round(rect.right) }))
            const value = element.textContent ?? ''
            const currencyIndex = value.indexOf(symbol)
            const digitIndex = language === 'fr' ? value.search(/\d(?=\D*$)/u) : value.search(/\d/u)
            const adjacent = Array.from({ length: symbol.length }, (_, i) => currencyIndex + i).concat(digitIndex)
            const tops: number[] = []
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
            let offset = 0
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const length = node.textContent?.length ?? 0
              for (const index of adjacent) if (index >= offset && index < offset + length) {
                range.setStart(node, index - offset)
                range.setEnd(node, index - offset + 1)
                tops.push(Math.round(range.getBoundingClientRect().top))
              }
              offset += length
            }
            return {
              gutter: innerWidth - viewport,
              viewport,
              pageWidth: document.documentElement.scrollWidth,
              bodyWidth: document.body.getBoundingClientRect().width,
              text, left, right,
              textFits: text.every(rect => rect.left >= left - 1 && rect.right <= right + 1),
              currencyIntact: tops.length === adjacent.length && Math.max(...tops) - Math.min(...tops) <= 1,
            }
          }, { symbol, language })
          assert.equal(layout.gutter, 15, 'the test must reproduce the classic scrollbar gutter')
          assert.ok(layout.pageWidth <= layout.viewport && layout.bodyWidth <= layout.viewport,
            `page ${layout.pageWidth}px / body ${layout.bodyWidth}px exceeds ${layout.viewport}px of usable width`)
          assert.ok(layout.textFits, `complete amount and currency must fit: ${expected} ${JSON.stringify(layout.text)} in ${layout.left}–${layout.right}px`)
          assert.ok(layout.currencyIntact, `keep the currency and its adjacent digits on the same line: ${expected}`)
          if ('table' in view) {
            const table = page.locator(view.table).first()
            assert.ok(await table.evaluate(element => {
              element.scrollLeft = element.scrollWidth
              return element.scrollLeft > 0 && window.scrollX === 0
            }), 'the positions table scrolls inside the page')
          }
        })
      }
    })
  }
}
