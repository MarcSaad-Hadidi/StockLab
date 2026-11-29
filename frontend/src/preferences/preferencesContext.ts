import { createContext, useContext } from 'react'
import type { PortfolioCurrency, PreferenceKey, UserPreferences } from '../api/preferencesApi'
import type { PortfolioExchangeRate } from '../api/portfolioApi'

export const preferencesChangedKey = 'stocklab-preferences-changed'

export type PreferencesState = {
  values: UserPreferences | null
  status: 'loading' | 'idle' | 'saving' | 'saved' | 'loadError' | 'saveError' | 'conflict'
  save: (key: PreferenceKey, enabled: boolean) => void
  saveCurrency: (currency: PortfolioCurrency) => void
  retry: () => void
  exchange: { rate: PortfolioExchangeRate | null; loading: boolean; retry: () => void }
}

export const PreferencesContext = createContext<PreferencesState | null>(null)
export const usePreferences = () => useContext(PreferencesContext)
