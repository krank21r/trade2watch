/**
 * Path-based position lifecycle — the honest scoreboard AND the trade manager.
 *
 * The legacy evaluator compared the CURRENT price against T1 / stop whenever
 * a poll happened, then froze the first mark. That mislabels trades: a short
 * whose stop was clipped on day 1 but whose T1 sits below the current price
 * (after a later collapse) was scored TARGET1_HIT, and intrabar touches
 * between polls were invisible.
 *
 * The lifecycle engine replays the actual candle path since the signal was
 * published and manages the position exactly like a trader would:
 *
 *   1. ENTRY FILL — price must trade INTO the entry zone after the signal
 *      (candle range overlaps [entryLow, entryHigh]). No fill = no trade.
 *      The signal's own anchor candle may be the fill candle (market entry).
 *   2. FIRST TOUCH — walking candles chronologically AFTER the fill candle:
 *        SHORT: stop touched when candle high >= stop, T1 when candle low <= T1
 *        LONG : stop touched when candle low  <= stop, T1 when candle high >= T1
 *      Both touched inside the SAME candle → counted as STOP (conservative:
 *      4H candles cannot resolve intra-candle order). The fill candle itself
 *      is never graded — entry and exit inside one candle is unknowable.
 *   3. TP1 → STOP TO SAFE ("move the SL to entry") — the moment T1 is touched
 *      the position flips to TP1_LOCKED: half the position is banked at T1,
 *      the stop jumps to the entry mid. From then on:
 *        - price returns to entry        → closed BREAKEVEN (r = ½·r1)
 *        - price reaches T2              → closed TARGET2 (r = ½·(r1+r2))
 *        - both in the same candle       → BREAKEVEN (conservative)
 *   4. EXPIRY — a never-filled plan dies after 72h (UNFILLED_EXPIRED); a
 *      filled plan still unresolved after 14 days is dead bookkeeping.
 *
 * R accounting is blended: half off at T1, half at the exit. Because the plan
 * gate forces T1 ≥ 2R, a T1→breakeven trade banks ≥ +1R and a T1→T2 trade
 * banks ≥ +2.75R — the scoreboard reflects the managed trade, not a fantasy
 * full-size hold.
 *
 * Everything else stays OPEN and is re-checked as new candles close.
 */

import type { Candle } from '@/lib/market/indicators'

/**
 * Terminal outcomes. TARGET1_HIT is legacy-only (old rows graded with T1 as
 * terminal); the resolver never emits it — T1 now locks the trade, it does
 * not end it.
 */
export type RunOutcome =
  | 'TARGET2_HIT'
  | 'STOP_HIT'
  | 'BREAKEVEN_EXIT'
  | 'REVERSAL_EXIT'
  | 'EXPIRED'
  | 'OPEN'

export const EXPIRE_MS = 14 * 24 * 60 * 60 * 1000 // filled plan unresolved after 14 days
export const UNFILLED_EXPIRE_MS = 72 * 60 * 60 * 1000 // entry zone never reached within 72h

export type LifecycleState = 'UNFILLED' | 'ACTIVE' | 'TP1_LOCKED' | 'CLOSED'
export type CloseReason = 'STOP_LOSS' | 'BREAKEVEN' | 'TARGET2' | 'REVERSAL' | 'UNFILLED_EXPIRED' | 'EXPIRED'

export interface LifecycleInput {
  direction: string | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  target2?: number | null
  createdAt: Date | string
  completedAt: Date | string | null
}

export interface LifecycleResult {
  state: LifecycleState
  filled: boolean
  fillAt: Date | null
  t1Hit: boolean
  t1HitAt: Date | null
  t2Hit: boolean
  t2HitAt: Date | null
  /** effective stop after the walk (entry mid once T1 is hit) — null pre-fill */
  stopCurrent: number | null
  closed: boolean
  closeReason: CloseReason | null
  closedAt: Date | null
  exitPrice: number | null
  /** blended realized R (half at T1 + half at exit); null when not a trade */
  rMultiple: number | null
  outcome: RunOutcome
  /** terminal: the level that was touched · open: last candle close */
  outcomePrice: number | null
  /** candle time of the first touch (terminal outcomes only) */
  outcomeAt: Date | null
  lastPrice: number | null
}

const asTime = (d: Date | string | null): number =>
  d === null ? 0 : typeof d === 'string' ? new Date(d).getTime() : d.getTime()

const asDate = (t: number | null): Date | null => (t === null ? null : new Date(t))

/**
 * Candles from the signal's anchor onward, INCLUDING the candle that contains
 * the anchor (the in-progress candle at publication — its range is real
 * market data, so a price already inside the entry zone counts as a fill
 * immediately; grading still starts on the NEXT candle). Without this, a
 * position adopted as ACTIVE at publication would appear UNFILLED until the
 * next candle opened, and a reversal inside that window would wrongly record
 * "never a trade".
 */
