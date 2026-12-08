import { useEffect, useState } from 'react'
import { portfolioApi, type PortfolioExchangeRate } from '../api/portfolioApi'

export function usePortfolioExchangeRate(enabled: boolean, authorization: string) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{ key: string; rate: PortfolioExchangeRate | null } | null>(null)
  const key = JSON.stringify([authorization, revision])

  useEffect(() => {
    if (!enabled) return
    let request: AbortController | undefined
    function refresh() {
      request?.abort()
      const controller = new AbortController()
      request = controller
      const complete = (rate: PortfolioExchangeRate | null) => {
        if (!controller.signal.aborted) setResult({ key, rate })
      }
      void portfolioApi.getExchangeRate(controller.signal, authorization).then(complete, () => complete(null))
    }
    refresh()
    const timer = window.setInterval(refresh, 30 * 60 * 1000)
    return () => { window.clearInterval(timer); request?.abort() }
  }, [enabled, authorization, key])

  const current = enabled && result?.key === key ? result : null
  return { rate: current?.rate ?? null, loading: enabled && !current, retry: () => setRevision(value => value + 1) }
}
