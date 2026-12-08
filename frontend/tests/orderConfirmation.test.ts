import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { tradeProduct } from '../src/api/decimalMath.ts'
import { authStorageKey, clearAuthSession, saveAuthSession, type AuthSession } from '../src/auth/authStorage.ts'
import { marketDataApi } from '../src/api/marketDataClient.ts'
import { createTradingApi, tradingApi, type ExecuteTradeRequest } from '../src/api/tradingApi.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/components/charts/FinancialLineChart')) return { format: 'module', shortCircuit: true, source: 'export function FinancialLineChart() { return null }' }
  if (url.includes('/node_modules/') && (url.endsWith('.js') || url.endsWith('.cjs')) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })
const dom = new JSDOM('', { url: 'http://localhost/market?symbol=AAPL' })
Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { i18n } = await import('../src/i18n/i18n.ts')
await i18n.changeLanguage('en')
const { StockDetailsPage } = await import('../src/market/StockDetailsPage.tsx')
const accountA: AuthSession = { accessToken: 'test-token-a', tokenType: 'Bearer', expiresAtUtc: '2099-01-01T00:00:00Z',
  user: { id: 'account-a', displayName: 'Alice Account', email: 'alice@example.com' } }
const accountB: AuthSession = { ...accountA, accessToken: 'test-token-b', user: { id: 'account-b', displayName: 'Bob Account', email: 'bob@example.com' } }
type SentOrder = { authorization: string; order: ExecuteTradeRequest; signal: AbortSignal }
function result(order: ExecuteTradeRequest, cashBalance = 99000) {
  return Response.json({ transactionId: 'test-transaction', orderId: order.orderId, side: order.side, symbol: order.symbol,
    quantity: order.quantity, executionPrice: '100', totalAmount: tradeProduct('100', order.quantity), cashBalance: String(cashBalance),
    holdingQuantity: order.quantity, averageCost: '100', executedAtUtc: '2026-10-04T12:00:00Z' })
}
async function mount(t: TestContext, fetcher?: (sent: SentOrder) => Promise<Response>, price = '100', strict = false) {
  window.localStorage.clear(); saveAuthSession(accountA)
  t.mock.method(marketDataApi, 'quote', async (symbol: string) => ({ symbol, name: 'Audit Stock', exchange: 'NASDAQ', currency: 'USD',
    price: Number(price), priceDecimal: price, change: null, changePercent: null, volume: null, asOfUtc: '2026-10-04T12:00:00Z', open: null,
    high: null, low: null, previousClose: null, averageVolume: null, isMarketOpen: false, fiftyTwoWeek: null }))
  t.mock.method(marketDataApi, 'history', async () => { throw new Error('test history unavailable') })
  const sent: SentOrder[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const request = { authorization: (init.headers as Record<string, string>).Authorization,
      order: JSON.parse(String(init.body)) as ExecuteTradeRequest, signal: init.signal as AbortSignal }
    sent.push(request)
    return fetcher ? fetcher(request) : result(request.order)
  })
  t.mock.method(tradingApi, 'executeTrade', createTradingApi('', globalThis.fetch).executeTrade)
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const page = React.createElement(StockDetailsPage, { requestedSymbol: 'AAPL', instrumentType: 'Common Stock', onBack() {} })
  await act(async () => root.render(strict ? React.createElement(React.StrictMode, null, page) : page))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)) })
  return { container, sent,
    dialog: () => container.querySelector('[role="dialog"]'),
    prepare: async () => { await act(async () => container.querySelector('form.stock-trade-card')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))) },
    confirm: () => container.querySelector<HTMLButtonElement>('.stock-modal-actions .stock-primary-button')!,
    async close() { await act(async () => root.unmount()); container.remove() },
  }
}

async function pressKey(key: string, shiftKey = false) {
  const event = new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })
  await act(async () => document.activeElement!.dispatchEvent(event))
  return event
}

