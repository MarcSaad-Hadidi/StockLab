import assert from 'node:assert/strict'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { profileApi, ProfileApiError } from '../src/api/profileApi.ts'
import { preferencesApi } from '../src/api/preferencesApi.ts'
import { preferencesChangedKey } from '../src/preferences/preferencesContext.ts'
import { portfolioApi } from '../src/api/portfolioApi.ts'
import { saveAuthSession, getAuthSession, clearAuthSession, authStorageKey } from '../src/auth/authStorage.ts'
import { useProfileData } from '../src/profile/useProfileData.ts'

registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('.css')) return { format: 'module', shortCircuit: true, source: 'export default {}' }
  if (url.includes('/node_modules/') && (url.endsWith('.js') || url.endsWith('.cjs')) && context.format !== 'module')
    return { format: 'commonjs', shortCircuit: true, source: readFileSync(fileURLToPath(url), 'utf8') }
  return nextLoad(url, context)
} })
const dom = new JSDOM('', { url: 'http://localhost/profile/' })
Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { i18n, setLanguage } = await import('../src/i18n/i18n.ts')
await i18n.changeLanguage('en')

const user = { id: 'd4fd8828-1a30-46f7-86c0-8cbbfa644f66', displayName: 'Samira Martin', email: 'samira@example.com' }
const session = { accessToken: 'signed-token', tokenType: 'Bearer' as const, expiresAtUtc: '2099-01-01T00:00:00Z', user }
const profile = { ...user, preferredLanguage: 'en' as const, createdAtUtc: '2026-09-24T23:40:00Z', updatedAtUtc: '2026-09-25T00:15:00Z' }
const capital = { cashBalance: '20000', initialCapital: '25000', investedValue: '5000', totalValue: '25000', currency: 'CAD', positions: [] }
async function mount(component: React.ReactElement) {
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(async () => root.render(component))
  return { container, async close() { await act(async () => root.unmount()); container.remove() } }
}
function seed() { window.localStorage.clear(); saveAuthSession(session) }

for (const language of ['en', 'fr'] as const) {
  test(`Profile updates linked field errors and blocks both save paths in ${language}`, async t => {
    seed()
    await setLanguage(language)
    t.mock.method(profileApi, 'getProfile', async () => profile)
    t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
    const put = t.mock.method(profileApi, 'updateProfile', async request => ({ ...profile, ...request }))
    const { default: Page } = await import('../src/profile/ProfilePage.tsx')
    const view = await mount(React.createElement(Page))
    try {
      await act(async () => view.container.querySelector<HTMLButtonElement>('.summary-primary')!.click())
      const form = view.container.querySelector<HTMLFormElement>('#profile-form')!
      const name = form.querySelector<HTMLInputElement>('input[type="text"]')!
      const email = form.querySelector<HTMLInputElement>('input[type="email"]')!
      const save = [...view.container.querySelectorAll<HTMLButtonElement>('#profile-form button[type="submit"], button[form="profile-form"]')]
      assert.equal(save.length, 2)
      const change = (input: HTMLInputElement, value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
        input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
      const fieldMessage = (input: HTMLInputElement) => {
        const id = input.getAttribute('aria-describedby')
        const message = document.getElementById(id ?? '')
        assert.ok(message)
        assert.ok(input.closest('.profile-info-row')?.contains(message))
        assert.equal(input.getAttribute('aria-invalid'), 'true')
        return message.textContent
      }
      const assertBlocked = async () => {
        assert.ok(save.every(button => button.disabled))
        await act(async () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })))
        assert.equal(put.mock.callCount(), 0)
      }
      const fullNameRequired = language === 'en' ? 'Enter your full name.' : 'Saisissez votre nom complet.'
      const emailRequired = language === 'en' ? 'Enter your email address.' : 'Saisissez votre adresse e-mail.'
      const emailInvalid = language === 'en' ? 'Enter a valid email address.' : 'Saisissez une adresse e-mail valide.'

      assert.ok(save.every(button => !button.disabled))
      await change(name, '   ')
      assert.equal(fieldMessage(name), fullNameRequired)
      await assertBlocked()

      await change(email, 'samira@@example.com')
      assert.equal(fieldMessage(email), emailInvalid)
      await change(name, 'Samira Dupont')
      assert.equal(name.getAttribute('aria-invalid'), 'false')
      assert.equal(name.hasAttribute('aria-describedby'), false)
      assert.doesNotMatch(form.textContent!, new RegExp(fullNameRequired))
      await assertBlocked()

      await change(email, 'samira@-example.com')
      assert.equal(fieldMessage(email), emailInvalid)
      await assertBlocked()
      await change(email, '')
      assert.equal(fieldMessage(email), emailRequired)
      await assertBlocked()

      await change(email, 'samira+profile@sub.example.com')
      assert.equal(email.getAttribute('aria-invalid'), 'false')
      assert.equal(email.hasAttribute('aria-describedby'), false)
      assert.ok(save.every(button => !button.disabled))
      await act(async () => save[0].click())
      assert.equal(put.mock.callCount(), 1)
      assert.equal(getAuthSession()?.user.email, 'samira+profile@sub.example.com')
    } finally { await view.close(); await setLanguage('en') }
  })
}

