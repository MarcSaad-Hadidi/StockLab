import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import type { PriceAlert } from '../src/alerts/alertsData.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/node_modules/') && /\.c?js$/.test(url) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })
const dom = new JSDOM('', { url: 'http://localhost/alerts' })
Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { i18n } = await import('../src/i18n/i18n.ts')
const { saveAuthSession } = await import('../src/auth/authStorage.ts')
const { default: AlertsPage } = await import('../src/alerts/AlertsPage.tsx')
const { marketDataApi } = await import('../src/api/marketDataClient.ts')
const { createPriceAlertsApi, priceAlertsApi, PriceAlertApiError } = await import('../src/api/priceAlertsApi.ts')
const { parseAlertTarget } = await import('../src/alerts/alertsData.ts')

const alert: PriceAlert = {
  id: '12345678-0000-0000-0000-000000000001',
  symbol: 'AAPL',
  currency: 'USD',
  condition: 'above',
  targetPrice: '999999999999999.9999',
  status: 'active',
  triggeredPrice: null,
  triggeredAtUtc: null,
  createdAtUtc: '2026-11-12T00:00:00Z',
}

const apiAlert = {
  ...alert, condition: 'Above', status: 'Active', targetPriceDecimal: alert.targetPrice,
  triggeredPriceDecimal: null,
}

const deferredMonitoring = {
  status: 'Deferred', reason: 'BudgetExhausted',
  lastSuccessfulCheckAtUtc: '2026-11-12T15:30:00Z', nextCheckAtUtc: '2026-11-13T15:00:00Z',
} as const

beforeEach(async () => {
  window.history.replaceState(null, '', '/alerts')
  window.localStorage.clear()
  saveAuthSession({
    accessToken: 'test-token', tokenType: 'Bearer', expiresAtUtc: new Date(Date.now() + 60000).toISOString(),
    user: { id: 'test-user', displayName: 'Test User', email: 'test@example.com' },
  })
  await i18n.changeLanguage('en')
})

async function mount() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(React.createElement(AlertsPage)))
  return {
    container,
    click: (selector: string) => act(async () => {
      const button = container.querySelector<HTMLButtonElement>(selector)
      assert.ok(button, selector)
      button.click()
    }),
    dispose: async () => {
      await act(async () => root.unmount())
      container.remove()
    },
  }
}

function enterTarget(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>('#inline-alert-target')!
  Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}

test('the alert shortcut preselects the exact USD listing and creates it through the existing form', async t => {
  window.history.replaceState(null, '', '/alerts?symbol=aapl%3Anasdaq')
  let finishList!: (alerts: PriceAlert[]) => void
  t.mock.method(priceAlertsApi, 'list', () => new Promise(resolve => { finishList = resolve }))
  const aapl = { symbol: 'AAPL:NASDAQ', companyName: 'Apple Inc.', exchange: 'NASDAQ', currency: 'USD', instrumentType: 'Common Stock' }
  const search = t.mock.method(marketDataApi, 'search', async () => [
    { ...aapl, symbol: 'AAPL:NYSE', exchange: 'NYSE' }, aapl,
  ])
  const create = t.mock.method(priceAlertsApi, 'create', async () => ({ ...alert, symbol: aapl.symbol, condition: 'below' as const, targetPrice: '190.125' }))
  const page = await mount()
  try {
    assert.notEqual(document.activeElement?.id, 'create-alert-title', 'wait for the list before scrolling to the form')
    await act(async () => finishList([]))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    assert.equal(document.activeElement?.id, 'create-alert-title')
    assert.equal(search.mock.calls[0]?.arguments[0], 'AAPL')
    assert.equal(search.mock.calls[0]?.arguments[2], true)
    assert.match(page.container.querySelector('.alert-asset-search')!.textContent!, /AAPL:NASDAQ/)
    await page.click('.condition-options button:nth-child(2)')
    await act(async () => enterTarget(page.container, '190,125'))
    await page.click('#create-alert-form button[type="submit"]')
    assert.deepEqual(create.mock.calls[0]?.arguments[2], { symbol: 'AAPL:NASDAQ', condition: 'below', targetPrice: '190.125' })
    assert.match(page.container.querySelector('.alert-row')?.textContent ?? '', /AAPL:NASDAQ/)
    assert.match(page.container.querySelector('.create-alert-card [role="status"]')?.textContent ?? '', /AAPL:NASDAQ alert created/)
    assert.equal(window.location.search, '')
  } finally { await page.dispose() }
})