for (const language of ['en', 'fr']) {
  test(`opening an order confirmation moves focus inside and blocks the background in ${language}`, async t => {
    await i18n.changeLanguage(language)
    const view = await mount(t, undefined, '100', true)
    try {
      const opener = view.container.querySelector<HTMLButtonElement>('form.stock-trade-card button[type="submit"]')!
      opener.focus()
      await view.prepare()
      assert.ok(document.activeElement === view.container.querySelector('.stock-modal-close'), 'opening focuses the close action')
      assert.equal(view.dialog()!.getAttribute('aria-modal'), 'true')
      assert.ok(view.container.querySelector('.stock-details-page')!.hasAttribute('inert'))
      assert.ok(view.container.querySelector('aside')!.hasAttribute('inert'))
      assert.equal(view.dialog()!.closest('[inert]'), null)
      assert.equal(view.sent.length, 0, 'opening must never submit the order')
    } finally { await view.close(); await i18n.changeLanguage('en') }
  })
}

test('Tab and Shift+Tab wrap within the confirmation while interior tabbing stays native', async t => {
  const view = await mount(t)
  try {
    await view.prepare()
    const first = view.container.querySelector<HTMLButtonElement>('.stock-modal-close')!
    const cancel = view.container.querySelector<HTMLButtonElement>('.stock-modal-actions .stock-secondary-button')!
    first.focus()
    assert.equal((await pressKey('Tab', true)).defaultPrevented, true)
    assert.ok(document.activeElement === view.confirm(), 'Shift+Tab wraps to the last action')
    assert.equal((await pressKey('Tab')).defaultPrevented, true)
    assert.ok(document.activeElement === first, 'Tab wraps to the first action')
    cancel.focus()
    assert.equal((await pressKey('Tab')).defaultPrevented, false)
    assert.equal((await pressKey('ArrowDown')).defaultPrevented, false)
  } finally { await view.close() }
})

test('focus escaping to another page control is redirected into the confirmation', async t => {
  const view = await mount(t)
  const outside = document.createElement('button'); document.body.append(outside)
  try {
    await view.prepare()
    assert.ok(outside.hasAttribute('inert'))
    // JSDOM does not implement native inert focus blocking.
    outside.focus()
    assert.ok(view.dialog()!.contains(document.activeElement))
  } finally { await view.close(); outside.remove() }
})

for (const close of ['escape', 'close', 'cancel'] as const) {
  test(`${close} dismisses the confirmation, restores focus and releases the background`, async t => {
    const view = await mount(t)
    const preserved = document.createElement('div'); preserved.setAttribute('inert', ''); document.body.append(preserved)
    try {
      const opener = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
      opener.focus()
      await view.prepare()
      if (close === 'escape') assert.equal((await pressKey('Escape')).defaultPrevented, true)
      else await act(async () => view.container.querySelector<HTMLButtonElement>(close === 'close'
        ? '.stock-modal-close' : '.stock-modal-actions .stock-secondary-button')!.click())
      assert.equal(view.dialog(), null)
      assert.ok(document.activeElement === opener, 'closing restores the original field')
      assert.equal(view.container.querySelector('.stock-details-page')!.hasAttribute('inert'), false)
      assert.equal(view.container.querySelector('aside')!.hasAttribute('inert'), false)
      assert.ok(preserved.hasAttribute('inert'), 'pre-existing inert state must survive')
      assert.equal((await pressKey('Tab')).defaultPrevented, false, 'closed dialog must stop intercepting keys')
      assert.equal(view.sent.length, 0)
    } finally { await view.close(); preserved.remove() }
  })
}

