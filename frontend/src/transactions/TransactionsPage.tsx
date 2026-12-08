import { Sidebar } from '../components/layout/Sidebar'
import { TopBar } from '../components/layout/TopBar'
import { MarketDataProvenance } from '../components/market-data/MarketDataProvenance'
import { PortfolioApiError, portfolioApi, type PortfolioApiTransaction, type TransactionHistoryResponse } from '../api/portfolioApi'
import { formatCurrency, formatNumber, formatSignedCurrency, formatTradeAmount } from '../i18n/formatters'
import { PortfolioCurrencyNotice } from '../portfolio/PortfolioCurrencyNotice'
import { usePortfolioDisplay } from '../portfolio/usePortfolioDisplay'
import { useTranslation } from 'react-i18next'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  type Transaction,
  type TransactionAction,
  type TransactionFilters,
  type TransactionTypeFilter,
} from './transactionsData'
import './transactions.css'
import { getAuthSession, type AuthSession } from '../auth/authStorage'
import { useAuthSession } from '../auth/useAuthUser'
import { routeFor } from '../navigation/routes'

type IconName =
  | 'activity'
  | 'arrow-left'
  | 'arrow-right'
  | 'bell'
  | 'briefcase'
  | 'calendar'
  | 'chart'
  | 'chevron-down'
  | 'filter'
  | 'globe'
  | 'grid'
  | 'list'
  | 'mail'
  | 'menu'
  | 'robot'
  | 'search'
  | 'sort'
  | 'star'
  | 'user'
  | 'wallet'

type IconProps = {
  name: IconName
  size?: number
  strokeWidth?: number
  className?: string
}

function Icon({ name, size = 16, strokeWidth = 1.65, className }: IconProps) {
  const common = {
    fill: 'none',
    stroke: 'currentColor',
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    strokeWidth,
  }

  const paths: Record<IconName, ReactNode> = {
    activity: <><path d="M3 12h3l2.2-6 3.6 12 2.2-6H21" {...common} /></>,
    'arrow-left': <path d="m15 6-6 6 6 6" {...common} />,
    'arrow-right': <path d="m9 6 6 6-6 6" {...common} />,
    bell: <><path d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4" {...common} /></>,
    briefcase: <><rect height="13" rx="2" width="18" x="3" y="7" {...common} /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12h18M10 12v2h4v-2" {...common} /></>,
    calendar: <><rect height="17" rx="2" width="18" x="3" y="4" {...common} /><path d="M8 2v4M16 2v4M3 9h18" {...common} /></>,
    chart: <><path d="M4 19V5M4 19h17" {...common} /><path d="m7 15 3-4 3 2 5-7M16 6h2v2" {...common} /></>,
    'chevron-down': <path d="m6 9 6 6 6-6" {...common} />,
    filter: <><path d="M4 5h16M7 12h10M10 19h4" {...common} /><path d="M6 5v2M18 5v2M9 12v2M15 12v2M11 19v-2M13 19v-2" {...common} /></>,
    globe: <><circle cx="12" cy="12" r="8.5" {...common} /><path d="M3.5 12h17M12 3.5c2.1 2.3 3.1 5.1 3.1 8.5s-1 6.2-3.1 8.5c-2.1-2.3-3.1-5.1-3.1-8.5s1-6.2 3.1-8.5Z" {...common} /></>,
    grid: <><rect height="7" rx="1" width="7" x="3" y="3" {...common} /><rect height="7" rx="1" width="7" x="14" y="3" {...common} /><rect height="7" rx="1" width="7" x="3" y="14" {...common} /><rect height="7" rx="1" width="7" x="14" y="14" {...common} /></>,
    list: <><path d="M9 6h11M9 12h11M9 18h11" {...common} /><circle cx="4.5" cy="6" fill="currentColor" r="1" stroke="none" /><circle cx="4.5" cy="12" fill="currentColor" r="1" stroke="none" /><circle cx="4.5" cy="18" fill="currentColor" r="1" stroke="none" /></>,
    mail: <><rect height="14" rx="2" width="18" x="3" y="5" {...common} /><path d="m4 7 8 6 8-6" {...common} /></>,
    menu: <><path d="M4 7h16M4 12h16M4 17h16" {...common} /></>,
    robot: <><rect height="12" rx="3" width="15" x="4.5" y="7" {...common} /><path d="M12 3v4M8 12h.01M16 12h.01M8 16h8" {...common} /></>,
    search: <><circle cx="10.8" cy="10.8" r="6.5" {...common} /><path d="m16 16 4.5 4.5" {...common} /></>,
    sort: <><path d="M8 5v14M5 8l3-3 3 3M16 19V5M13 16l3 3 3-3" {...common} /></>,
    star: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z" {...common} />,
    user: <><circle cx="12" cy="8" r="3.2" {...common} /><path d="M5.2 20a6.8 6.8 0 0 1 13.6 0" {...common} /></>,
    wallet: <><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4H19a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5.5A2.5 2.5 0 0 1 3 17.5v-9A2.5 2.5 0 0 1 4 6.5h15" {...common} /><path d="M21 10h-5a2 2 0 0 0 0 4h5M16.5 12h.01" {...common} /></>,
  }

  return <svg aria-hidden="true" className={className} height={size} viewBox="0 0 24 24" width={size}>{paths[name]}</svg>
}

