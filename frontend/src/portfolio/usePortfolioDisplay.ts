import { usePreferences } from '../preferences/preferencesContext'
import { exchangeAmount } from '../api/decimalMath'

export function usePortfolioDisplay(baseCurrency = 'USD') {
  const preferences = usePreferences()
  const exchange = preferences?.values?.portfolioCurrency === 'CAD' && baseCurrency === 'USD'
    ? preferences.exchange : undefined
  const rate = exchange?.rate
  return {
    currency: rate?.currency ?? baseCurrency,
    amount: <T extends string | number | null | undefined>(value: T): string | T =>
      rate && value != null ? exchangeAmount(String(value), rate.rate) : value,
    exchange,
    preferenceUnavailable: preferences?.status === 'loadError' && !preferences.values,
  }
}
