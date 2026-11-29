import { useSyncExternalStore } from 'react'
import { authApi } from '../api/authApi'
import { routeFor } from '../navigation/routes'
import { clearAuthSession, getAuthSession } from './authStorage'
import { useAuthSession } from './useAuthUser'

type LogoutControl = 'sidebar' | 'profile'
type LogoutAttempt = { token: string; control: LogoutControl; status: 'pending' | 'failed' }

let attempt: LogoutAttempt | null = null
const listeners = new Set<() => void>()
const snapshot = () => attempt
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setAttempt(next: LogoutAttempt | null) {
  attempt = next
  listeners.forEach(listener => listener())
}

function redirectWithoutSession(redirectAfterLogout: boolean) {
  // Private pages already redirect through RequireAuth when storage changes.
  if (redirectAfterLogout && !getAuthSession()) window.location.replace(routeFor('login'))
}

async function requestLogout(control: LogoutControl, redirectAfterLogout: boolean) {
  const token = getAuthSession()?.accessToken
  if (!token) {
    redirectWithoutSession(redirectAfterLogout)
    return
  }
  if (attempt?.token === token && attempt.status === 'pending') return

  const pending: LogoutAttempt = { token, control, status: 'pending' }
  setAttempt(pending)
  try {
    await authApi.logout(token)
  } catch {
    if (attempt === pending) {
      setAttempt(getAuthSession()?.accessToken === token ? { ...pending, status: 'failed' } : null)
    }
    return
  }

  // Profile edits can rewrite the same session while a fresh login replaces its token.
  if (getAuthSession()?.accessToken === token) clearAuthSession()
  if (attempt === pending) setAttempt(null)
  redirectWithoutSession(redirectAfterLogout)
}

export function useLogout(control: LogoutControl, redirectAfterLogout = false) {
  const token = useAuthSession()?.accessToken
  const state = useSyncExternalStore(subscribe, snapshot, () => null)
  const current = state?.token === token ? state : null
  return {
    pending: current?.status === 'pending',
    failed: current?.status === 'failed' && current.control === control,
    logout: () => { void requestLogout(control, redirectAfterLogout) },
  }
}