test('an in-flight order keeps focus inside even with all actions disabled and ignores Escape', async t => {
  let release!: () => void
  const view = await mount(t, ({ order }) => new Promise(resolve => { release = () => resolve(result(order)) }))
  try {
    const opener = view.container.querySelector<HTMLButtonElement>('form.stock-trade-card button[type="submit"]')!
    opener.focus()
    await view.prepare()
    await act(async () => { view.confirm().focus(); view.confirm().click() })
    assert.equal(view.confirm().disabled, true)
    assert.ok(document.activeElement === view.dialog(), 'disabled actions leave a focusable dialog fallback')
    for (const shift of [false, true]) {
      assert.equal((await pressKey('Tab', shift)).defaultPrevented, true)
      assert.ok(document.activeElement === view.dialog(), 'Tab remains on the dialog while actions are disabled')
    }
    await pressKey('Escape')
    assert.ok(view.dialog(), 'Escape cannot dismiss an order whose outcome is still pending')
    assert.equal(view.sent[0].signal.aborted, false)
    await act(async () => release())
    assert.equal(view.dialog(), null)
    assert.ok(document.activeElement === opener, 'success restores the order button')
    assert.equal(opener.disabled, false)
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

test('a rejected order retains keyboard containment and can be dismissed with Escape', async t => {
  let release!: () => void
  const view = await mount(t, () => new Promise(resolve => {
    release = () => resolve(Response.json({ error: 'insufficient_cash' }, { status: 422 }))
  }))
  try {
    const opener = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
    opener.focus()
    await view.prepare()
    await act(async () => { view.confirm().focus(); view.confirm().click() })
    await act(async () => release())
    assert.ok(view.dialog()!.contains(document.activeElement))
    assert.match(view.dialog()!.textContent!, /not enough available cash/i)
    assert.equal(view.confirm().disabled, false)
    view.confirm().focus()
    await pressKey('Tab')
    assert.ok(document.activeElement === view.container.querySelector('.stock-modal-close'), 'the rejected order keeps wrapping focus')
    await pressKey('Escape')
    assert.equal(view.dialog(), null)
    assert.ok(document.activeElement === opener, 'dismissing a rejection restores the original field')
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

test('reopening and account cancellation release only the current confirmation focus trap', async t => {
  const view = await mount(t)
  try {
    const opener = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
    opener.focus()
    await view.prepare(); await pressKey('Escape')
    opener.focus()
    await view.prepare()
    assert.ok(view.dialog()!.contains(document.activeElement))
    await act(async () => saveAuthSession(accountB))
    assert.equal(view.dialog(), null)
    assert.ok(document.activeElement === opener, 'account cancellation restores focus')
    assert.equal((await pressKey('Tab', true)).defaultPrevented, false)
    assert.equal(view.sent.length, 0)
  } finally { await view.close() }
})

test('unmounting an open confirmation removes its focus guard and background isolation', async t => {
  const view = await mount(t)
  const outside = document.createElement('button'); document.body.append(outside)
  try {
    await view.prepare()
    assert.ok(outside.hasAttribute('inert'))
    await view.close()
    assert.equal(outside.hasAttribute('inert'), false)
    outside.focus()
    assert.ok(document.activeElement === outside, 'unmounted dialogs no longer capture focus')
    assert.equal((await pressKey('Tab')).defaultPrevented, false)
  } finally { if (view.container.isConnected) await view.close(); outside.remove() }
})

test('an unchanged session sends the prepared order once with its original token', async t => {
  const view = await mount(t)
  try {
    await view.prepare()
    assert.ok(view.dialog())
    await act(async () => { view.confirm().click(); view.confirm().click() })
    assert.equal(view.sent.length, 1)
    assert.equal(view.sent[0].authorization, 'Bearer test-token-a')
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.textContent!, /executed successfully/)
  } finally { await view.close() }
})

for (const language of ['en', 'fr']) {
  for (const [price, quantity, total, displayed] of [
    [1.2345, .5, '0.61725', '0.61725'],
    [.0001, .00000001, '0.000000000001', '0.000000000001'],
  ] as const) {
    test(`ticket, confirmation and returned cash keep fractional amounts in ${language}: ${total}`, async t => {
      await i18n.changeLanguage(language)
      const cashBalance = '99999.999999999999'
      const view = await mount(t, async ({ order }) => Response.json({ transactionId: 'exact-trade',
        ...order, executionPrice: String(price), totalAmount: total, cashBalance, holdingQuantity: order.quantity,
        averageCost: String(price), executedAtUtc: '2026-10-07T12:00:00Z' }), String(price))
      try {
        await act(async () => {
          const input = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
          Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, String(quantity))
          input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        })
        const expected = language === 'fr' ? displayed.replace('.', ',') : displayed
        assert.ok(view.container.querySelector('.stock-trade-summary')!.textContent!.includes(expected))
        await view.prepare()
        assert.ok(view.dialog()!.textContent!.includes(expected))
        await act(async () => view.confirm().click())
        assert.equal(view.sent[0].order.quantity, quantity === .00000001 ? '0.00000001' : String(quantity))
        assert.equal(view.dialog(), null)
        const renderedCash = view.container.querySelector('.stock-cash-row')!.textContent!
        assert.ok(renderedCash.includes(language === 'fr' ? '99\u202f999,999999999999' : '99,999.999999999999'))
      } finally { await view.close(); await i18n.changeLanguage('en') }
    })
  }
}

for (const language of ['en', 'fr']) {
  for (const [price, quantity, total] of [
    ['999999999999999.9999', '0.99999999', '999999989999999.999900000001'],
    ['0.0001', '99999999999.99999999', '9999999.999999999999'],
  ]) {
    test(`maximum decimal operands survive the ticket, confirmation and request in ${language}: ${quantity}`, async t => {
      await i18n.changeLanguage(language)
      const view = await mount(t, async ({ order }) => Response.json({ transactionId: 'extreme-trade',
        ...order, executionPrice: price, totalAmount: total, cashBalance: '0', holdingQuantity: order.quantity,
        averageCost: price, executedAtUtc: '2026-10-07T12:00:00Z' }), price)
      try {
        await act(async () => {
          const input = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
          Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, quantity)
          input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        })
        const displayed = new Intl.NumberFormat(language === 'fr' ? 'fr-FR' : 'en-US', {
          style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 12,
        }).format(total as unknown as number)
        assert.ok(view.container.querySelector('.stock-trade-summary')!.textContent!.includes(displayed))
        await view.prepare()
        assert.ok(view.dialog()!.textContent!.includes(displayed))
        await act(async () => view.confirm().click())
        assert.equal(view.sent.length, 1)
        assert.equal(view.sent[0].order.quantity, quantity)
        assert.equal(view.dialog(), null)
        assert.ok(view.container.querySelector('.stock-toast'))
      } finally { await view.close(); await i18n.changeLanguage('en') }
    })
  }
}

for (const trigger of ['same-tab', 'storage', 'focus', 'visibility', 'logout', 'clear', 'token'] as const) {
  test(`a prepared order is cancelled on ${trigger} session changes`, async t => {
    const view = await mount(t)
    try {
      await view.prepare()
      assert.ok(view.dialog())
      await act(async () => {
        if (trigger === 'same-tab') saveAuthSession(accountB)
        else if (trigger === 'logout') clearAuthSession()
        else {
          if (trigger === 'clear') window.localStorage.clear()
          else window.localStorage.setItem(authStorageKey, JSON.stringify(trigger === 'token' ? { ...accountA, accessToken: 'rotated-token' } : accountB))
          if (trigger === 'focus') window.dispatchEvent(new window.Event('focus'))
          else if (trigger === 'visibility') {
            Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
            document.dispatchEvent(new window.Event('visibilitychange'))
          } else window.dispatchEvent(new window.StorageEvent('storage', { key: trigger === 'clear' ? null : authStorageKey }))
        }
      })
      assert.equal(Boolean(view.dialog()), false)
      assert.equal(view.sent.length, 0)
      assert.match(view.container.textContent!, /session.*changed.*prepare/i)
      if (trigger === 'same-tab') {
        await view.prepare()
        await act(async () => view.confirm().click())
        assert.equal(view.sent.length, 1)
        assert.equal(view.sent[0].authorization, 'Bearer test-token-b')
      }
    } finally { await view.close() }
  })
}

test('confirmation rechecks storage even before a session event reaches the page', async t => {
  const view = await mount(t)
  try {
    await view.prepare()
    window.localStorage.setItem(authStorageKey, JSON.stringify(accountB))
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 0)
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.textContent!, /session.*changed.*prepare/i)
  } finally { await view.close() }
})

test('profile identity edits preserve the confirmation when account and token are unchanged', async t => {
  const view = await mount(t)
  try {
    await view.prepare()
    await act(async () => saveAuthSession({ ...accountA, user: { ...accountA.user, displayName: 'Updated Name', email: 'updated@example.com' } }))
    assert.ok(view.dialog())
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 1)
    assert.equal(view.sent[0].authorization, 'Bearer test-token-a')
  } finally { await view.close() }
})

