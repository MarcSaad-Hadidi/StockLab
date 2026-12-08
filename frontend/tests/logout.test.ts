import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act, StrictMode } from 'react'
import { getAuthSession, saveAuthSession, type AuthSession } from '../src/auth/authStorage.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/node_modules/') && (url.endsWith('.js') || url.endsWith('.cjs')) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })

const dom = new JSDOM('', { url: 'http://localhost/profile' })
const destinations: string[] = []
const location = {
  get pathname() { return dom.window.location.pathname },
  assign: (url: string) => destinations.push(url),
  replace: (url: string) => destinations.push(url),
}
const browser = new Proxy(dom.window, { get: (target, key) => key === 'location' ? location : Reflect.get(target, key, target) })
const session: AuthSession = {
  accessToken: 'original-token', tokenType: 'Bearer', expiresAtUtc: '2099-01-01T00:00:00Z',
  user: { id: 'a5d6311d-1863-4cb2-aac6-f0e78dad4753', displayName: 'Account A', email: 'a@example.test', preferredLanguage: 'en' },
}
const requests: Array<{ options?: RequestInit; settle: (result: number | 'offline') => void }> = []
const fetcher: typeof fetch = async (input, options) => {
  switch (input) {
    case '/api/auth/logout':
      return new Promise((resolve, reject) => {
        requests.push({ options, settle: result => {
          if (result === 'offline') reject(new TypeError('Failed to fetch'))
          else resolve(new Response(null, { status: result }))
        } })
      })
    case '/api/profile':
      return Response.json({ ...getAuthSession()?.user, createdAtUtc: '2026-09-24T00:00:00Z', updatedAtUtc: '2026-09-24T00:00:00Z' })
    case '/api/profile/preferences':
      return Response.json({ userId: getAuthSession()?.user.id, portfolioCurrency: 'USD',
        emailNotifications: false, tradeAlerts: false, marketingCommunications: false, darkMode: false })
    case '/api/portfolio':
      return Response.json({ cashBalance: '20000', initialCapital: '25000', investedValue: '5000', totalValue: '25000', currency: 'CAD', positions: [] })
    default: throw new Error(`Unexpected request to ${String(input)}`)
  }
}
Object.assign(globalThis, { React, window: browser, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true, fetch: fetcher })
const { createRoot } = await import('react-dom/client')
const { setLanguage } = await import('../src/i18n/i18n.ts')
const { RequireAuth } = await import('../src/auth/RequireAuth.tsx')
const { default: ProfilePage } = await import('../src/profile/ProfilePage.tsx')
const { MarketShell } = await import('../src/market/MarketShell.tsx')

beforeEach(async () => {
  dom.window.history.replaceState({}, '', '/profile')
  window.localStorage.clear()
  destinations.length = 0
  requests.length = 0
  await setLanguage('en')
  saveAuthSession(session)
})

async function mount(market = false) {
  if (market) dom.window.history.replaceState({}, '', '/market')
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const page = market ? React.createElement(MarketShell, { children: null })
    : React.createElement(RequireAuth, { children: React.createElement(ProfilePage) })
  await act(async () => root.render(React.createElement(StrictMode, null, page)))
  return {
    container,
    sidebar: () => container.querySelector<HTMLButtonElement>('aside nav button')!,
    profile: () => container.querySelector<HTMLButtonElement>('.summary-logout')!,
    close: async () => { await act(async () => root.unmount()); container.remove() },
  }
}

for (const [source, status] of [['sidebar', 204], ['profile', 401]] as const) {
  test(`the ${source} waits for logout ${status} before clearing the session and navigating`, async () => {
    const view = await mount()
    try {
      await act(async () => { view[source]().click(); view.sidebar().click(); view.profile().click() })
      assert.equal(requests.length, 1, 'the controls share the in-flight logout')
      assert.equal(requests[0].options?.method, 'POST')
      assert.equal(requests[0].options?.body, undefined)
      assert.equal(new Headers(requests[0].options?.headers).get('Authorization'), 'Bearer original-token')
      assert.equal(getAuthSession()?.accessToken, 'original-token')
      assert.deepEqual(destinations, [])
      assert.ok(view.sidebar().disabled && view.profile().disabled)
      assert.equal(view[source]().textContent, 'Signing out…')
      await act(async () => requests[0].settle(status))
      assert.equal(getAuthSession(), null)
      assert.deepEqual(destinations, ['/login'])
      assert.equal(view.container.textContent, '')
    } finally { await view.close() }
  })
}

for (const [language, source, response, feedback] of [
  ['en', 'sidebar', 503, 'We couldn’t confirm sign-out. Try again.'],
  ['fr', 'profile', 'offline', 'La déconnexion n’a pas pu être confirmée. Réessayez.'],
  ['en', 'profile', 200, 'We couldn’t confirm sign-out. Try again.'],
] as const) {
  test(`the ${source} offers a retry in ${language} after logout returns ${response}`, async () => {
    await setLanguage(language)
    const view = await mount()
    try {
      await act(async () => view[source]().click())
      assert.equal(getAuthSession()?.accessToken, 'original-token')
      assert.equal(view[source]().textContent, language === 'fr' ? 'Déconnexion…' : 'Signing out…')
      await act(async () => requests[0].settle(response))
      assert.equal(view.container.querySelector('[role="alert"]')?.textContent, feedback)
      assert.equal(getAuthSession()?.accessToken, 'original-token')
      assert.deepEqual(destinations, [])
      assert.ok(!view.sidebar().disabled && !view.profile().disabled)
      await act(async () => view[source]().click())
      assert.equal(view.container.querySelector('[role="alert"]')?.textContent, undefined)
      assert.equal(requests.length, 2)
      await act(async () => requests[1].settle(204))
      assert.equal(getAuthSession(), null)
      assert.deepEqual(destinations, ['/login'])
    } finally { await view.close() }
  })
}

for (const [change, status] of [['rotation', 204], ['replacement', 401], ['rotation', 503]] as const) {
  test(`a late logout ${status} preserves the session after token ${change}`, async () => {
    const view = await mount()
    try {
      await act(async () => view.profile().click())
      assert.equal(requests.length, 1)
      const user = change === 'rotation' ? session.user
        : { ...session.user, id: 'bfa190f5-c6c3-4b29-97fe-96d53bc84c4a', displayName: 'Account B', email: 'b@example.test' }
      await act(async () => saveAuthSession({ ...session, accessToken: 'replacement-token', user }))
      await act(async () => requests[0].settle(status))
      assert.equal(getAuthSession()?.accessToken, 'replacement-token')
      assert.equal(view.container.querySelector('h1')?.textContent, user.displayName)
      assert.equal(view.container.querySelector('[role="alert"]')?.textContent, undefined)
      assert.ok(!view.sidebar().disabled && !view.profile().disabled)
      assert.deepEqual(destinations, [])
    } finally { await view.close() }
  })
}

test('the public Market sidebar navigates after confirmed logout', async () => {
  const view = await mount(true)
  try {
    await act(async () => view.sidebar().click())
    assert.equal(getAuthSession()?.accessToken, 'original-token')
    assert.deepEqual(destinations, [])
    await act(async () => requests[0].settle(204))
    assert.equal(getAuthSession(), null)
    assert.deepEqual(destinations, ['/login'])
  } finally { await view.close() }
})
