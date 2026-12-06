/**
 * Shared number formatting for the liquidity components (Liquidity Lab,
 * Live Signals board) — the TV-style vocabulary in one place.
 */

/** prices — 2dp with thousands separators ≥1000, 4 significant digits below 1 */
export const fmtPx = (v: number): string => {
  if (!Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  if (a >= 1000) return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  if (a >= 1) return v.toFixed(2)
  return String(parseFloat(v.toPrecision(4)))
}

/** USD notionals — $x.xxB / $x.xxM / $x.xK */
export const fmtUsd = (v: number): string => {
  if (!Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  const core =
    a >= 1e9
      ? `$${(a / 1e9).toFixed(2)}B`
      : a >= 1e6
        ? `$${(a / 1e6).toFixed(2)}M`
        : a >= 1e3
          ? `$${(a / 1e3).toFixed(1)}K`
          : `$${a.toFixed(0)}`
  return v < 0 ? `-${core}` : core
}

/** signed percent, 1dp */
export const fmtPct = (v: number): string => (Number.isFinite(v) ? `${v > 0 ? '+' : ''}${v.toFixed(1)}%` : '—')

/** signed number, n dp */
export const signed = (v: number, dp = 1): string => `${v > 0 ? '+' : ''}${v.toFixed(dp)}`

export const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), hi)