for (const [code, english, french] of [
  ['stale_quote', /recent quote/, /cours récent/],
  ['market_closed', /market is closed/, /marché est fermé/],
  ['simulation_disabled', /simulated quotes/, /cours simulés/],
] as const) {
  test(`shows a definite ${code} rejection in both languages and retries the same order`, async t => {
    let attempts = 0
    const view = await mount(t, async request => ++attempts === 1
      ? Response.json({ error: code }, { status: 422 }) : result(request.order))
    try {
      const observedAt = '2026-10-04T12:00:00Z'
      assert.ok(view.container.querySelector(`[data-market-provenance] time[datetime="${observedAt}"]`))
      await view.prepare()
      await act(async () => view.confirm().click())
      assert.match(view.dialog()!.querySelector('[role="alert"]')!.textContent!, english)
      assert.equal(view.dialog()!.querySelectorAll('[role="alert"]').length, 1)
      assert.equal(view.confirm().textContent, 'Retry same order')
      assert.ok(view.container.querySelector(`[data-market-provenance] time[datetime="${observedAt}"]`))

      await act(async () => { await i18n.changeLanguage('fr') })
      assert.match(view.dialog()!.querySelector('[role="alert"]')!.textContent!, french)
      assert.equal(view.confirm().textContent, 'Réessayer le même ordre')
      await act(async () => view.confirm().click())
      assert.equal(view.dialog(), null)
      assert.equal(view.sent.length, 2)
      assert.deepEqual(view.sent[1].order, view.sent[0].order)
    } finally { await view.close(); await i18n.changeLanguage('en') }
  })
}