test('Profile blocks the global language selector while identity fields are being edited', async t => {
  seed(); await setLanguage('en')
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    await act(async () => view.container.querySelector<HTMLButtonElement>('.row-edit-button:not(:disabled)')!.click())
    assert.ok(view.container.querySelector('input[type="text"]'), 'the profile draft is open')
    assert.equal(view.container.querySelector<HTMLButtonElement>('aside button[title="Français"]')!.disabled, true)
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.disabled, true)
  } finally { await view.close() }
})

test('an in-flight global language save blocks competing Profile actions until the saved preference is loaded', async t => {
  seed(); await setLanguage('en')
  let persisted = profile
  t.mock.method(profileApi, 'getProfile', async () => persisted)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let finish!: () => void
  t.mock.method(profileApi, 'updateLanguage', () => new Promise(resolve => { finish = () => { persisted = { ...profile, preferredLanguage: 'fr' } as typeof profile; resolve(persisted) } }))
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    await act(async () => view.container.querySelector<HTMLButtonElement>('aside button[title="Français"]')!.click())
    assert.equal(view.container.querySelector<HTMLButtonElement>('.row-edit-button')!.disabled, true)
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.disabled, true)
    await act(async () => finish())
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.value, 'fr')
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.disabled, false)
  } finally { await view.close(); await setLanguage('en') }
})

for (const delayed of [false, true]) test(`loading Profile cannot overwrite a manual locale ${delayed ? 'chosen during the request' : 'chosen before navigation'}`, async t => {
  seed(); await setLanguage(delayed ? 'en' : 'fr')
  let finish!: (value: typeof profile) => void
  t.mock.method(profileApi, 'getProfile', () => delayed ? new Promise(resolve => { finish = resolve }) : Promise.resolve(profile))
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let state!: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    if (delayed) await act(async () => { await setLanguage('fr'); finish(profile) })
    assert.equal(i18n.language, 'fr')
    assert.equal(state.profile?.preferredLanguage, 'en', 'loading still reports the actual stored account preference')
  } finally { await view.close(); await setLanguage('en') }
})

test('an older Profile language save cannot reapply its locale after a newer manual choice', async t => {
  seed(); await setLanguage('en')
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let finish!: (value: object) => void
  t.mock.method(profileApi, 'updateLanguage', () => new Promise(resolve => { finish = resolve }))
  let state!: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    let pending!: Promise<boolean>
    await act(async () => { pending = state.saveLanguage('fr') })
    await act(async () => setLanguage('en'))
    await act(async () => { finish({ ...profile, preferredLanguage: 'fr' }); assert.equal(await pending, true) })
    assert.equal(i18n.language, 'en')
    assert.equal(getAuthSession()?.user.preferredLanguage, 'fr')
  } finally { await view.close() }
})

