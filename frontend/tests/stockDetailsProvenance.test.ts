import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { StockQuote } from '../src/api/marketDataApi.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/node_modules/') && (url.endsWith('.js') || url.endsWith('.cjs')) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })
Object.assign(globalThis, { React })
const { i18n } = await import('../src/i18n/i18n.ts')
const { StockDataPanel } = await import('../src/market/StockDataPanel.tsx')
const quote: StockQuote = { symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', price: 140.25, priceDecimal: '140.25',
  change: -3, changePercent: -2.5, currency: 'USD', volume: 1234, asOfUtc: '2026-11-18T15:30:00Z',
  receivedAtUtc: '2026-11-18T17:00:00Z', open: 140, high: 141, low: 139, previousClose: 143.25,
  averageVolume: null, isMarketOpen: false, fiftyTwoWeek: null }

for (const language of ['en', 'fr']) {
  for (const tab of ['keyMetrics', 'forecast', 'insights']) {
    test(`${tab} attributes quote data to its actual provider in ${language}`, async () => {
      await i18n.changeLanguage(language)
      for (const [source, label] of [
        ['Mock', i18n.t('marketProvenance.mock')], ['TwelveData', 'Twelve Data'],
        ['AlphaVantage', 'Alpha Vantage'], [undefined, i18n.t('marketProvenance.unknownSource')],
      ] as const) {
        const html = renderToStaticMarkup(React.createElement(StockDataPanel, { tab, quote: { ...quote, source } }))
        const page = new JSDOM(html).window.document
        const provenance = page.querySelector('[data-market-provenance]')
        assert.ok(provenance, 'quote provenance must be explicit beside the displayed metrics')
        assert.ok(provenance.textContent!.includes(label))
        if (source !== 'TwelveData') assert.doesNotMatch(page.body.textContent!, /Twelve Data/)
        assert.deepEqual([...provenance.querySelectorAll('time')].map(time => time.dateTime),
          [quote.asOfUtc, quote.receivedAtUtc])
        if (tab === 'keyMetrics') {
          assert.match(page.body.textContent!, language === 'en' ? /140\.00/ : /140,00/)
          assert.match(page.body.textContent!, /1[,.\s\u202f]?234/)
        }
      }
    })
    test(`${tab} reports unavailable provenance for missing quote and company data in ${language}`, async () => {
      await i18n.changeLanguage(language)
      const page = new JSDOM(renderToStaticMarkup(React.createElement(StockDataPanel, { tab }))).window.document
      const sources = [...page.querySelectorAll('[data-market-provenance]')]
      assert.equal(sources.length, 2)
      assert.ok(sources.every(source => source.textContent!.includes(i18n.t('marketProvenance.unknownSource'))))
      assert.ok(sources[0].textContent!.includes(i18n.t('marketProvenance.unknownObservation')))
      assert.doesNotMatch(page.body.textContent!, /Twelve Data|Alpha Vantage/)
      assert.equal(page.querySelector('time'), null)
    })
    test(`${tab} distinguishes the simulated quote from Alpha Vantage company data in ${language}`, async () => {
      await i18n.changeLanguage(language)
      const fundamentals = { symbol: 'AAPL', marketCap: 123456, peRatio: 12, epsTtm: null, dividendYield: null,
        beta: null, analystTargetPrice: 160, analystRatings: null }
      const page = new JSDOM(renderToStaticMarkup(React.createElement(StockDataPanel,
        { tab, quote: { ...quote, source: 'Mock' }, fundamentals }))).window.document
      const sources = [...page.querySelectorAll('[data-market-provenance]')]
      assert.equal(sources.length, 2)
      assert.ok(sources[0].textContent!.includes(i18n.t('marketProvenance.mock')))
      assert.match(sources[1].textContent!, /Alpha Vantage/)
      assert.doesNotMatch(sources[0].textContent!, /Alpha Vantage/)
      assert.doesNotMatch(page.body.textContent!, /Twelve Data/)
    })
  }
}
