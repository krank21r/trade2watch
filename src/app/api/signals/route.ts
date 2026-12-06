import { NextRequest, NextResponse } from 'next/server'
import { db, ensureTables } from '@/lib/db'
import { getTicker, getCandles } from '@/lib/market/providers'
import { evalPathOutcome } from '@/lib/signals/outcomes'

export const dynamic = 'force-dynamic'

const OUTCOME_REFRESH_MS = 15 * 60 * 1000 // re-evaluate open outcomes at most every 15 min
const MAX_EVALUATIONS = 6 // per request, to stay polite with data vendors
const STALE_MS = 6 * 60 * 1000 // a run stuck >6min is considered dead (same as run/[id] poll)

/**
 * Lazy path-based outcome evaluation.
 *
 * Two candidate classes per request:
 *  1. LEGACY BACKFILL — runs resolved by the old current-price spot marker
 *     (outcomeSource null). They are re-judged once from the real candle path,
 *     which corrects the optimistic freeze bias of the old system.
 *  2. STALE OPEN — path-tracked runs still OPEN whose check is >15 min old.
 *
 * Budget-capped per request (the browser notifier polls every 60s, so the
 * whole backfill converges within minutes of normal browsing).
 */
async function evaluateOutcomes(
  runs: Array<{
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
    outcome: string | null
    outcomeCheckedAt: Date | null
    outcomeSource: string | null
    completedAt: Date | null
    createdAt: Date
  }>,
) {
  const now = Date.now()
  let budget = MAX_EVALUATIONS

  const isDirectional = (r: (typeof runs)[number]) =>
    r.status === 'completed' &&
    (r.direction === 'LONG' || r.direction === 'SHORT') &&
    r.entryLow !== null &&
    r.entryHigh !== null &&
    r.stop !== null &&
    r.target1 !== null

  // legacy rows first (oldest first — they distort the scoreboard the longest),
  // then stale OPEN rows
  const legacy = runs
    .filter((r) => isDirectional(r) && r.outcomeSource === null)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  const staleOpen = runs.filter(
    (r) =>
      isDirectional(r) &&
      r.outcomeSource === 'path' &&
      (!r.outcome || r.outcome === 'OPEN') &&
      (!r.outcomeCheckedAt || now - r.outcomeCheckedAt.getTime() > OUTCOME_REFRESH_MS),
  )

  for (const r of [...legacy, ...staleOpen]) {
    if (budget <= 0) break
    budget--
    try {
      const timeframe = r.timeframe || (r.market === 'crypto' ? '4h' : '1d')
      const candles = await getCandles(r.symbol, r.market === 'stock' ? 'stock' : 'crypto', timeframe)
      const res = evalPathOutcome(
        {
          direction: r.direction,
          entryLow: r.entryLow,
          entryHigh: r.entryHigh,
          stop: r.stop,
          target1: r.target1,
          createdAt: r.createdAt,
          completedAt: r.completedAt,
        },
        candles,
        now,
      )

      let outcomePrice = res.outcomePrice
      if (res.outcome === 'OPEN') {
        // OPEN rows carry the live quote so entry-zone alert distances stay fresh
        try {
          const t = await getTicker(r.symbol, r.market === 'stock' ? 'stock' : 'crypto')
          outcomePrice = t.price
        } catch {
          /* keep the last candle close as fallback */
        }
      }

      await db.signalRun.update({
        where: { id: r.id },
        data: {
          outcome: res.outcome,
          outcomePrice,
          outcomeAt: res.outcomeAt,
          entryFilled: res.entryFilled,
          outcomeSource: 'path',
          outcomeCheckedAt: new Date(),
        },
      })
      r.outcome = res.outcome
      r.outcomePrice = outcomePrice
      r.outcomeCheckedAt = new Date()
      r.outcomeAt = res.outcomeAt
      r.entryFilled = res.entryFilled
      r.outcomeSource = 'path'
    } catch {
      // vendor unavailable — leave outcome as-is, retry next read
    }
  }
}

// GET /api/signals — recent signal history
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
    const runs = await db.signalRun.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        symbol: true,
        market: true,
        displayName: true,
        status: true,
        stage: true,
        progress: true,
        direction: true,
        confidence: true,
        priceAtRun: true,
        entryLow: true,
        entryHigh: true,
        stop: true,
        target1: true,
        target2: true,
        riskReward: true,
        regime: true,
        timeframe: true,
        source: true,
        outcome: true,
        outcomeCheckedAt: true,
        outcomePrice: true,
        outcomeAt: true,
        entryFilled: true,
        outcomeSource: true,
        createdAt: true,
        completedAt: true,
        error: true,
      },
    })

    await evaluateOutcomes(runs as Parameters<typeof evaluateOutcomes>[0])

    return NextResponse.json({ runs })
  } catch (e) {
    console.error('[api/signals] error:', e)
    return NextResponse.json({ error: 'Failed to load signals.' }, { status: 500 })
  }
}