for (const [language, code, field, editLabel] of [
  ['en', 'insufficient_cash', 'quantity', 'Edit order'],
  ['fr', 'limit_not_reached', 'limit-price', 'Modifier l’ordre'],
] as const) {
  test(`editing ${code} restores the draft, focuses the relevant input and requires confirmation in ${language}`, async t => {
    await i18n.changeLanguage(language)
    let attempts = 0
    const view = await mount(t, request => Promise.resolve(++attempts === 1
      ? Response.json({ error: code }, { status: 422 }) : result(request.order)))
    const side = code === 'insufficient_cash' ? 'BUY' : 'SELL'
    const orderType = view.container.querySelector<HTMLSelectElement>('#stock-order-type')!
    const input = (name: string) => view.container.querySelector<HTMLInputElement>(`#stock-${name}`)!
    const reason = i18n.t(`stockDetails.tradeErrors.${code}`)
    try {
      await act(async () => {
        orderType.value = 'limit'
        orderType.dispatchEvent(new window.Event('change', { bubbles: true }))
        if (side === 'SELL') view.container.querySelector<HTMLButtonElement>('.stock-trade-tabs button:nth-child(2)')!.click()
      })
      await setTradeInput(input('quantity'), '6.25')
      await setTradeInput(input('limit-price'), '105.00')
      await view.prepare()
      await act(async () => view.confirm().click())
      assert.equal(view.confirm().textContent, editLabel)
      assert.ok(view.dialog()!.textContent!.includes(reason))

      await act(async () => view.confirm().click())
      assert.equal(view.dialog(), null)
      assert.equal(view.sent.length, 1, 'editing does not send another order')
      assert.equal(orderType.value, 'limit')
      assert.equal(input('quantity').value, '6.25')
      assert.equal(input('limit-price').value, '105.00')
      assert.equal(view.container.querySelector(`.stock-trade-tabs button:nth-child(${side === 'BUY' ? 1 : 2})`)!.getAttribute('aria-pressed'), 'true')
      assert.equal(document.activeElement, input(field))
      assert.ok(view.container.querySelector('.stock-trade-card')!.textContent!.includes(reason))

      await setTradeInput(input(field), field === 'quantity' ? '2' : '95')
      await view.prepare()
      assert.equal(view.sent.length, 1, 'the corrected order still requires confirmation')
      assert.ok(!view.dialog()!.textContent!.includes(reason))
      await act(async () => view.confirm().click())
      assert.equal(view.sent.length, 2)
      assert.notEqual(view.sent[0].order.orderId, view.sent[1].order.orderId)
      assert.equal(view.sent[1].order.side, side)
      assert.equal(view.sent[1].order.quantity, field === 'quantity' ? '2' : '6.25')
      assert.equal(view.sent[1].order.limitPrice, field === 'limit-price' ? '95' : '105')
      assert.equal(view.dialog(), null)
    } finally { await view.close(); await i18n.changeLanguage('en') }
  })
}