test('Profile language selection uses the persisted response and translates the interface without a reload', async (t) => {
  seed()
  await i18n.changeLanguage('en')
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let finish!: (value: object) => void
  let requested = ''
  t.mock.method(profileApi, 'updateLanguage', language => { requested = language; return new Promise(resolve => { finish = resolve }) })
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    const select = view.container.querySelector<HTMLSelectElement>('#profile-language')
    assert.ok(select)
    await act(async () => { select.value = 'fr'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    assert.equal(requested, 'fr')
    assert.equal(select.disabled, true)
    assert.equal(i18n.language, 'en', 'a pending response is not a persisted preference')
    await act(async () => { finish({ ...profile, preferredLanguage: 'fr' }) })
    assert.equal(i18n.language, 'fr')
    assert.equal(window.localStorage.getItem('stocklab-language'), 'fr')
    assert.equal(getAuthSession()?.user.preferredLanguage, 'fr')
    assert.match(view.container.textContent!, /Votre langue de préférence a été enregistrée/)
  } finally { await view.close(); await i18n.changeLanguage('en') }
})

test('a rejected language save preserves the old preference and exposes an error instead of success', async (t) => {
  seed()
  await i18n.changeLanguage('en')
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  t.mock.method(profileApi, 'updateLanguage', async () => { throw new ProfileApiError(409, 'profile_update_conflict') })
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    const select = view.container.querySelector<HTMLSelectElement>('#profile-language')
    assert.ok(select)
    await act(async () => { select.value = 'fr'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    assert.equal(select.value, 'en')
    assert.equal(i18n.language, 'en')
    assert.ok(view.container.querySelector('[data-language-feedback][role="alert"]'))
    assert.doesNotMatch(view.container.textContent!, /preferred language has been saved/)
  } finally { await view.close() }
})

test('a late language response cannot change a replacement account or its interface language', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let finish!: (value: typeof profile) => void
  t.mock.method(profileApi, 'updateLanguage', () => new Promise(resolve => { finish = resolve }))
  let state!: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    let pending!: Promise<boolean>
    await act(async () => { pending = state.saveLanguage('fr') })
    await act(async () => { saveAuthSession({ ...session, user: { ...user, id: 'other-user' } }) })
    await act(async () => { finish({ ...profile, preferredLanguage: 'fr' }); assert.equal(await pending, false) })
    assert.equal(getAuthSession()?.user.id, 'other-user')
    assert.equal(i18n.language, 'en')
  } finally { await view.close() }
})

test('a session refresh that closes the password dialog restores the language selector', async (t) => {
  seed()
  let persisted = profile
  t.mock.method(profileApi, 'getProfile', async () => persisted)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    const password = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === 'Change Password')!
    await act(async () => password.click())
    assert.ok(view.container.querySelector('[role="dialog"]'))
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.disabled, true)
    persisted = { ...profile, displayName: 'Updated Elsewhere' }
    await act(async () => {
      saveAuthSession({ ...session, user: persisted })
      window.dispatchEvent(new dom.window.StorageEvent('storage', { key: authStorageKey }))
    })
    assert.equal(view.container.querySelector('[role="dialog"]'), null)
    assert.equal(view.container.querySelector('h1')!.textContent, persisted.displayName)
    assert.equal(view.container.querySelector<HTMLSelectElement>('#profile-language')!.disabled, false)
  } finally { await view.close() }
})

test('a language save confirmation does not follow a replacement account', async (t) => {
  seed()
  let persisted = profile
  t.mock.method(profileApi, 'getProfile', async () => persisted)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  t.mock.method(profileApi, 'updateLanguage', async language => {
    persisted = { ...profile, preferredLanguage: language }
    return persisted
  })
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    const select = view.container.querySelector<HTMLSelectElement>('#profile-language')!
    await act(async () => { select.value = 'fr'; select.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    assert.match(view.container.textContent!, /Votre langue de préférence a été enregistrée/)
    persisted = { ...persisted, id: '91f8d5fd-cb7d-4852-b3a5-4c0c8d440a8c', displayName: 'Another Account' }
    await act(async () => {
      saveAuthSession({ ...session, user: persisted })
      window.dispatchEvent(new dom.window.StorageEvent('storage', { key: authStorageKey }))
    })
    assert.equal(view.container.querySelector('h1')!.textContent, 'Another Account')
    assert.doesNotMatch(view.container.textContent!, /Votre langue de préférence a été enregistrée/)
  } finally { await view.close(); await i18n.changeLanguage('en') }
})

test('Profile renders the server account and actual capital without manufactured account details', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    assert.match(view.container.textContent!, /Samira Martin/)
    assert.match(view.container.textContent!, /samira@example.com/)
    assert.match(view.container.textContent!, /CA\$25,000\.00/)
    assert.doesNotMatch(view.container.textContent!, /Alex Johnson|123-4567|3 Active|Verified Account|Preview mode/)
    assert.ok((view.container.querySelector('[aria-label="Edit Phone Number"]') as HTMLButtonElement).disabled)
  } finally { await view.close() }
})

