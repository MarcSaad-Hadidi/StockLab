import { SparkLineChart } from '@mui/x-charts/SparkLineChart'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getTrendTone } from '../components/trend/trend'
import { formatPercent, localeForLanguage } from '../i18n/formatters'
import { loadWatchlistHistory, type WatchlistHistory } from './watchlistHistory'

export function WatchlistTrend({ symbol }: { symbol: string }) {
  const { t, i18n } = useTranslation()
  const cell = useRef<HTMLDivElement>(null)
  const [history, setHistory] = useState<WatchlistHistory>()

  useEffect(() => {
    const controller = new AbortController()
    const load = () => {
      void loadWatchlistHistory(symbol, controller.signal).then(result => {
        if (!controller.signal.aborted && result) setHistory(result)
      })
    }
    if (!cell.current || typeof IntersectionObserver === 'undefined') {
      load()
      return () => controller.abort()
    }

    const observer = new IntersectionObserver(entries => {
      if (!controller.signal.aborted && entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        load()
      }
    }, { rootMargin: '100px 0px' })
    observer.observe(cell.current)
    return () => { observer.disconnect(); controller.abort() }
  }, [symbol])

  let content
  if (history?.status === 'ready') {
    const { values, timestamps, start, end } = history
    const first = values[0]
    const change = ((values.at(-1)! - first) / first) * 100
    const dateLabel = new Intl.DateTimeFormat(localeForLanguage(i18n.language), { dateStyle: 'medium', timeZone: 'UTC' })
    const label = t('watchlist.history.chart', {
      symbol, count: values.length,
      first: dateLabel.format(timestamps[0]), last: dateLabel.format(timestamps.at(-1)!),
      change: formatPercent(change, i18n.language, 2, change !== 0),
    })
    content = <div aria-label={label} className={`trend-sparkline ${getTrendTone(change)}`} role="img" title={label}>
      <div aria-hidden="true">
        <SparkLineChart color="currentColor" data={values} height={25} width={74} margin={2}
          xAxis={{ scaleType: 'utc', data: timestamps.map(time => new Date(time)), min: new Date(start), max: new Date(end), domainLimit: 'strict' }}
          yAxis={{ domainLimit: 'strict' }} />
      </div>
    </div>
  } else {
    const label = t(`watchlist.history.${history?.status ?? 'loading'}`)
    content = <span className="watchlist-trend-status" title={history?.detail ? t(history.detail) : label}>{label}</span>
  }

  return <div className="watchlist-trend" ref={cell}>
    <span className="cell-label">{t('watchlist.chart7d')}</span>
    {content}
  </div>
}
