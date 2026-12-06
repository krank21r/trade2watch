import { NextRequest, NextResponse } from 'next/server'
import { db, ensureTables } from '@/lib/db'
import { evalLifecycle, type LifecycleInput } from '@/lib/signals/outcomes'
import { getTicker, getCandles } from '@/lib/market/providers'

export const dynamic = 'force-dynamic'

const OUTCOME_REFRESH_MS = 15 * 60 * 1000 // re-evaluate open positions at most every 15 min
const MAX_FETCHES = 6 // candle groups per request, to stay polite with data vendors
const STALE_MS = 6 * 60 * 1000 // a run stuck >6min is considered dead (same as run/[id] poll)

interface EvalRun {
  id: string
  symbol: string
  market: string
  displayName: string | null
  status: string
  direction: string | null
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

const hasPlan = (r: EvalRun) => r.entryLow !== null && r.entryHigh !== null && r.stop !== null && r.target1 !== null

/**
 * Lazy path-based evaluation — the honest scoreboard AND the position tracker.
 *
 * Candidate classes per request:
 *  1. MANAGED POSITIONS — rows occupying the symbol's position slot
 *     (lifecycle UNFILLED/ACTIVE/TP1_LOCKED) whose check is >15 min old. The
 *     candle walk moves the stop at T1, closes on stop/T2/breakeven, and
 *     expires dead bookkeeping — this is what frees the slot for new signals.
 *  2. LEGACY SPOT ROWS — pre-path rows (outcomeSource null) re-judged once
 *     from the real candle path.
 *  3. LEGACY T1-TERMINAL ROWS — rows graded when T1 still ended a trade; the
 *     lifecycle engine re-grades them so T1→breakeven/T2 continuations count.
 *  4. LEGACY OPEN ROWS — pre-lifecycle rows still open; the NEWEST per symbol
 *     is adopted as the managed position (it gains lifecycle columns), older
 *     concurrent opens keep being graded as history only.
 *
 * Candle fetches are grouped per symbol+timeframe (one vendor call covers the
 * whole group), budget-capped per request. The browser polls every 60s, so
 * any backlog converges within minutes of normal browsing.
 */
async function evaluateRuns(runs: EvalRun[], now: number) {
  const directional = runs.filter((r) => r.status === 'completed' && (r.direction === 'LONG' || r.direction === 'SHORT'))

  // newest legacy-open row per symbol+market — the adoptable managed candidate
  const newestLegacyOpenId = new Set<string>()
  {
    const seen = new Set<string>()
    for (const r of [...directional].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
      const key = `${r.symbol}|${r.market}`
      const legacyOpen =
        r.lifecycle === null &&
        r.closeReason === null &&
        !r.infoOnly &&
        (r.outcome === null || r.outcome === 'OPEN' || r.outcome === 'TARGET1_HIT')
      if (legacyOpen && !seen.has(key)) {
        seen.add(key)
        newestLegacyOpenId.add(r.id)
      }
    }
  }

  const isCandidate = (r: EvalRun) => {
    if (!hasPlan(r) || r.infoOnly) return false
    if (r.lifecycle !== null && LIVE_STATES.has(r.lifecycle)) {
      return !r.outcomeCheckedAt || now - r.outcomeCheckedAt.getTime() > OUTCOME_REFRESH_MS
    }
    if (r.lifecycle === null && r.closeReason === null) {
      // legacy rows that pre-date the lifecycle engine
      const stale = !r.outcomeCheckedAt || now - r.outcomeCheckedAt.getTime() > OUTCOME_REFRESH_MS
      if (r.outcomeSource === null) return true // never path-graded — one-time backfill
      if (r.outcome === 'TARGET1_HIT') return stale // T1-terminal era → re-grade
      if (r.outcome === null || r.outcome === 'OPEN') return stale
    }
    return false
  }

  const candidates = directional.filter(isCandidate)
  if (candidates.length === 0) return

  // group by symbol|market|timeframe — one candle fetch serves every run in it
  const groups = new Map<string, EvalRun[]>()
  for (const r of candidates) {
    const tf = r.timeframe || (r.market === 'crypto' ? '4h' : '1d')
    const key = `${r.symbol}|${r.market}|${tf}`
    const g = groups.get(key)
    if (g) g.push(r)
    else groups.set(key, [r])
  }

  let budget = MAX_FETCHES
  // oldest groups first — they distort the scoreboard the longest
  for (const [key, group] of [...groups.entries()].sort((a, b) => a[1][0].createdAt.getTime() - b[1][0].createdAt.getTime())) {
    if (budget <= 0) break
    budget--
    const [symbol, market, tf] = key.split('|')
    try {
      const candles = await getCandles(symbol, market === 'stock' ? 'stock' : 'crypto', tf)
      for (const r of group) {
        try {
          const input: LifecycleInput = {
            direction: r.direction,
            entryLow: r.entryLow,
            entryHigh: r.entryHigh,
            stop: r.stop,
            target1: r.target1,
            target2: r.target2,
            createdAt: r.createdAt,
            completedAt: r.completedAt,
          }
          const res = evalLifecycle(input, candles, now)

          let outcomePrice = res.outcomePrice
          if (res.outcome === 'OPEN') {
            try {
              const t = await getTicker(symbol, market === 'stock' ? 'stock' : 'crypto')
              outcomePrice = t.price
            } catch {
              /* keep the last candle close as fallback */
            }
          }

          const managed = r.lifecycle !== null || newestLegacyOpenId.has(r.id)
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
          await db.signalRun.update({ where: { id: r.id }, data })

          r.outcome = res.outcome
          r.outcomePrice = outcomePrice
          r.outcomeAt = res.outcomeAt
          r.outcomeCheckedAt = new Date()
          r.entryFilled = res.filled
          r.outcomeSource = 'path'
          if (managed) {
            r.lifecycle = res.state
            r.stopCurrent = res.stopCurrent
            r.t1HitAt = res.t1HitAt
            r.t2HitAt = res.t2HitAt
            r.closedAt = res.closedAt
            r.closeReason = res.closeReason
            r.exitPrice = res.exitPrice
            r.rMultiple = res.rMultiple
          }
        } catch {
          /* row-level failure — retry next read */
        }
      }
    } catch {
      // vendor unavailable — leave the group as-is, retry next read
    }
  }
}

/** The symbol's currently tracked position, for the UI's live banner. */
function activePositions(runs: EvalRun[]) {
  const byKey = new Map<string, EvalRun>()
  for (const r of runs) {
    if (r.status !== 'completed' || !r.direction || r.direction === 'NEUTRAL') continue
    if (r.infoOnly || r.lifecycle === null || !LIVE_STATES.has(r.lifecycle)) continue
    const key = `${r.symbol}|${r.market}`
    const cur = byKey.get(key)
    if (!cur || r.createdAt.getTime() > cur.createdAt.getTime()) byKey.set(key, r)
  }
  return [...byKey.values()]
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
    .map((r) => ({
      runId: r.id,
      symbol: r.symbol,
      market: r.market,
      displayName: r.displayName,
      direction: r.direction,
      state: r.lifecycle,
      t1Hit: r.t1HitAt !== null,
      entryLow: r.entryLow,
      entryHigh: r.entryHigh,
      stop: r.stop,
      stopCurrent: r.stopCurrent ?? r.stop,
      target1: r.target1,
      target2: r.target2,
      price: r.outcomePrice,
      createdAt: r.createdAt,
      outcomeCheckedAt: r.outcomeCheckedAt,
    }))
}

// GET /api/signals — recent signal history + live position tracking
export async function GET(req: NextRequest) {
  try {
    await ensureTables()

    // self-heal zombie rows (engine stall / serverless kill mid-run) so the
    // history list never shows endless "Running" entries — same sweep as the
    // per-run poll endpoint, just applied to the whole list on every read
    await db.signalRun.updateMany({
      where: { status: 'running', createdAt: { lt: new Date(Date.now() - STALE_MS) } },
      data: { status: 'failed', error: 'Run timed out (server restart or engine stall).', completedAt: new Date() },
    })

    const limit = Math.min(50, Math.max(1, Number(req.nextUrl.searchParams.get('limit') ?? 20)))
    // always evaluate a 500-deep window (matching the scoreboard) so open
    // positions and legacy rows converge even after they age out of the feed
    const runs: EvalRun[] = await db.signalRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: 500,
      select: {
        id: true,
        symbol: true,
        market: true,
        displayName: true,
        status: true,
        stage: true,
        progress: true,
        error: true,
        priceAtRun: true,
        change24h: true,
        regime: true,
        timeframe: true,
        direction: true,
        confidence: true,
        entryLow: true,
        entryHigh: true,
        stop: true,
        target1: true,
        target2: true,
        runner: true,
        riskReward: true,
        invalidation: true,
        planNote: true,
        source: true,
        lifecycle: true,
        stopCurrent: true,
        t1HitAt: true,
        t2HitAt: true,
        closedAt: true,
        closeReason: true,
        exitPrice: true,
        rMultiple: true,
        infoOnly: true,
        outcome: true,
        outcomeCheckedAt: true,
        outcomePrice: true,
        outcomeAt: true,
        entryFilled: true,
        outcomeSource: true,
        createdAt: true,
        completedAt: true,
      },
    })

    const now = Date.now()
    await evaluateRuns(runs, now)

    return NextResponse.json({
      runs: runs.slice(0, limit),
      activePositions: activePositions(runs),
    })
  } catch (e) {
    console.error('[api/signals] error:', e)
    return NextResponse.json({ error: 'Failed to load signals.' }, { status: 500 })
  }
}