for (const [language, label, active, loading, unavailable] of [
  ['en', 'Account Status', 'Active', 'Loading…', 'Unavailable'],
  ['fr', 'Statut du compte', 'Actif', 'Chargement…', 'Indisponible'],
] as const) {
  test(`Profile shows the loading, unavailable and confirmed account status in ${language}`, async t => {
    seed()
    await setLanguage(language)
    let fail!: (error: ProfileApiError) => void
    t.mock.method(profileApi, 'getProfile', () => new Promise<Awaited<ReturnType<typeof profileApi.getProfile>>>((_, reject) => { fail = reject }))
    t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
    const { default: Page } = await import('../src/profile/ProfilePage.tsx')
    const view = await mount(React.createElement(Page))
    const status = () => [...view.container.querySelectorAll('.summary-details > div')]
      .find(row => row.firstElementChild?.textContent === label)?.querySelector('strong')
    const assertStatus = (text: string, highlighted = false) => {
      assert.equal(status()?.textContent, text)
      assert.equal(status()?.classList.contains('status-active'), highlighted)
    }
    try {
      assertStatus(loading)
      await act(async () => fail(new ProfileApiError(500, 'server_error')))
      assertStatus(unavailable)
      assert.ok(view.container.querySelector('.profile-content > [role="alert"]'))

      t.mock.method(profileApi, 'getProfile', async () => ({ ...profile, preferredLanguage: language }))
      await act(async () => view.container.querySelector<HTMLButtonElement>('.profile-content > [role="alert"] button')!.click())
      assertStatus(unavailable)

      t.mock.method(profileApi, 'getProfile', async () => ({ ...profile, preferredLanguage: language, accountStatus: 'active' as const }))
      await act(async () => {
        saveAuthSession({ ...session, accessToken: 'fresh-token', user: { ...session.user, preferredLanguage: language } })
      })
      assertStatus(active, true)
    } finally { await view.close(); await setLanguage('en') }
  })
}

test('successful edits use the server result and survive a new page load', async (t) => {
  seed()
  let persisted = profile
  t.mock.method(profileApi, 'getProfile', async () => persisted)
  t.mock.method(profileApi, 'updateProfile', async (request) => { persisted = { ...profile, ...request, displayName: request.displayName.trim() }; return persisted })
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let state: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  let view = await mount(React.createElement(Probe))
  try {
    await act(async () => { assert.equal(await state.save({ displayName: ' New Name ', email: 'new@example.com' }), true) })
    assert.equal(state!.profile?.displayName, 'New Name')
    assert.equal(getAuthSession()?.user.displayName, 'New Name')
    assert.equal(getAuthSession()?.accessToken, session.accessToken)
  } finally { await view.close() }
  view = await mount(React.createElement(Probe))
  try { assert.equal(state!.profile?.displayName, 'New Name'); assert.equal(state!.profile?.email, 'new@example.com') }
  finally { await view.close() }
})

test('failed saves keep the existing profile and session and do not report success', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => { throw new Error('offline') })
  t.mock.method(profileApi, 'updateProfile', async () => { throw new ProfileApiError(409, 'email_already_registered') })
  let state: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    assert.equal(state!.profile?.displayName, user.displayName)
    assert.equal(state!.capital, null)
    await act(async () => { assert.equal(await state.save({ displayName: 'Other Name', email: 'taken@example.com' }), false) })
    assert.equal(state!.saveError, 'email_already_registered')
    assert.equal(state!.profile?.email, user.email)
    assert.equal(getAuthSession()?.user.email, user.email)
  } finally { await view.close() }
})

test('a late save cannot restore a logged-out account or update another session', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let finish!: (value: typeof profile) => void
  t.mock.method(profileApi, 'updateProfile', () => new Promise<typeof profile>(resolve => { finish = resolve }))
  let state: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    let saving!: Promise<boolean>
    await act(async () => { saving = state.save({ displayName: 'Other Name', email: user.email }) })
    clearAuthSession()
    await act(async () => { finish({ ...profile, displayName: 'Other Name' }); assert.equal(await saving, false) })
    assert.equal(getAuthSession(), null)
    assert.equal(state!.profile, null)
    assert.equal(state!.loadError, 'unauthorized')
  } finally { await view.close() }
})

