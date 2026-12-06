/**
 * Path-based outcome tracking — the honest scoreboard for the signal desk.
 *
 * The legacy evaluator compared the CURRENT price against T1 / stop whenever
 * a poll happened, then froze the first mark. That mislabels trades: a short
 * whose stop was clipped on day 1 but whose T1 sits below the current price
 * (after a later collapse) was scored TARGET1_HIT, and intrabar touches
 * between polls were invisible.
 *
 * This engine replays the actual candle path since the signal was published:
 *
 *   1. ENTRY FILL — price must trade INTO the entry zone after the signal
 *      (candle range overlaps [entryLow, entryHigh]). No fill = no trade.
 *   2. FIRST TOUCH — walking candles chronologically AFTER the fill candle:
 *        SHORT: stop touched when candle high >= stop, T1 when candle low <= T1
 *        LONG : stop touched when candle low  <= stop, T1 when candle high >= T1
 *      Both touched inside the SAME candle → counted as STOP (conservative:
 *      4H candles cannot resolve intra-candle order).
 *      The fill candle itself is never graded — entry and exit inside one
 *      candle is unknowable, so judgment defers to later candles.
 *   3. EXPIRY — a 4H swing plan unresolved (unfilled or untouched) after 14
 *      days is dead bookkeeping: EXPIRED, not a permanent "Open".
 *
 * Everything else stays OPEN and is re-checked as new candles close.
 */

import type { Candle } from '@/lib/market/indicators'

export type RunOutcome = 'TARGET1_HIT' | 'TARGET2_HIT' | 'STOP_HIT' | 'EXPIRED' | 'OPEN'

export const EXPIRE_MS = 14 * 24 * 60 * 60 * 1000

export interface PathRunLevels {
  direction: string | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  createdAt: Date | string
  completedAt: Date | string | null
}

export interface PathResult {
  outcome: RunOutcome
  /** terminal: the level that was touched · open: last candle close */
  outcomePrice: number | null
  /** candle time of the first touch (terminal outcomes only) */
  outcomeAt: Date | null
  /** did price trade into the entry zone after the signal? */
  entryFilled: boolean | null
  source: 'path'
}

const asTime = (d: Date | string | null): number =>
  d === null ? 0 : typeof d === 'string' ? new Date(d).getTime() : d.getTime()

export function evalPathOutcome(run: PathRunLevels, candles: Candle[], now = Date.now()): PathResult {
  const open: PathResult = { outcome: 'OPEN', outcomePrice: null, outcomeAt: null, entryFilled: null, source: 'path' }

  const { direction, entryLow, entryHigh, stop, target1 } = run
  if (direction !== 'LONG' && direction !== 'SHORT') return open
  if (entryLow === null || entryHigh === null || stop === null || target1 === null) return open

  const anchor = asTime(run.completedAt ?? run.createdAt) || now
  const recent = candles.filter((c) => c.time >= anchor - 1) // candle containing the anchor counts
  if (recent.length === 0) {
    // no path data at all (run older than the candle window, or vendor hiccup).
    // Dead plans past the expiry horizon are expired bookkeeping, not open trades.
    if (now - anchor > EXPIRE_MS) {
      return { outcome: 'EXPIRED', outcomePrice: null, outcomeAt: null, entryFilled: null, source: 'path' }
    }
    return open
  }

  // 1 — entry fill: any candle whose range overlaps the zone
  let fillIdx = -1
  for (let i = 0; i < recent.length; i++) {
    const c = recent[i]
    if (c.high >= entryLow && c.low <= entryHigh) {
      fillIdx = i
      break
    }
  }
  const filled = fillIdx >= 0
  if (!filled) {
    // never filled: no trade happened. Expire stale plans, keep young ones open.
    if (now - anchor > EXPIRE_MS) {
      return { outcome: 'EXPIRED', outcomePrice: recent.at(-1)?.close ?? null, outcomeAt: null, entryFilled: false, source: 'path' }
    }
    return { ...open, entryFilled: false, outcomePrice: recent.at(-1)?.close ?? null }
  }

  // 2 — first touch, walking AFTER the fill candle
  for (let i = fillIdx + 1; i < recent.length; i++) {
    const c = recent[i]
    const stopTouched = direction === 'SHORT' ? c.high >= stop : c.low <= stop
    const t1Touched = direction === 'SHORT' ? c.low <= target1 : c.high >= target1
    if (stopTouched || t1Touched) {
      // same-candle ambiguity resolves to the stop — worst case, never hopeful
      const hitStop = stopTouched || !t1Touched
      return {
        outcome: hitStop ? 'STOP_HIT' : 'TARGET1_HIT',
        outcomePrice: hitStop ? stop : target1,
        outcomeAt: new Date(c.time),
        entryFilled: true,
        source: 'path',
      }
    }
  }

  // 3 — filled but unresolved
  const last = recent.at(-1)
  if (now - anchor > EXPIRE_MS) {
    return { outcome: 'EXPIRED', outcomePrice: last?.close ?? null, outcomeAt: null, entryFilled: true, source: 'path' }
  }
  return { ...open, entryFilled: true, outcomePrice: last?.close ?? null }
}

/**
 * Realized R multiple for a resolved run, from the desk's own level math:
 * wins bank |mid→T1| / |mid→stop| R, losses cost 1R. Returns null when the
 * plan levels are unusable (zero risk distance).
 */
export function realizedR(run: {
  direction: string | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  outcome: string | null
}): number | null {
  const { direction, entryLow, entryHigh, stop, target1, outcome } = run
  if (!entryLow || !entryHigh || !stop || !target1 || !direction) return null
  if (outcome !== 'TARGET1_HIT' && outcome !== 'TARGET2_HIT' && outcome !== 'STOP_HIT') return null
  const mid = (entryLow + entryHigh) / 2
  const risk = Math.abs(mid - stop)
  if (risk <= 0) return null
  if (outcome === 'STOP_HIT') return -1
  return Math.abs(mid - target1) / risk
}