type SummaryCardProps = {
  detail: string
  icon: IconName
  label: string
  tone: 'blue' | 'green' | 'purple' | 'orange'
  value: string
}

function SummaryCard({ detail, icon, label, tone, value }: SummaryCardProps) {
  return <article className="summary-card"><div className={`summary-icon summary-icon-${tone}`}><Icon name={icon} size={17} /></div><p>{label}</p><strong>{value}</strong><span className="summary-detail">{detail}</span></article>
}

function formatDateParts(isoDate: string, language: string) {
  const date = new Date(isoDate)
  const locale = language === 'fr' ? 'fr-FR' : 'en-US'
  const dateFormatter = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC', year: 'numeric' })
  const timeFormatter = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })
  return { day: dateFormatter.format(date), time: timeFormatter.format(date) }
}

function formatFilterDate(value: string, language: string, emptyLabel: string) {
  if (!value) return emptyLabel
  const locale = language === 'fr' ? 'fr-FR' : 'en-US'
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC', year: 'numeric' }).format(new Date(`${value}T00:00:00.000Z`))
}

function toTransaction(transaction: PortfolioApiTransaction): Transaction {
  return {
    id: transaction.id,
    symbol: transaction.symbol,
    company: transaction.companyName ?? null,
    assetType: 'Stock',
    action: transaction.side,
    quantity: transaction.quantity,
    executionPrice: transaction.executionPrice,
    totalAmount: transaction.totalAmount,
    date: transaction.executedAtUtc,
    quoteSource: transaction.quoteSource,
    quoteObservedAtUtc: transaction.quoteObservedAtUtc,
  }
}

function TransactionRow({ transaction, currency }: { transaction: Transaction; currency: string }) {
  const display = usePortfolioDisplay(currency)
  const { i18n, t } = useTranslation()
  const dateParts = formatDateParts(transaction.date, i18n.language)
  const { quoteSource, quoteObservedAtUtc } = transaction
  return <tr>
    <td><time className="date-cell" dateTime={transaction.date}><span>{dateParts.day}</span><small>{dateParts.time}</small></time></td>
    <td><strong className="symbol-cell">{transaction.symbol}</strong></td>
    <td className="company-cell">{transaction.company ?? t('transactions.companyNameUnavailable')}</td>
    <td><span className={`action-pill action-${transaction.action.toLowerCase()}`}>{t(`common.${transaction.action === 'BUY' ? 'buy' : 'sell'}`)}</span></td>
    <td className="number-cell">{formatNumber(transaction.quantity, i18n.language, 8)}</td>
    <td className="money-cell">
      {formatCurrency(transaction.executionPrice, i18n.language, 4, currency)}
      {(quoteSource || quoteObservedAtUtc) && <MarketDataProvenance compact source={quoteSource} asOfUtc={quoteObservedAtUtc} />}
    </td>
    <td className="money-cell"><strong>{formatTradeAmount(display.amount(transaction.totalAmount), i18n.language, 4, display.currency)}</strong></td>
  </tr>
}

const defaultFilters: TransactionFilters = {
  action: 'All',
  assetType: 'All',
  from: '',
  query: '',
  to: '',
}

function getPageItems(currentPage: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 5) return Array.from({ length: totalPages }, (_, index) => index + 1)
  if (currentPage <= 3) return [1, 2, 3, 'ellipsis', totalPages]
  if (currentPage >= totalPages - 2) return [1, 'ellipsis', totalPages - 2, totalPages - 1, totalPages]
  return [1, 'ellipsis', currentPage, 'ellipsis', totalPages]
}