test('anonymous profile loads display a sign-in state and never show the example identity', async () => {
  window.localStorage.clear()
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  try {
    assert.match(view.container.textContent!, /sign in/i)
    assert.doesNotMatch(view.container.textContent!, /Alex Johnson|alex.johnson@example.com/)
    assert.ok(view.container.querySelector('a[href="/login"]'))
  } finally { await view.close() }
})

test('the visible edit form sends changes and only confirms server success', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  const requests: unknown[] = []
  let fail = true
  t.mock.method(profileApi, 'updateProfile', async (request) => {
    requests.push(request)
    if (fail) throw new ProfileApiError(409, 'email_already_registered')
    return { ...profile, ...request, displayName: request.displayName.trim() }
  })
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(Page))
  const inputValue = (label: string, value: string) => {
    const input = view.container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  }
  try {
    const edit = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === 'Edit Profile')!
    await act(async () => edit.click())
    assert.equal(requests.length, 0, 'opening the editor must not save the profile')
    await act(async () => { inputValue('Full Name', ' New Name '); inputValue('Email Address', 'new@example.com') })
    const form = view.container.querySelector('#profile-form')!
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })) })
    assert.deepEqual(requests[0], { displayName: ' New Name ', email: 'new@example.com' })
    assert.match(view.container.querySelector('[role="alert"]')!.textContent!, /already used/)
    assert.equal(view.container.querySelector('input[aria-label="Email Address"]')!.getAttribute('aria-invalid'), 'true')
    assert.doesNotMatch(view.container.textContent!, /Your profile has been saved/)
    assert.equal(view.container.querySelector('h1')!.textContent, user.displayName)
    fail = false
    await act(async () => { form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })) })
    assert.match(view.container.textContent!, /Your profile has been saved/)
    assert.equal(view.container.querySelector('h1')!.textContent, 'New Name')
    assert.equal(view.container.querySelector('.app-topbar-avatar')!.textContent, 'NN')
    assert.equal(view.container.querySelector('input[aria-label="Full Name"]'), null)
  } finally { await view.close() }
})

test('an unauthorized response clears the session and ignores a later portfolio response', async (t) => {
  seed()
  t.mock.method(profileApi, 'getProfile', async () => { throw new ProfileApiError(401, 'unauthorized') })
  let finish!: (value: typeof capital) => void
  t.mock.method(portfolioApi, 'getPortfolio', () => new Promise<typeof capital>(resolve => { finish = resolve }))
  let state: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    await act(async () => finish(capital))
    assert.equal(getAuthSession(), null)
    assert.equal(state!.profile, null)
    assert.equal(state!.capital, null)
    assert.equal(state!.loading, false)
    assert.equal(state!.loadError, 'unauthorized')
  } finally { await view.close() }
})

test('a late save failure cannot retain the previous account or invalidate the newly loaded account', async (t) => {
  seed()
  const other = { ...session, accessToken: 'another-token', user: { ...user, id: '91f8d5fd-cb7d-4852-b3a5-4c0c8d440a8c', displayName: 'Another Account', email: 'another@example.com' } }
  const otherProfile = { ...profile, ...other.user }
  const otherCapital = { ...capital, initialCapital: '50000', currency: 'USD' }
  let finishProfile!: (value: typeof profile) => void
  let finishCapital!: (value: typeof capital) => void
  t.mock.method(profileApi, 'getProfile', async () => getAuthSession()?.accessToken === other.accessToken
    ? new Promise<typeof profile>(resolve => { finishProfile = resolve }) : profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => getAuthSession()?.accessToken === other.accessToken
    ? new Promise<typeof capital>(resolve => { finishCapital = resolve }) : capital)
  let reject!: (error: Error) => void
  t.mock.method(profileApi, 'updateProfile', () => new Promise<typeof profile>((_, fail) => { reject = fail }))
  let state: ReturnType<typeof useProfileData>
  function Probe() { state = useProfileData(); return null }
  const view = await mount(React.createElement(Probe))
  try {
    let saving!: Promise<boolean>
    await act(async () => { saving = state.save({ displayName: 'New Name', email: user.email }) })
    await act(async () => saveAuthSession(other))
    assert.equal(state!.profile, null)
    assert.equal(state!.capital, null)
    assert.equal(state!.loading, true)
    await act(async () => { finishProfile(otherProfile); finishCapital(otherCapital) })
    await act(async () => { reject(new ProfileApiError(401, 'unauthorized')); assert.equal(await saving, false) })
    assert.equal(getAuthSession()?.accessToken, other.accessToken)
    assert.deepEqual(state!.profile, otherProfile)
    assert.deepEqual(state!.capital, { initialCapital: '50000', currency: 'USD' })
    assert.equal(state!.loadError, null)
    assert.equal(state!.saving, false)
  } finally { await view.close() }
})

