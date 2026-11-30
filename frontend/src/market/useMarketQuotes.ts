import { useEffect, useRef, useState } from 'react';
import { marketDataApi } from '../api/marketDataClient';
import { createMarketQuoteLoader, type MarketQuoteResult } from './marketData';

export function useMarketQuotes(symbols: readonly string[]) {
  const [quotes, setQuotes] = useState(() => new Map<string, MarketQuoteResult>());
  const loader = useRef<ReturnType<typeof createMarketQuoteLoader> | null>(null);

  useEffect(() => {
    // The shared API client provides the expiring quote cache used by Stock Details.
    const current = createMarketQuoteLoader(marketDataApi.quote, setQuotes);
    loader.current = current;
    return () => {
      loader.current = null;
      current.dispose();
    };
  }, []);

  useEffect(() => {
    loader.current?.setSymbols(symbols);
  }, [symbols]);

  const errors = symbols.flatMap(symbol => quotes.get(symbol)?.error ?? []);
  const uniformFailure = errors.length === symbols.length && errors.every(value => value === errors[0]);
  const error = errors.find(value => value === 'marketApi.providerRateLimited')
    ?? (uniformFailure ? errors[0] : errors.length > 0 ? 'marketApi.partialQuotes' : undefined);

  return {
    quotes,
    loading: symbols.some(symbol => !quotes.has(symbol)),
    error,
    retry: () => loader.current?.retry(),
  };
}