async function setTradeInput(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

test('an earlier lost response keeps the original order eligible for retry only, even after a later refusal', async t => {
  let attempts = 0
  const view = await mount(t, ({ order }) => {
    if (++attempts === 1) return Promise.reject(new Error('response lost'))
    return Promise.resolve(attempts === 2 ? Response.json({ error: 'insufficient_cash' }, { status: 422 }) : result(order))
  })
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => view.confirm().click())
    assert.equal(view.confirm().textContent, 'Retry same order')
    assert.match(view.dialog()!.textContent!, /same order.*original reference/i)
    assert.match(view.dialog()!.textContent!, /not enough available cash/i)
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 3)
    assert.deepEqual(view.sent.map(request => request.order), Array(3).fill(view.sent[0].order))
  } finally { await view.close() }
})

for (const [code, status, reason] of [
  ['duplicate_order', 409, /conflicts with a previous submission/i],
  ['unsupported_asset', 422, /common stocks only/i],
] as const) {
  test(`${code} does not offer to edit the order terms`, async t => {
    const view = await mount(t, () => Promise.resolve(Response.json({ error: code }, { status })))
    try {
      await view.prepare()
      await act(async () => view.confirm().click())
      assert.equal(view.confirm().textContent, 'Retry same order')
      assert.match(view.dialog()!.textContent!, reason)
      assert.equal(view.sent.length, 1)
    } finally { await view.close() }
  })
}

test('switching accounts while correcting an order clears the previous rejection and its draft', async t => {
  const view = await mount(t, () => Promise.resolve(Response.json({ error: 'insufficient_cash' }, { status: 422 })))
  const quantity = view.container.querySelector<HTMLInputElement>('#stock-quantity')!
  try {
    await setTradeInput(quantity, '321')
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => view.confirm().click())
    assert.match(view.container.querySelector('.stock-trade-card')!.textContent!, /not enough available cash/i)
    await act(async () => saveAuthSession({ ...accountA, accessToken: 'rotated-token' }))
    assert.equal(quantity.value, '321')
    await act(async () => saveAuthSession(accountB))
    assert.equal(quantity.value, '10')
    assert.doesNotMatch(view.container.querySelector('.stock-trade-card')!.textContent!, /not enough available cash/i)
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

test('a late response from account A cannot close or update account B confirmation', async t => {
  const releases: Array<() => void> = []
  const view = await mount(t, request => new Promise(resolve => releases.push(() => resolve(result(request.order, request.authorization.endsWith('-a') ? 123 : 456)))))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 1)
    await act(async () => saveAuthSession(accountB))
    assert.equal(view.sent[0].signal.aborted, true)
    assert.equal(Boolean(view.dialog()), false)
    await view.prepare()
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 2)
    assert.equal(view.sent[1].authorization, 'Bearer test-token-b')
    await act(async () => releases[0]())
    assert.ok(view.dialog())
    assert.equal(view.confirm().disabled, true)
    assert.doesNotMatch(view.container.querySelector('.stock-cash-row')!.textContent!, /123/)
    await act(async () => releases[1]())
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.querySelector('.stock-cash-row')!.textContent!, /456/)
  } finally { await view.close() }
})

test('token rotation after the trade commits retains the original request until its response arrives', async t => {
  let release: (() => void) | undefined
  const view = await mount(t, request => new Promise(resolve => { release = () => resolve(result(request.order)) }))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => saveAuthSession({ ...accountA, accessToken: 'rotated-token' }))
    assert.ok(view.dialog())
    assert.equal(view.sent[0].signal.aborted, false)
    assert.equal(view.confirm().disabled, true)
    assert.doesNotMatch(view.dialog()!.textContent!, /may already have executed/i)
    await view.prepare()
    assert.equal(view.sent.length, 1)
    await act(async () => release!())
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.textContent!, /executed successfully/)
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