for (const trigger of ['storage', 'focus', 'save'] as const) {
  test(`same-account changes reload the profile on ${trigger} and discard the stale draft`, async (t) => {
    seed()
    let persisted = profile
    const get = t.mock.method(profileApi, 'getProfile', async () => persisted)
    const put = t.mock.method(profileApi, 'updateProfile', async (request) => ({ ...persisted, ...request }))
    t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
    const { default: Page } = await import('../src/profile/ProfilePage.tsx')
    const view = await mount(React.createElement(Page))
    try {
      const edit = Array.from(view.container.querySelectorAll('button')).find(button => button.textContent === 'Edit Profile')!
      await act(async () => edit.click())
      assert.ok(view.container.querySelector('input[aria-label="Full Name"]'))
      persisted = { ...profile, displayName: 'Updated Elsewhere', email: 'elsewhere@example.com' }
      saveAuthSession({ ...session, user: persisted })
      await act(async () => {
        if (trigger === 'storage') window.dispatchEvent(new dom.window.StorageEvent('storage', { key: authStorageKey }))
        else if (trigger === 'focus') window.dispatchEvent(new dom.window.Event('focus'))
        else view.container.querySelector('#profile-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
      })
      assert.match(view.container.textContent!, /elsewhere@example.com/)
      assert.equal(view.container.querySelector('[role="alert"]'), null)
      assert.equal(put.mock.callCount(), 0)
      assert.equal(view.container.querySelector('h1')!.textContent, persisted.displayName)
      assert.equal(view.container.querySelector('input[aria-label="Full Name"]'), null)
      const count = get.mock.callCount()
      await act(async () => window.dispatchEvent(new dom.window.Event('focus')))
      assert.equal(get.mock.callCount(), count, 'unchanged identity must not reload')
    } finally { await view.close() }
  })
}

for (const code of ['email_already_registered', 'validation_error', 'offline'] as const) {
  test(`${code} errors follow the edited fields and do not survive cancel and reopen`, async (t) => {
    seed()
    t.mock.method(profileApi, 'getProfile', async () => profile)
    t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
    const put = t.mock.method(profileApi, 'updateProfile', async () => {
      throw new ProfileApiError(code === 'validation_error' ? 400 : 409, code,
        code === 'validation_error' ? { DisplayName: ['invalid name'], Email: ['invalid email'] } : {})
    })
    const { default: Page } = await import('../src/profile/ProfilePage.tsx')
    const view = await mount(React.createElement(Page))
    const button = (label: string) => Array.from(view.container.querySelectorAll('button')).find(item => item.textContent === label)!
    const input = (label: string) => view.container.querySelector(`input[aria-label="${label}"]`) as HTMLInputElement
    const change = (label: string, value: string) => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input(label), value)
      input(label).dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    }
    const submit = () => view.container.querySelector('#profile-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }))
    try {
      await act(async () => button('Edit Profile').click())
      await act(async () => submit())
      assert.ok(view.container.querySelector('[role="alert"]'))
      await act(async () => change('Full Name', 'Corrected Name'))
      assert.equal(input('Full Name').getAttribute('aria-invalid'), 'false')
      if (code !== 'offline') {
        assert.ok(view.container.querySelector('[role="alert"]'), 'errors on the untouched email remain visible')
        assert.equal(input('Email Address').getAttribute('aria-invalid'), 'true')
      }
      await act(async () => change('Email Address', 'corrected@example.com'))
      assert.equal(view.container.querySelector('[role="alert"]'), null)
      assert.equal(input('Email Address').getAttribute('aria-invalid'), 'false')
      assert.equal(put.mock.callCount(), 1, 'editing must not submit')
      await act(async () => view.container.querySelector<HTMLButtonElement>('[aria-label="Edit Full Name"]')!.click())
      assert.equal(input('Full Name').value, 'Corrected Name', 'row edit buttons must not reset the active draft')
      await act(async () => submit())
      assert.ok(view.container.querySelector('[role="alert"]'))
      await act(async () => button('Cancel').click())
      await act(async () => button('Edit Profile').click())
      assert.equal(view.container.querySelector('[role="alert"]'), null)
      assert.equal(input('Full Name').getAttribute('aria-invalid'), 'false')
      assert.equal(input('Email Address').getAttribute('aria-invalid'), 'false')
      assert.equal(input('Full Name').value, user.displayName)
      assert.equal(input('Email Address').value, user.email)
      assert.equal(getAuthSession()?.user.email, user.email)
      assert.doesNotMatch(view.container.textContent!, /Your profile has been saved/)
    } finally { await view.close() }
  })
}

