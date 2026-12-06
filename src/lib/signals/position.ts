/**
 * Position manager — ONE live position per symbol, tracked candle-by-candle.
 *
 * Shared by:
 *  - GET /api/signals (lazy evaluation of the whole history on every read)
 *  - the engine's position gate (a fresh analysis must see the CURRENT state
 *    of the live position before it is allowed to become a new signal)
 *
 * Lifecycle rules (see outcomes.ts for the full state machine):
 *   UNFILLED    entry zone never reached (72h → expires, frees the slot)
 *   ACTIVE      filled, stop at the original level, waiting for T1/stop
 *   TP1_LOCKED  TP1 hit — half banked, stop moved to entry ("safe")
 *   CLOSED      STOP_LOSS | BREAKEVEN | TARGET2 | REVERSAL | *EXPIRED
 * Only a CLOSED lifecycle (or the 72h/14d expiry) frees the symbol for a
 * fresh signal.
 */

import { db } from '@/lib/db'
import { getCandles, getTicker } from '@/lib/market/providers'
import { evalLifecycle, type LifecycleResult } from './outcomes'

export interface ManagedRun {
  id: string
  symbol: string
  market: string
  timeframe: string | null
  direction: string | null
  status: string
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  target2: number | null
  lifecycle: string | null
  stopCurrent: number | null
  t1HitAt: Date | null
  t2HitAt: Date | null
  closedAt: Date | null
  closeReason: string | null
  exitPrice: number | null
  rMultiple: number | null
  infoOnly: boolean
  outcome: string | null
  outcomeCheckedAt: Date | null
  outcomePrice: number | null
  outcomeAt: Date | null
  entryFilled: boolean | null
  outcomeSource: string | null
  createdAt: Date
  completedAt: Date | null
}

const LIVE_STATES = new Set(['UNFILLED', 'ACTIVE', 'TP1_LOCKED'])

/** A run that currently occupies the symbol's position slot. */
export function isLivePosition(run: ManagedRun): boolean {
  if (run.status !== 'completed') return false
  if (run.direction !== 'LONG' && run.direction !== 'SHORT') return false
  if (run.infoOnly) return false
  if (run.lifecycle !== null) return LIVE_STATES.has(run.lifecycle)
  // legacy row (pre-lifecycle era): still-open outcome and never closed by
  // management — the newest such row is adoptable as the managed position
  return run.closeReason === null && (run.outcome === null || run.outcome === 'OPEN' || run.outcome === 'TARGET1_HIT')
}

/** Terminal outcomes that end a managed position (freeing the symbol slot). */
export function isClosedRun(run: ManagedRun): boolean {
  return run.lifecycle === 'CLOSED' || (run.closeReason !== null && run.closeReason !== undefined)
}

/**
 * Replay the candle path for one run and persist the result.
 * `managed` rows also get lifecycle columns; unmanaged (legacy-history)
 * rows only get the scoreboard columns so old concurrent opens never masquerade
 * as the live position.
 */
export async function refreshRun(run: ManagedRun, managed: boolean, now = Date.now()): Promise<ManagedRun & { result?: LifecycleResult }> {
  const timeframe = run.timeframe || (run.market === 'crypto' ? '4h' : '1d')
  const candles = await getCandles(run.symbol, run.market === 'stock' ? 'stock' : 'crypto', timeframe)
  const res = evalLifecycle(
    {
      direction: run.direction,
      entryLow: run.entryLow,
      entryHigh: run.entryHigh,
      stop: run.stop,
      target1: run.target1,
      target2: run.target2,
      createdAt: run.createdAt,
      completedAt: run.completedAt,
    },
    candles,
    now,
  )

  // OPEN rows carry the live quote so entry-zone alert distances stay fresh
  let outcomePrice = res.outcomePrice
  if (res.outcome === 'OPEN') {
    try {
      const t = await getTicker(run.symbol, run.market === 'stock' ? 'stock' : 'crypto')
      outcomePrice = t.price
      res.lastPrice = t.price
    } catch {
      /* keep the last candle close as fallback */
    }
  }

  const data: Record<string, unknown> = {
    outcome: res.outcome,
    outcomePrice,
    outcomeAt: res.outcomeAt,
    entryFilled: res.filled,
    outcomeSource: 'path',
    outcomeCheckedAt: new Date(),
  }
  if (managed) {
    data.lifecycle = res.state
    data.stopCurrent = res.stopCurrent
    data.t1HitAt = res.t1HitAt
    data.t2HitAt = res.t2HitAt
    data.closedAt = res.closedAt
    data.closeReason = res.closeReason
    data.exitPrice = res.exitPrice
    data.rMultiple = res.rMultiple
  }

  const updated = await db.signalRun.update({ where: { id: run.id }, data })
  return { ...updated, result: res } as ManagedRun & { result: LifecycleResult }
}

/**
 * Newest run occupying the symbol's position slot (lifecycle live states, or
 * a legacy still-open row that can be adopted). Returns it refreshed — the
 * candle walk is re-run first so the caller always decides on CURRENT state
 * (a stop-out that happened hours ago must not block a fresh signal).
 */
export async function findLivePosition(
  symbol: string,
  market: 'crypto' | 'stock',
  excludeId?: string,
): Promise<(ManagedRun & { result?: LifecycleResult }) | null> {
  const recent = await db.signalRun.findMany({
    where: { symbol, market, status: 'completed' },
    orderBy: { createdAt: 'desc' },
    take: 12,
  })
  const candidate = recent
    .filter((r) => r.id !== excludeId)
    .map((r) => r as unknown as ManagedRun)
    .find(isLivePosition)
  if (!candidate) return null
  try {
    return await refreshRun(candidate, true)
  } catch {
    // vendor hiccup — decide on the stored state rather than blocking the gate
    return candidate
  }
}

/** Human label for a lifecycle state (used in advisories and UI payloads). */
export function lifecycleLabel(run: Pick<ManagedRun, 'lifecycle' | 't1HitAt' | 'closeReason'>): string {
  if (run.closeReason === 'STOP_LOSS') return 'stopped out'
  if (run.closeReason === 'BREAKEVEN') return 'closed at breakeven'
  if (run.closeReason === 'TARGET2') return 'closed at T2 (full target)'
  if (run.closeReason === 'REVERSAL') return 'closed on reversal'
  if (run.lifecycle === 'TP1_LOCKED') return 'TP1 secured — stop at entry'
  if (run.lifecycle === 'ACTIVE') return 'live — waiting for T1/stop'
  if (run.lifecycle === 'UNFILLED') return 'waiting for entry fill'
  return 'open'
}
