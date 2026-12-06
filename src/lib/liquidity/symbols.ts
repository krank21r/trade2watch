/**
 * Symbols the Liquidity Lab always offers as one-tap pills, and the Live
 * Signals board scans by default. Custom symbols the user has run in the Lab
 * merge in from the persisted store — one canonical list, no drift.
 */
export const PINNED_SYMBOLS = ['BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'LINK'] as const