for (const trigger of ['storage', 'focus', 'save'] as const) {
  test(`a same-account token rotation reloads on ${trigger} using the current credentials`, async (t) => {
    seed()
    const tokens: (string | undefined)[] = []
    t.mock.method(profileApi, 'getProfile', async () => { tokens.push(getAuthSession()?.accessToken); return profile })
    t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
    const put = t.mock.method(profileApi, 'updateProfile', async request => ({ ...profile, ...request }))
    let state: ReturnType<typeof useProfileData>
    function Probe() { state = useProfileData(); return null }
    const view = await mount(React.createElement(Probe))
    try {
      saveAuthSession({ ...session, accessToken: 'rotated-token' })
      await act(async () => {
        if (trigger === 'storage') window.dispatchEvent(new dom.window.StorageEvent('storage', { key: authStorageKey }))
        else if (trigger === 'focus') window.dispatchEvent(new dom.window.Event('focus'))
        else assert.equal(await state.save({ displayName: 'Stale Draft', email: user.email }), false)
      })
      assert.deepEqual(tokens, [session.accessToken, 'rotated-token'])
      assert.equal(state!.loadError, null)
      assert.equal(state!.loading, false)
      assert.equal(state!.profile?.id, user.id)
      assert.equal(state!.capital?.currency, 'CAD')
      assert.equal(put.mock.callCount(), 0)
      await act(async () => { assert.equal(await state.save({ displayName: 'Fresh Draft', email: user.email }), true) })
      assert.equal(state!.profile?.displayName, 'Fresh Draft')
      assert.equal(getAuthSession()?.accessToken, 'rotated-token')
    } finally { await view.close() }
  })
}

for (const operation of ['load', 'save'] as const) {
  for (const outcome of ['success', 'unauthorized'] as const) {
    test(`a late ${operation} ${outcome} cannot invalidate or overwrite a rotated token`, async (t) => {
      seed()
      let resolve!: (value: typeof profile) => void
      let reject!: (error: Error) => void
      const pending = new Promise<typeof profile>((ok, fail) => { resolve = ok; reject = fail })
      let calls = 0
      const tokens: (string | undefined)[] = []
      t.mock.method(profileApi, 'getProfile', async () => {
        tokens.push(getAuthSession()?.accessToken)
        if (operation === 'load' && calls++ === 0) return pending
        return profile
      })
      t.mock.method(profileApi, 'updateProfile', () => pending)
      t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
      let state: ReturnType<typeof useProfileData>
      function Probe() { state = useProfileData(); return null }
      const view = await mount(React.createElement(Probe))
      try {
        let saving: Promise<boolean> | undefined
        if (operation === 'save') await act(async () => { saving = state.save({ displayName: 'Old Token Result', email: user.email }) })
        saveAuthSession({ ...session, accessToken: 'rotated-token' })
        // No storage/focus notification: the response guard must detect the new login itself.
        await act(async () => {
          if (outcome === 'success') resolve({ ...profile, displayName: 'Old Token Result' })
          else reject(new ProfileApiError(401, 'unauthorized'))
          if (saving) assert.equal(await saving, false)
        })
        assert.deepEqual(tokens, [session.accessToken, 'rotated-token'])
        assert.equal(getAuthSession()?.accessToken, 'rotated-token')
        assert.equal(getAuthSession()?.user.displayName, user.displayName)
        assert.equal(state!.profile?.displayName, user.displayName)
        assert.equal(state!.loadError, null)
        assert.equal(state!.saveError, null)
        assert.equal(state!.loading, false)
        assert.equal(state!.saving, false)
      } finally { await view.close() }
    })
  }
}