function includeAnchorCandle(candles: Candle[], anchor: number): Candle[] {
  let anchorIdx = -1
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].time <= anchor) anchorIdx = i
    else break
  }
  if (anchorIdx >= 0) return candles.slice(anchorIdx)
  return candles.filter((c) => c.time >= anchor - 1)
}

/** Blended R levels for a plan: risk per unit, R at T1, R at T2. */
export function planR(run: {
  direction: string | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  target2?: number | null
}): { risk: number; r1: number; r2: number | null } | null {
  const { direction, entryLow, entryHigh, stop, target1, target2 } = run
  if (!direction || !entryLow || !entryHigh || !stop || !target1) return null
  if (direction !== 'LONG' && direction !== 'SHORT') return null
  const mid = (entryLow + entryHigh) / 2
  const risk = Math.abs(mid - stop)
  if (!(risk > 0)) return null
  const r1 = Math.abs(mid - target1) / risk
  const r2 = target2 ? Math.abs(mid - target2) / risk : null
  return { risk, r1, r2 }
}

export function evalLifecycle(run: LifecycleInput, candles: Candle[], now = Date.now()): LifecycleResult {
  const openBase: LifecycleResult = {
    state: 'UNFILLED',
    filled: false,
    fillAt: null,
    t1Hit: false,
    t1HitAt: null,
    t2Hit: false,
    t2HitAt: null,
    stopCurrent: null,
    closed: false,
    closeReason: null,
    closedAt: null,
    exitPrice: null,
    rMultiple: null,
    outcome: 'OPEN',
    outcomePrice: null,
    outcomeAt: null,
    lastPrice: null,
  }

  const anchor = asTime(run.completedAt ?? run.createdAt) || now
  const levels = planR(run)
  if (!levels) return openBase
  const { risk, r1, r2 } = levels
  const { direction, entryLow, entryHigh, stop, target1, target2 } = run
  const entryMid = ((entryLow as number) + (entryHigh as number)) / 2
  const age = now - anchor

  const recent = includeAnchorCandle(candles, anchor)
  if (recent.length === 0) {
    // no path data at all (run older than the candle window, or vendor hiccup).
    // Dead plans past the expiry horizon are expired bookkeeping, not open trades.
    if (age > EXPIRE_MS) return { ...openBase, state: 'CLOSED', closed: true, closeReason: 'EXPIRED', closedAt: new Date(), outcome: 'EXPIRED' }
    return openBase
  }
  const lastClose = recent.at(-1)!.close

  // 1 — entry fill: any candle whose range overlaps the zone
  let fillIdx = -1
  for (let i = 0; i < recent.length; i++) {
    const c = recent[i]
    if (c.high >= (entryLow as number) && c.low <= (entryHigh as number)) {
      fillIdx = i
      break
    }
  }
  if (fillIdx < 0) {
    // never filled: no trade happened. Expire after 72h, keep young ones waiting.
    if (age > UNFILLED_EXPIRE_MS) {
      return {
        ...openBase,
        state: 'CLOSED',
        closed: true,
        closeReason: 'UNFILLED_EXPIRED',
        closedAt: new Date(),
        outcome: 'EXPIRED',
        outcomePrice: lastClose,
        lastPrice: lastClose,
      }
    }
    return { ...openBase, filled: false, outcomePrice: lastClose, lastPrice: lastClose }
  }

  const openFilled: LifecycleResult = {
    ...openBase,
    filled: true,
    fillAt: new Date(recent[fillIdx].time),
    outcomePrice: lastClose,
    lastPrice: lastClose,
  }

  // 2 — first touch, walking AFTER the fill candle. The candle that hits T1
  // is ALSO checked for the post-T1 exits (a single 4H candle can span entry
  // → T1 → T2); same-candle ambiguity always resolves conservatively.
  let t1Hit = false
  let t1HitAt: number | null = null
  for (let i = fillIdx + 1; i < recent.length; i++) {
    const c = recent[i]
    const stopTouched = direction === 'SHORT' ? c.high >= (stop as number) : c.low <= (stop as number)
    const t1Touched = direction === 'SHORT' ? c.low <= (target1 as number) : c.high >= (target1 as number)

    if (!t1Hit) {
      if (stopTouched) {
        // stop first (also covers same-candle stop+T1 ambiguity — worst case, never hopeful)
        return {
          ...openFilled,
          state: 'CLOSED',
          closed: true,
          closeReason: 'STOP_LOSS',
          closedAt: new Date(c.time),
          exitPrice: stop,
          rMultiple: -1,
          outcome: 'STOP_HIT',
          outcomePrice: stop,
          outcomeAt: new Date(c.time),
        }
      }
      if (!t1Touched) continue
      // TP1 hit — bank half, move the stop to safe (entry mid)
      t1Hit = true
      t1HitAt = c.time
    }

    // 3 — post-TP1 management: stop lives at entry, T2 is the final target
    const beTouched = direction === 'SHORT' ? c.high >= entryMid : c.low <= entryMid
    const t2Touched = target2 ? (direction === 'SHORT' ? c.low <= target2 : c.high >= target2) : false
    if (beTouched || t2Touched) {
      // same-candle ambiguity after T1 → breakeven exit (conservative)
      if (beTouched || !t2Touched) {
        return {
          ...openFilled,
          state: 'CLOSED',
          closed: true,
          closeReason: 'BREAKEVEN',
          closedAt: new Date(c.time),
          exitPrice: entryMid,
          rMultiple: r1 / 2,
          t1Hit: true,
          t1HitAt: asDate(t1HitAt),
          stopCurrent: entryMid,
          outcome: 'BREAKEVEN_EXIT',
          outcomePrice: entryMid,
          outcomeAt: new Date(c.time),
        }
      }
      return {
        ...openFilled,
        state: 'CLOSED',
        closed: true,
        closeReason: 'TARGET2',
        closedAt: new Date(c.time),
        exitPrice: target2 as number,
        rMultiple: (r1 + (r2 ?? r1)) / 2,
        t1Hit: true,
        t1HitAt: asDate(t1HitAt),
        t2Hit: true,
        t2HitAt: new Date(c.time),
        stopCurrent: entryMid,
        outcome: 'TARGET2_HIT',
        outcomePrice: target2,
        outcomeAt: new Date(c.time),
      }
    }
  }

  // walked the whole path — where does the position stand right now?
  if (age > EXPIRE_MS) {
    return {
      ...openFilled,
      state: 'CLOSED',
      closed: true,
      closeReason: 'EXPIRED',
      closedAt: new Date(),
      t1Hit,
      t1HitAt: asDate(t1HitAt),
      stopCurrent: t1Hit ? entryMid : stop,
      outcome: 'EXPIRED',
      outcomeAt: null,
    }
  }
  return {
    ...openFilled,
    state: t1Hit ? 'TP1_LOCKED' : 'ACTIVE',
    t1Hit,
    t1HitAt: asDate(t1HitAt),
    stopCurrent: t1Hit ? entryMid : stop,
  }
}

