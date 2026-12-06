/**
 * Liquidity Lab signal persistence — the "Live Signals" board's backing store.
 *
 * Every completed analysis (manual press, the Lab's 60s auto-refresh, the
 * board's watchlist scan) upserts ONE row per symbol+timeframe with the entry
 * signal and a compact pipeline snapshot. Re-reading the same setup keeps
 * `since` (when this exact direction+levels combo first appeared) and bumps
 * `runCount`; a changed setup resets `since` — so the board can show how long
 * each signal has stood. Failures are logged, never surfaced: the board is a
 * convenience view and must not break the analysis response.
 */

import { db, ensureTables } from '@/lib/db'
import type { LiquidityReport } from './types'

/** float equality with a relative tolerance (levels recompute across runs) */
const sameNum = (a: number | null, b: number | null): boolean => {
  if (a === b) return true
  if (a === null || b === null) return false
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false
  return Math.abs(a - b) <= Math.max(1e-9, Math.abs(a) * 1e-9)
}

export async function persistSignal(report: LiquidityReport): Promise<void> {
  try {
    await ensureTables()
    const e = report.entry
    const existing = await db.liquiditySignal.findUnique({
      where: { symbol_timeframe: { symbol: report.symbol, timeframe: report.timeframe } },
      select: { direction: true, entryLow: true, entryHigh: true, stop: true, target1: true, target2: true },
    })
    const unchanged =
      existing !== null &&
      existing.direction === e.direction &&
      sameNum(existing.entryLow, e.entryLow) &&
      sameNum(existing.entryHigh, e.entryHigh) &&
      sameNum(existing.stop, e.stop) &&
      sameNum(existing.target1, e.target1) &&
      sameNum(existing.target2, e.target2)

    const snapshot = {
      displayName: report.displayName,
      spot: report.spot,
      change24hPct: report.change24hPct,
      direction: e.direction,
      model: e.model,
      confidence: Math.round(e.confidence),
      entryLow: e.entryLow,
      entryHigh: e.entryHigh,
      stop: e.stop,
      target1: e.target1,
      target2: e.target2,
      riskReward: e.riskReward,
      trigger: e.trigger,
      invalidation: e.invalidation,
      evidence: JSON.stringify(e.evidence),
      blockers: JSON.stringify(e.blockers),
      structureTrend: report.structure.trend,
      movementVerdict: report.movement.verdict,
      flowScore: report.flow.score,
      asOf: new Date(report.asOf),
    }

    await db.liquiditySignal.upsert({
      where: { symbol_timeframe: { symbol: report.symbol, timeframe: report.timeframe } },
      create: { symbol: report.symbol, timeframe: report.timeframe, ...snapshot, since: new Date(), runCount: 1 },
      update: {
        ...snapshot,
        ...(unchanged ? { runCount: { increment: 1 } } : { since: new Date(), runCount: 1 }),
      },
    })
  } catch (err) {
    console.error('[liquidity/store] persistSignal failed:', err)
  }
}