test('an alert shortcut cannot select a non-USD listing or fall back to a different exchange', async t => {
  window.history.replaceState(null, '', '/alerts?symbol=ABC%3ATSX')
  t.mock.method(priceAlertsApi, 'list', async () => [])
  t.mock.method(marketDataApi, 'search', async () => [
    { symbol: 'ABC:TSX', companyName: 'ABC', exchange: 'TSX', currency: 'CAD', instrumentType: 'Common Stock' },
    { symbol: 'ABC:NYSE', companyName: 'ABC', exchange: 'NYSE', currency: 'USD', instrumentType: 'Common Stock' },
  ])
  const create = t.mock.method(priceAlertsApi, 'create', async () => alert)
  const page = await mount()
  try {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
    assert.match(page.container.querySelector('.alert-asset-search')!.textContent!, /Select a different USD common stock/)
    await act(async () => enterTarget(page.container, '100'))
    await page.click('#create-alert-form button[type="submit"]')
    assert.equal(create.mock.callCount(), 0)
    assert.ok(page.container.querySelector('#alert-symbol-error'))
  } finally { await page.dispose() }
})

test('loads recorded triggers, displays exact prices and filters the persisted rows', async t => {
  const trigger: PriceAlert = {
    ...alert, id: '12345678-0000-0000-0000-000000000002', symbol: 'MSFT', status: 'triggered',
    triggeredPrice: '500.1234', triggeredAtUtc: '2026-11-13T12:00:00Z',
  }
  t.mock.method(priceAlertsApi, 'list', async () => [alert, trigger])
  const page = await mount()
  try {
    assert.match(page.container.textContent!, /999,999,999,999,999\.9999/)
    await page.click('.alert-tabs button:nth-child(3)')
    assert.equal(page.container.querySelectorAll('.alert-row').length, 1)
    const row = page.container.querySelector('.alert-row')!
    assert.match(row.textContent!, /MSFT.*500\.1234.*Triggered/)
    assert.equal(row.querySelector('.market-stock-logo-symbol')?.textContent, 'MSFT')
    assert.equal(row.querySelectorAll('.market-stock-logo img').length, 0)
    assert.equal(row.querySelector('time')?.getAttribute('datetime'), trigger.triggeredAtUtc)
    assert.equal(row.querySelectorAll('.alert-actions button').length, 1)
    await act(async () => { await i18n.changeLanguage('fr') })
    assert.match(row.textContent!, /500,1234/)
  } finally { await page.dispose() }
})

test('triggered alerts show only recorded quote provenance from the alerts API', async t => {
  const observedAt = '2026-11-13T11:59:00Z'
  const trigger = {
    ...alert, condition: 'Above', status: 'Triggered', targetPriceDecimal: '100',
    targetPrice: 100, triggeredPrice: 105, triggeredPriceDecimal: '105', triggeredAtUtc: '2026-11-13T12:00:00Z',
  }
  const api = createPriceAlertsApi('', async () => Response.json([
    { ...trigger, quoteSource: 'Mock', quoteObservedAtUtc: observedAt },
    { ...trigger, id: '12345678-0000-0000-0000-000000000002', symbol: 'MSFT', quoteSource: null, quoteObservedAtUtc: null },
    { ...trigger, id: '12345678-0000-0000-0000-000000000003', symbol: 'NVDA' },
  ]))
  t.mock.method(priceAlertsApi, 'list', api.list)
  const page = await mount()
  try {
    const rows = [...page.container.querySelectorAll('.alert-row')]
    assert.equal(rows.length, 3)
    const complete = rows.find(row => row.querySelector('.alert-asset strong')?.textContent === 'AAPL')!
    const provenance = complete.querySelector('[data-market-provenance]')
    assert.match(provenance?.textContent ?? '', /Quote observed on/)
    assert.ok(provenance?.querySelector('.market-data-source-mock'))
    assert.equal(provenance?.querySelector('time')?.getAttribute('datetime'), observedAt)
    assert.equal(complete.querySelector('.alert-triggered-at')?.getAttribute('datetime'), trigger.triggeredAtUtc)
    assert.ok(rows.filter(row => row !== complete).every(row => !row.querySelector('[data-market-provenance]')))
  } finally { await page.dispose() }
})

test('the alerts API preserves monitoring details and accepts omitted or null monitoring', async () => {
  const api = createPriceAlertsApi('', async () => Response.json([
    { ...apiAlert, monitoring: deferredMonitoring }, apiAlert, { ...apiAlert, monitoring: null },
  ]))
  const alerts = await api.list('Bearer test-token', new AbortController().signal)
  assert.deepEqual(alerts, [{ ...alert, monitoring: deferredMonitoring }, alert, { ...alert, monitoring: null }])
})