/**
 * Realized R for a resolved run. New rows carry a stored blended rMultiple;
 * legacy rows (T1-terminal grading era) fall back to plan-level math:
 * TARGET1_HIT → full r1, TARGET2_HIT → full r2, STOP_HIT → −1.
 */
export function realizedR(run: {
  rMultiple?: number | null
  outcome?: string | null
  direction?: string | null
  entryLow?: number | null
  entryHigh?: number | null
  stop?: number | null
  target1?: number | null
  target2?: number | null
}): number | null {
  if (typeof run.rMultiple === 'number') return run.rMultiple
  const { outcome, direction, entryLow, entryHigh, stop, target1, target2 } = run
  if (!outcome || !direction || !entryLow || !entryHigh || !stop || !target1) return null
  if (outcome === 'STOP_HIT') return -1
  const levels = planR({ direction, entryLow, entryHigh, stop, target1, target2 })
  if (!levels) return null
  if (outcome === 'TARGET1_HIT') return levels.r1 // legacy single-shot grading
  if (outcome === 'TARGET2_HIT') return levels.r2 ?? levels.r1 // legacy single-shot grading
  return null // BREAKEVEN_EXIT / REVERSAL_EXIT always carry a stored rMultiple
}

/** A resolved trade is a win when its blended R is positive, a loss when negative. */
export function isWinR(outcome: string | null | undefined, r: number | null | undefined): boolean {
  if (r !== null && r !== undefined) return r > 0
  // legacy rows without stored R: T1/T2 were wins by definition
  return outcome === 'TARGET1_HIT' || outcome === 'TARGET2_HIT'
}

export const TERMINAL_OUTCOMES = ['STOP_HIT', 'TARGET2_HIT', 'BREAKEVEN_EXIT', 'REVERSAL_EXIT', 'TARGET1_HIT', 'EXPIRED'] as const

/**
 * Close a live position at an arbitrary market price — used by the reversal
 * rule (opposite-direction signal closes the position). Blended accounting:
 * the T1 half (if banked) is locked at r1/2, the remainder exits at market.
 */
export function reversalR(
  run: {
    direction: string | null
    entryLow: number | null
    entryHigh: number | null
    stop: number | null
    target1: number | null
    t1Hit?: boolean | null
  },
  exitPrice: number,
): number | null {
  const levels = planR(run)
  if (!levels) return null
  const { risk, r1 } = levels
  const mid = ((run.entryLow as number) + (run.entryHigh as number)) / 2
  const moveR = run.direction === 'LONG' ? (exitPrice - mid) / risk : (mid - exitPrice) / risk
  const secondHalf = run.t1Hit ? moveR / 2 : moveR
  return run.t1Hit ? r1 / 2 + secondHalf : secondHalf
}