for (const [code, message] of [
  ['insufficient_cash', /not enough available cash/i],
  ['limit_not_reached', /does not meet your limit price/i],
] as const) {
  for (const notify of [true, false]) {
    test(`${code} stays definitive after same-account rotation ${notify ? 'with' : 'without'} a session event`, async t => {
      let release: (() => void) | undefined
      let attempts = 0
      const view = await mount(t, request => ++attempts === 1
        ? new Promise(resolve => { release = () => resolve(Response.json({ error: code }, { status: 422 })) })
        : Promise.resolve(result(request.order)))
      try {
        await view.prepare()
        await act(async () => view.confirm().click())
        const rotated = { ...accountA, accessToken: 'rotated-token' }
        if (notify) await act(async () => saveAuthSession(rotated))
        else window.localStorage.setItem(authStorageKey, JSON.stringify(rotated))
        await act(async () => release!())
        assert.ok(view.dialog())
        assert.match(view.dialog()!.textContent!, message)
        assert.doesNotMatch(view.container.textContent!, /may already have executed|executed successfully/i)
        assert.equal(view.confirm().disabled, false)
        await act(async () => saveAuthSession({ ...rotated, accessToken: 'rotated-again' }))
        assert.match(view.dialog()!.textContent!, message)
        assert.doesNotMatch(view.dialog()!.textContent!, /may already have executed/i)
        assert.equal(view.confirm().textContent, 'Edit order')
        await act(async () => view.confirm().click())
        assert.equal(view.dialog(), null)
        assert.match(view.container.querySelector('.stock-trade-card')!.textContent!, message)
        assert.equal(view.sent.length, 1)
        await setTradeInput(view.container.querySelector<HTMLInputElement>('#stock-quantity')!, '2')
        await view.prepare()
        await act(async () => view.confirm().click())
        assert.equal(view.sent.length, 2)
        assert.notEqual(view.sent[1].order.orderId, view.sent[0].order.orderId)
        assert.equal(view.sent[1].order.quantity, '2')
        assert.equal(view.sent[1].authorization, 'Bearer rotated-again')
      } finally { await view.close() }
    })
  }
}

test('a definitive rejection can be dismissed after rotation without an uncertain-order warning', async t => {
  const view = await mount(t, () => Promise.resolve(Response.json({ error: 'insufficient_cash' }, { status: 422 })))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => saveAuthSession({ ...accountA, accessToken: 'rotated-token' }))
    await act(async () => view.container.querySelector<HTMLButtonElement>('.stock-secondary-button')!.click())
    await view.prepare()
    assert.doesNotMatch(view.dialog()!.textContent!, /may already have executed/i)
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

test('the local authorization guard cancels an unsubmitted order without claiming uncertain execution', async t => {
  const view = await mount(t)
  const executeTrade = tradingApi.executeTrade
  t.mock.method(tradingApi, 'executeTrade', (...args: Parameters<typeof tradingApi.executeTrade>) => {
    window.localStorage.setItem(authStorageKey, JSON.stringify({ ...accountA, accessToken: 'rotated-token' }))
    return executeTrade(...args)
  })
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    assert.equal(view.sent.length, 0)
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.textContent!, /session.*changed.*prepare/i)
    assert.doesNotMatch(view.container.textContent!, /may already have executed/i)
  } finally { await view.close() }
})

for (const lostResponse of [false, true]) {
  test(`a retry stopped before fetching ${lostResponse ? 'preserves an earlier lost outcome' : 'keeps an earlier rejection definitive'}`, async t => {
    const view = await mount(t, () => lostResponse ? Promise.reject(new Error('response lost'))
      : Promise.resolve(Response.json({ error: 'concurrency_conflict' }, { status: 409 })))
    try {
      await view.prepare()
      await act(async () => view.confirm().click())
      const executeTrade = tradingApi.executeTrade
      t.mock.method(tradingApi, 'executeTrade', (...args: Parameters<typeof tradingApi.executeTrade>) => {
        window.localStorage.setItem(authStorageKey, JSON.stringify(accountB))
        return executeTrade(...args)
      })
      await act(async () => view.confirm().click())
      assert.equal(view.sent.length, 1)
      assert.equal(Boolean(view.dialog()), false)
      if (lostResponse) assert.match(view.container.textContent!, /may already have executed/i)
      else assert.doesNotMatch(view.container.textContent!, /may already have executed/i)
    } finally { await view.close() }
  })
}