test('profile preferences load, save, roll back on failure, and refresh after same-account tab changes', async t => {
  seed()
  await setLanguage('en')
  t.mock.method(profileApi, 'getProfile', async () => profile)
  t.mock.method(portfolioApi, 'getPortfolio', async () => capital)
  let remote = { userId: user.id, emailNotifications: false, tradeAlerts: false, marketingCommunications: false, darkMode: false }
  const get = t.mock.method(preferencesApi, 'get', async () => remote)
  let finish!: () => void
  t.mock.method(preferencesApi, 'update', (_token, id, patch) => {
    assert.equal(id, user.id)
    assert.deepEqual(patch, { darkMode: true })
    return new Promise(resolve => { finish = () => { remote = { ...remote, ...patch }; resolve(remote) } })
  })
  const { AccountPreferences } = await import('../src/preferences/AccountPreferences.tsx')
  const { default: Page } = await import('../src/profile/ProfilePage.tsx')
  const view = await mount(React.createElement(AccountPreferences, null, React.createElement(Page)))
  const switches = () => Array.from(view.container.querySelectorAll<HTMLInputElement>('input[role="switch"]'))
  try {
    assert.equal(switches().length, 4)
    assert.ok(switches().every(input => !input.disabled && !input.checked))
    await act(async () => switches()[3].click())
    assert.equal(document.documentElement.dataset.stocklabTheme, 'dark')
    assert.ok(switches().every(input => input.disabled))
    await act(async () => finish())
    assert.match(view.container.textContent!, /Preferences saved/)
    assert.ok(window.localStorage.getItem(preferencesChangedKey)?.startsWith(user.id + ':'))

    const priorCalls = get.mock.callCount()
    remote = { ...remote, darkMode: false, marketingCommunications: true }
    await act(async () => window.dispatchEvent(new dom.window.StorageEvent('storage',
      { key: preferencesChangedKey, newValue: 'different-account:1' })))
    assert.equal(get.mock.callCount(), priorCalls)
    assert.equal(switches()[3].checked, true)
    await act(async () => window.dispatchEvent(new dom.window.StorageEvent('storage',
      { key: preferencesChangedKey, newValue: user.id + ':2' })))
    assert.equal(document.documentElement.dataset.stocklabTheme, undefined)
    assert.equal(switches()[2].checked, true)

    t.mock.method(preferencesApi, 'update', async () => { throw new Error('offline') })
    await act(async () => switches()[3].click())
    assert.equal(switches()[3].checked, false)
    assert.equal(document.documentElement.dataset.stocklabTheme, undefined)
    assert.match(view.container.textContent!, /Could not confirm the change/)
  } finally { await view.close() }
})

test('switching accounts clears dark mode and ignores preferences from the old token', async t => {
  seed()
  let returnOld!: () => void
  const other = { ...user, id: 'second-account' }
  const values = { emailNotifications: false, tradeAlerts: false, marketingCommunications: false, darkMode: false }
  t.mock.method(preferencesApi, 'get', (_auth, userId) => userId === user.id
    ? new Promise(resolve => { returnOld = () => resolve({ userId, ...values, darkMode: true }) })
    : Promise.resolve({ userId, ...values }))
  const { AccountPreferences } = await import('../src/preferences/AccountPreferences.tsx')
  const view = await mount(React.createElement(AccountPreferences, null, React.createElement('div')))
  try {
    await act(async () => { saveAuthSession({ ...session, user: other, accessToken: 'another-token' }) })
    await act(async () => returnOld())
    assert.equal(document.documentElement.dataset.stocklabTheme, undefined)
  } finally { await view.close() }
})