test('the alerts API rejects malformed monitoring enums and timestamps', async () => {
  for (const field of [
    { status: 'Active' }, { reason: 'UnknownReason' },
    { lastSuccessfulCheckAtUtc: 'invalid' }, { nextCheckAtUtc: '2026-11-13T15:00:00' },
  ]) {
    const api = createPriceAlertsApi('', async () => Response.json([
      { ...apiAlert, monitoring: { ...deferredMonitoring, ...field } },
    ]))
    await assert.rejects(api.list('Bearer test-token', new AbortController().signal), { code: 'invalid_response' })
  }
})

test('the alerts list shows localized monitoring states and real UTC times while preserving business states', async t => {
  const inputs = [
    { symbol: 'AAPL', monitoring: deferredMonitoring, en: 'Monitoring deferred', fr: 'Surveillance reportée' },
    { symbol: 'MSFT', monitoring: { status: 'Monitoring' }, en: 'Monitoring', fr: 'Surveillance en cours' },
    { symbol: 'NVDA', monitoring: { status: 'Unavailable', reason: 'MarketClosed' }, en: 'Monitoring unavailable', fr: 'Surveillance indisponible' },
    { symbol: 'AMZN', monitoring: { status: 'Disabled', reason: 'WorkerDisabled' }, en: 'Monitoring disabled', fr: 'Surveillance désactivée' },
    { symbol: 'TSLA', monitoring: { status: 'Pending', lastSuccessfulCheckAtUtc: '2026-11-11T12:00:00Z' },
      en: 'Monitoring pending', fr: 'Surveillance en attente' },
  ]
  const api = createPriceAlertsApi('', async () => Response.json([
    ...inputs.map(({ symbol, monitoring }, index) => ({
      ...apiAlert, symbol, id: `12345678-0000-0000-0000-00000000000${index + 1}`,
      monitoring: { reason: null, lastSuccessfulCheckAtUtc: null, nextCheckAtUtc: null, ...monitoring },
    })),
    { ...apiAlert, symbol: 'META', id: '12345678-0000-0000-0000-000000000006' },
    { ...apiAlert, symbol: 'GOOGL', id: '12345678-0000-0000-0000-000000000007', status: 'Triggered',
      triggeredPriceDecimal: '200', triggeredAtUtc: '2026-11-12T12:00:00Z', monitoring: null },
    { ...apiAlert, symbol: 'NFLX', id: '12345678-0000-0000-0000-000000000008', status: 'Disabled',
      monitoring: { status: 'Disabled', reason: null, lastSuccessfulCheckAtUtc: null, nextCheckAtUtc: null } },
  ]))
  t.mock.method(priceAlertsApi, 'list', api.list)

  const page = await mount()
  try {
    const rows = [...page.container.querySelectorAll('.alert-row')]
    const findRow = (symbol: string) => rows.find(row => row.querySelector('.alert-asset strong')?.textContent === symbol)!
    const deferred = findRow('AAPL')
    assert.equal(deferred.querySelector('.status-active')?.textContent, 'Active')
    for (const { symbol, en } of inputs) assert.equal(findRow(symbol).querySelector('.monitoring-badge')?.textContent, en)
    assert.equal(findRow('TSLA').querySelector('.alert-monitoring time')?.getAttribute('datetime'), '2026-11-11T12:00:00Z')
    for (const symbol of ['META', 'GOOGL', 'NFLX']) assert.equal(findRow(symbol).querySelector('.alert-monitoring'), null)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Quote request budget exhausted/)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Last successful check/)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Next possible check/)
    assert.deepEqual([...deferred.querySelectorAll('.alert-monitoring time')].map(time => time.dateTime),
      [deferredMonitoring.lastSuccessfulCheckAtUtc, deferredMonitoring.nextCheckAtUtc])
    assert.match(deferred.querySelector('.alert-monitoring time')?.textContent ?? '', /3:30:00\s*PM UTC/)
    await act(async () => { await i18n.changeLanguage('fr') })
    for (const { symbol, fr } of inputs) assert.equal(findRow(symbol).querySelector('.monitoring-badge')?.textContent, fr)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Budget de requêtes de prix épuisé/)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Dernier contrôle réussi/)
    assert.match(deferred.querySelector('.alert-monitoring')?.textContent ?? '', /Prochain contrôle possible/)
    assert.match(deferred.querySelector('.alert-monitoring time')?.textContent ?? '', /15:30:00 UTC/)
  } finally { await page.dispose() }
})