type FilterControlsProps = {
  activeFilterCount: number
  filters: TransactionFilters
  onActionChange: (action: TransactionAction) => void
  onFilterMenuToggle: () => void
  onFilterUpdate: (key: keyof TransactionFilters, value: string) => void
  onReset: () => void
  filterMenuOpen: boolean
}

function FilterControls({ activeFilterCount, filterMenuOpen, filters, onActionChange, onFilterMenuToggle, onFilterUpdate, onReset }: FilterControlsProps) {
  const { i18n, t } = useTranslation()
  const typeOptions: Array<{ label: string; value: TransactionTypeFilter }> = [
    { label: t('transactions.filters.allTypes'), value: 'All' },
    { label: t('market.filterNouns.stocks'), value: 'Stock' },
    { label: t('market.filterNouns.etfs'), value: 'ETF' },
    { label: t('market.filterNouns.crypto'), value: 'Crypto' },
  ]

  return (
    <div className="controls-wrap">
      <div className="transactions-controls">
        <label className="table-search">
          <Icon name="search" size={15} />
          <input aria-label={t('transactions.searchLabel')} maxLength={100} onChange={(event) => onFilterUpdate('query', event.target.value)} placeholder={t('transactions.searchPlaceholder')} value={filters.query} />
        </label>
        <label className="date-range-control">
          <Icon name="calendar" size={14} />
          <span className="sr-only">{t('transactions.fromDate')}</span>
          <span className="date-field"><span aria-hidden="true">{formatFilterDate(filters.from, i18n.language, t('transactions.anyDate'))}</span><input aria-label={t('transactions.filterFromDate')} onChange={(event) => onFilterUpdate('from', event.target.value)} onInput={(event) => onFilterUpdate('from', event.currentTarget.value)} type="date" value={filters.from} /></span>
          <span aria-hidden="true" className="date-separator">–</span>
          <span className="sr-only">{t('transactions.toDate')}</span>
          <span className="date-field"><span aria-hidden="true">{formatFilterDate(filters.to, i18n.language, t('transactions.anyDate'))}</span><input aria-label={t('transactions.filterToDate')} onChange={(event) => onFilterUpdate('to', event.target.value)} onInput={(event) => onFilterUpdate('to', event.currentTarget.value)} type="date" value={filters.to} /></span>
        </label>
        <label className="type-select">
          <span className="sr-only">{t('common.assetType')}</span>
          <select aria-label={t('transactions.filterAssetType')} disabled title={t('transactions.assetTypeUnavailable')} value="All">
            {typeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <Icon name="chevron-down" size={13} />
        </label>
        <div aria-label={t('transactions.filterAction')} className="action-filters" role="group">
          <button aria-pressed={filters.action === 'BUY'} className="action-filter action-filter-buy" onClick={() => onActionChange('BUY')} type="button">{t('common.buy')}</button>
          <button aria-pressed={filters.action === 'SELL'} className="action-filter action-filter-sell" onClick={() => onActionChange('SELL')} type="button">{t('common.sell')}</button>
        </div>
        <div className="filter-popover-wrap">
          <button aria-expanded={filterMenuOpen} className={`filter-button ${activeFilterCount > 0 ? 'has-active-filter' : ''}`} onClick={onFilterMenuToggle} type="button"><span>{t('common.filters')}</span><Icon name="filter" size={14} />{activeFilterCount > 0 && <b>{activeFilterCount}</b>}</button>
          {filterMenuOpen && <div aria-label={t('transactions.filterSummary')} className="filter-menu" role="dialog"><strong>{t('transactions.transactionFilters')}</strong><p>{activeFilterCount > 0 ? t('transactions.customFiltersApplied', { count: activeFilterCount }) : t('transactions.useControls')}</p><button onClick={onReset} type="button">{t('transactions.resetFilters')}</button></div>}
        </div>
      </div>
    </div>
  )
}

function TransactionsTable({ items, currency, message, feedback }: { items: Transaction[]; currency: string; message: string; feedback?: ReactNode }) {
  const { t } = useTranslation()

  return <><div className="table-scroll"><table className="transactions-table"><thead><tr><th scope="col"><span>{t('transactions.columns.date')} <Icon name="sort" size={12} /></span></th><th scope="col">{t('market.columns.symbol')}</th><th scope="col">{t('market.columns.company')}</th><th scope="col">{t('transactions.columns.type')}</th><th scope="col">{t('common.quantity')}</th><th scope="col">{t('transactions.columns.executionPrice')}</th><th scope="col">{t('transactions.columns.totalAmount')}</th></tr></thead><tbody>{items.length === 0 && !feedback && <tr><td colSpan={7}><div className="empty-state" role="status"><strong>{message}</strong></div></td></tr>}{items.map((transaction) => <TransactionRow key={transaction.id} transaction={transaction} currency={currency} />)}</tbody></table></div>{feedback}</>
}

type PaginationProps = {
  currentPage: number
  onPageChange: (page: number) => void
  totalPages: number
}

function Pagination({ currentPage, onPageChange, totalPages }: PaginationProps) {
  const { t } = useTranslation()
  return <nav aria-label={t('transactions.pagination')} className="pagination"><button aria-label={t('common.previousPage')} className="pagination-arrow" disabled={currentPage === 1} onClick={() => onPageChange(currentPage - 1)} type="button"><Icon name="arrow-left" size={13} /></button>{getPageItems(currentPage, totalPages).map((item, index) => item === 'ellipsis' ? <span aria-hidden="true" className="pagination-ellipsis" key={`ellipsis-${index}`}>…</span> : <button aria-current={item === currentPage ? 'page' : undefined} className={item === currentPage ? 'current' : ''} key={item} onClick={() => onPageChange(item)} type="button">{item}</button>)}<button aria-label={t('common.nextPage')} className="pagination-arrow" disabled={currentPage === totalPages} onClick={() => onPageChange(currentPage + 1)} type="button"><Icon name="arrow-right" size={13} /></button></nav>
}

export function TransactionsPage() {
  const session = useAuthSession()
  return <AccountTransactionsPage key={session?.user.id ?? 'signed-out'} session={session} />
}

function AccountTransactionsPage({ session }: { session: AuthSession | null }) {
  const { i18n, t } = useTranslation()
  useEffect(() => {
    document.title = `${t('common.navigation.transactions')} | StockLab`
  }, [i18n.language, t])
  const [filters, setFilters] = useState<TransactionFilters>(defaultFilters)
  const [filterMenuOpen, setFilterMenuOpen] = useState(false)
  const [page, setPage] = useState(1)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [revision, setRevision] = useState(0)
  const retryQueued = useRef(false)
  const [result, setResult] = useState<{ key: string; data: TransactionHistoryResponse | null; error: 'load' | 'unauthorized' | null } | null>(null)
  const userId = session?.user.id ?? null
  const authorization = session ? `${session.tokenType} ${session.accessToken}` : null
  const queryKey = JSON.stringify({ page, pageSize: 10, search: filters.query.trim(),
    side: filters.action === 'All' ? undefined : filters.action, from: filters.from, to: filters.to })
  const requestKey = JSON.stringify([userId, authorization, queryKey, revision])
  const invalidDates = Boolean(filters.from && filters.to && filters.from > filters.to)

  useEffect(() => {
    retryQueued.current = false
    if (invalidDates || !userId || !authorization) return
    const controller = new AbortController()
    const active = () => {
      const current = getAuthSession()
      return !controller.signal.aborted && current?.user.id === userId
        && `${current.tokenType} ${current.accessToken}` === authorization
    }
    const timer = window.setTimeout(() => {
      if (!active()) return
      void portfolioApi.getTransactionHistory(JSON.parse(queryKey), controller.signal, authorization)
        .then((data) => {
          if (active()) setResult({ key: requestKey, data, error: null })
        })
        .catch((error: unknown) => {
          if (active()) setResult({ key: requestKey, data: null,
            error: error instanceof PortfolioApiError && error.code === 'unauthorized' ? 'unauthorized' : 'load' })
        })
    }, 150)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [requestKey, queryKey, invalidDates, userId, authorization])

  // Do not show a previous page or its totals underneath newly selected filters.
  const current = session && !invalidDates && result?.key === requestKey ? result : null
  const history = current?.data
  const liveSummary = history?.summary
  const currency = history?.currency ?? 'USD'
  const display = usePortfolioDisplay(currency)
  const isLoading = session !== null && !invalidDates && current === null
  const totalPages = Math.max(1, Math.ceil((history?.totalCount ?? 0) / (history?.pageSize ?? 10)))
  const currentPage = history?.page ?? 1
  const startIndex = history && history.items.length > 0 ? (history.page - 1) * history.pageSize + 1 : 0
  const endIndex = startIndex === 0 ? 0 : startIndex + (history?.items.length ?? 0) - 1
  const unauthorized = !session || current?.error === 'unauthorized'
  const message = t(unauthorized ? 'stockDetails.tradeErrors.unauthorized' : invalidDates ? 'transactions.invalidDates' : current?.error
    ? 'transactions.loadError' : isLoading ? 'transactions.loading' : 'transactions.noTransactions')
  function retry() {
    const latest = getAuthSession()
    if (current?.error !== 'load' || retryQueued.current || !latest || latest.user.id !== userId
      || `${latest.tokenType} ${latest.accessToken}` !== authorization) return
    retryQueued.current = true
    setRevision(value => value + 1)
  }
  const feedback = (unauthorized || current?.error) && <div className="empty-state transactions-feedback" role="alert">
    <strong>{message}</strong>
    {unauthorized ? <a className="filter-button" href={routeFor('login')}>{t('login.signIn')}</a>
      : <button className="filter-button" data-retry-transactions disabled={isLoading} onClick={retry} type="button">{t('watchlist.retry')}</button>}
  </div>
  const activeFilterCount = [
    filters.query.trim().length > 0,
    filters.assetType !== 'All',
    filters.action !== 'All',
    filters.from !== defaultFilters.from || filters.to !== defaultFilters.to,
  ].filter(Boolean).length

  const updateFilter = (key: keyof TransactionFilters, value: string) => {
    setFilters((current) => ({ ...current, [key]: value } as TransactionFilters))
    setPage(1)
  }

  const changeAction = (action: TransactionAction) => {
    updateFilter('action', filters.action === action ? 'All' : action)
  }

  const resetFilters = () => {
    setFilters(defaultFilters)
    setPage(1)
    setFilterMenuOpen(false)
  }

  return (
    <div className="transactions-page stocklab-layout">
      <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      <main className="transactions-main">
        <TopBar onMenuOpen={() => setSidebarOpen(true)} title={t('common.navigation.transactions')} />
        <div className="transactions-content">
          <section className="transactions-heading"><div><h1>{t('transactions.title')}</h1><p>{t('transactions.subtitle')}</p></div></section>

          <PortfolioCurrencyNotice />
          <section aria-label={t('transactions.summaryLabel')} className="summary-grid">
            <SummaryCard detail={t('transactions.allTime')} icon="activity" label={t('transactions.totalTrades')} tone="blue" value={formatNumber(liveSummary?.totalTrades, undefined, 0)} />
            <SummaryCard detail={t('transactions.allTime')} icon="wallet" label={t('transactions.totalInvested')} tone="purple" value={formatTradeAmount(display.amount(liveSummary?.totalInvested), i18n.language, 2, display.currency)} />
            <SummaryCard detail={t('transactions.allTime')} icon="chart" label={t('transactions.totalProceeds')} tone="orange" value={formatTradeAmount(display.amount(liveSummary?.totalProceeds), i18n.language, 2, display.currency)} />
            <SummaryCard detail={'—'} icon="activity" label={t('transactions.netPnl')} tone="green" value={formatSignedCurrency(null)} />
          </section>

          <section aria-label={t('transactions.filtersLabel')} className="controls-panel panel">
            <FilterControls activeFilterCount={activeFilterCount} filterMenuOpen={filterMenuOpen} filters={filters} onActionChange={changeAction} onFilterMenuToggle={() => setFilterMenuOpen((open) => !open)} onFilterUpdate={updateFilter} onReset={resetFilters} />
          </section>

          <section aria-labelledby="transactions-table-title" aria-busy={isLoading} className="panel transactions-panel">
            <h2 className="sr-only" id="transactions-table-title">{t('transactions.tableTitle')}</h2>
            <TransactionsTable items={history?.items.map(toTransaction) ?? []} currency={currency} message={message} feedback={feedback} />
            {history && <div className="table-footer"><span>{t('transactions.showing', { start: startIndex, end: endIndex, count: history.totalCount })}</span><Pagination currentPage={currentPage} onPageChange={setPage} totalPages={totalPages} /></div>}
          </section>
          <p className="simulation-note"><Icon name="activity" size={13} /> {t('transactions.paperTradingNote')}</p>
        </div>
      </main>
    </div>
  )
}