test('a lost committed response can be retried after token rotation using the same order ID and terms', async t => {
  let rejectFirst: (() => void) | undefined
  let executions = 0
  const committed = new Set<string>()
  const view = await mount(t, request => {
    if (!committed.has(request.order.orderId)) { committed.add(request.order.orderId); executions++ }
    if (request.authorization === 'Bearer test-token-a') return new Promise((_, reject) => { rejectFirst = () => reject(new Error('response lost')) })
    return Promise.resolve(result(request.order))
  })
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => saveAuthSession({ ...accountA, accessToken: 'rotated-token' }))
    await act(async () => rejectFirst!())
    assert.ok(view.dialog())
    assert.equal(view.confirm().disabled, false)
    assert.match(view.dialog()!.textContent!, /same order.*original reference/i)
    await act(async () => { view.confirm().click(); view.confirm().click() })
    assert.equal(view.sent.length, 2)
    assert.deepEqual(view.sent[1].order, view.sent[0].order)
    assert.equal(view.sent[1].authorization, 'Bearer rotated-token')
    assert.equal(executions, 1)
    assert.equal(Boolean(view.dialog()), false)
  } finally { await view.close() }
})

test('confirmation preserves a submitted order when the rotated session event has not arrived yet', async t => {
  let attempts = 0
  const view = await mount(t, request => ++attempts === 1
    ? Promise.reject(new Error('response lost')) : Promise.resolve(result(request.order)))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    window.localStorage.setItem(authStorageKey, JSON.stringify({ ...accountA, accessToken: 'rotated-token' }))
    await act(async () => view.confirm().click())
    assert.ok(view.dialog())
    assert.equal(view.sent.length, 1)
    await act(async () => view.confirm().click())
    assert.deepEqual(view.sent[1].order, view.sent[0].order)
    assert.equal(view.sent[1].authorization, 'Bearer rotated-token')
  } finally { await view.close() }
})

test('changing accounts after submission warns that the original trade may already have executed', async t => {
  let release: (() => void) | undefined
  const view = await mount(t, request => new Promise(resolve => { release = () => resolve(result(request.order)) }))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => saveAuthSession(accountB))
    assert.equal(Boolean(view.dialog()), false)
    assert.match(view.container.textContent!, /may already have executed.*transactions.*another order/i)
    assert.doesNotMatch(view.container.textContent!, /prepare your order again/i)
    await act(async () => release!())
    assert.doesNotMatch(view.container.textContent!, /executed successfully/)
  } finally { await view.close() }
})

test('dismissing an uncertain submitted order keeps the warning when preparing a different order', async t => {
  const view = await mount(t, () => Promise.reject(new Error('response lost')))
  try {
    await view.prepare()
    await act(async () => view.confirm().click())
    await act(async () => saveAuthSession({ ...accountA, accessToken: 'rotated-token' }))
    await act(async () => view.container.querySelector<HTMLButtonElement>('.stock-secondary-button')!.click())
    assert.match(view.container.textContent!, /may already have executed.*transactions.*another order/i)
    await view.prepare()
    assert.match(view.dialog()!.textContent!, /may already have executed.*transactions.*another order/i)
    assert.equal(view.sent.length, 1)
  } finally { await view.close() }
})

test('session expiry closes the confirmation while the page stays open', async t => {
  let now = Date.parse('2026-10-04T12:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const timers = new Map<number, () => void>()
  let timerId = 0
  t.mock.method(window, 'setTimeout', (callback: () => void) => { timers.set(++timerId, callback); return timerId })
  t.mock.method(window, 'clearTimeout', (id: number) => { timers.delete(id) })
  const view = await mount(t)
  try {
    await act(async () => saveAuthSession({ ...accountA, expiresAtUtc: new Date(now + 5000).toISOString() }))
    await view.prepare()
    assert.ok(view.dialog())
    now += 5000
    await act(async () => { for (const callback of [...timers.values()]) callback() })
    assert.equal(Boolean(view.dialog()), false)
    assert.equal(view.sent.length, 0)
    assert.equal(view.container.querySelector<HTMLButtonElement>('.stock-trade-submit')!.disabled, true)
  } finally { await view.close() }
})

test('unmount aborts an order request and ignores its late response', async t => {
  let release: (() => void) | undefined
  const view = await mount(t, request => new Promise(resolve => { release = () => resolve(result(request.order)) }))
  await view.prepare()
  await act(async () => view.confirm().click())
  await view.close()
  assert.equal(view.sent[0].signal.aborted, true)
  await act(async () => release!())
})