test('changes the active state on confirmation and deletes only after confirmation', async t => {
  t.mock.method(priceAlertsApi, 'list', async () => [alert])
  let confirm!: (value: PriceAlert) => void
  const disable = t.mock.method(priceAlertsApi, 'setEnabled',
    () => new Promise<PriceAlert>(resolve => { confirm = resolve }))
  const remove = t.mock.method(priceAlertsApi, 'remove', async () => {})
  const page = await mount()
  try {
    await page.click('[aria-label="Disable AAPL alert"]')
    assert.equal(disable.mock.calls[0].arguments[3], false)
    assert.ok(page.container.querySelector('.status-active'))
    assert.equal(page.container.querySelector('.status-disabled'), null)
    await act(async () => confirm({ ...alert, status: 'disabled' }))
    assert.ok(page.container.querySelector('.status-disabled'))
    assert.ok(page.container.querySelector('[aria-label="Enable AAPL alert"]'))
    await page.click('button[aria-label="Delete AAPL alert"]')
    assert.equal(remove.mock.callCount(), 0)
    await page.click('.alerts-delete .cancel-button')
    assert.equal(remove.mock.callCount(), 0)
    await page.click('button[aria-label="Delete AAPL alert"]')
    await page.click('.alerts-delete .modal-primary')
    assert.equal(remove.mock.calls[0].arguments[2], alert.id)
    assert.equal(page.container.querySelector('.alert-row'), null)
    assert.match(page.container.textContent!, /AAPL alert deleted/)
  } finally { await page.dispose() }
})

test('a failed load remains an error and refresh can recover it', async t => {
  let available = false
  t.mock.method(priceAlertsApi, 'list', async () => {
    if (!available) throw new PriceAlertApiError('offline')
    return [alert]
  })
  const page = await mount()
  try {
    assert.match(page.container.querySelector('[role="alert"]')!.textContent!, /Unable to load alerts/)
    assert.equal(page.container.querySelector('.empty-state'), null)
    available = true
    await page.click('.panel-heading button')
    assert.ok(page.container.querySelector('.alert-row'))
    assert.equal(page.container.querySelector('[role="alert"]'), null)
  } finally { await page.dispose() }
})

test('manual refresh updates monitoring and serializes reads and alert mutations', async t => {
  let completeRefresh!: (alerts: PriceAlert[]) => void
  let completeDisable!: (alert: PriceAlert) => void
  let reads = 0
  const list = t.mock.method(priceAlertsApi, 'list', () => {
    if (++reads === 1) return Promise.resolve([alert])
    return new Promise<PriceAlert[]>(resolve => { completeRefresh = resolve })
  })
  const disable = t.mock.method(priceAlertsApi, 'setEnabled',
    () => new Promise<PriceAlert>(resolve => { completeDisable = resolve }))
  const page = await mount()
  try {
    const refreshButton = page.container.querySelector<HTMLButtonElement>('.panel-heading button')!
    const toggleButton = page.container.querySelector<HTMLButtonElement>('[aria-label="Disable AAPL alert"]')!
    await act(async () => {
      refreshButton.click()
      refreshButton.click()
      toggleButton.click()
    })
    assert.equal(list.mock.callCount(), 2)
    assert.equal(disable.mock.callCount(), 0)
    await act(async () => completeRefresh([{ ...alert, monitoring: deferredMonitoring }]))
    assert.equal(page.container.querySelector('.monitoring-badge')?.textContent, 'Monitoring deferred')

    await act(async () => {
      toggleButton.click()
      refreshButton.click()
    })
    assert.equal(list.mock.callCount(), 2)
    await act(async () => completeDisable({ ...alert, status: 'disabled' }))
    assert.ok(page.container.querySelector('.status-disabled'))
  } finally { await page.dispose() }
})

test('sends precise localized input as decimal text and uses the exact response field', async () => {
  const price = parseAlertTarget('999999999999999,9999')
  assert.equal(price, alert.targetPrice)
  assert.equal(parseAlertTarget('9999999999999999,99'), null)
  assert.equal(parseAlertTarget('0,00001'), null)
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, '/api/alerts')
    assert.equal(init?.method, 'POST')
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-token')
    assert.equal(JSON.parse(init.body as string).targetPrice, price)
    return Response.json({
      ...alert, condition: 'Above', status: 'Active', targetPrice: 1000000000000000,
      targetPriceDecimal: price, triggeredPriceDecimal: null,
    }, { status: 201 })
  }
  const api = createPriceAlertsApi('', fetcher)
  const saved = await api.create('Bearer test-token', new AbortController().signal,
    { symbol: 'AAPL', condition: 'above', targetPrice: price! })
  assert.deepEqual(saved, alert)
})
