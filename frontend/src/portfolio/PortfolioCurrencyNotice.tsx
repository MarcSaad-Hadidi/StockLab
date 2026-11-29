import { useTranslation } from 'react-i18next'
import { formatDate, formatNumber } from '../i18n/formatters'
import { usePortfolioDisplay } from './usePortfolioDisplay'
import './portfolio-currency.css'

export function PortfolioCurrencyNotice() {
  const { t, i18n } = useTranslation()
  const { exchange, preferenceUnavailable } = usePortfolioDisplay()
  if (!exchange) return preferenceUnavailable ? <p className="portfolio-currency-note" role="status">{t('portfolioCurrency.preferenceUnavailable')}</p> : null
  const { rate, loading, retry } = exchange
  return <p className="portfolio-currency-note" role="status">
    {rate ? t('portfolioCurrency.reference', {
      rate: formatNumber(rate.rate, i18n.language, Math.max(4, rate.rate.split('.')[1]?.length ?? 0)),
      date: formatDate(rate.observedOn, i18n.language),
    }) : t(loading ? 'portfolioCurrency.loading' : 'portfolioCurrency.unavailable')}
    {!rate && !loading && <button type="button" onClick={retry}>{t('marketApi.retry')}</button>}
  </p>
}
