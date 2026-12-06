import { NextResponse } from 'next/server'
import { db, ensureTables } from '@/lib/db'
import { realizedR, isWinR } from '@/lib/signals/outcomes'

export const dynamic = 'force-dynamic'

const STALE_MS = 6 * 60 * 1000 // zombie sweep, same as the history route

const TERMINAL = new Set(['STOP_HIT', 'TARGET2_HIT', 'BREAKEVEN_EXIT', 'REVERSAL_EXIT', 'TARGET1_HIT'])

interface CompactRun {
  symbol: string
  direction: string | null
  confidence: number | null
  regime: string | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  target2: number | null
  outcome: string | null
  rMultiple: number | null
  entryFilled: boolean | null
  outcomeSource: string | null
  infoOnly: boolean
  createdAt: Date
}

interface Group {
  resolved: number
  wins: number
  losses: number
  open: number
  expired: number
  winRate: number | null
  avgWinR: number | null
}

/** Stored blended R (new rows) with legacy plan-level fallback. */
const tradeR = (r: CompactRun): number | null =>
  typeof r.rMultiple === 'number' ? r.rMultiple : realizedR(r)

function group(rs: CompactRun[]): Group {
  const resolved = rs.filter((r) => TERMINAL.has(r.outcome ?? ''))
  const wins = resolved.filter((r) => isWinR(r.outcome, tradeR(r)))
  const winR = wins.map(tradeR).filter((v): v is number => v !== null)
  const n = resolved.length
  return {
    resolved: n,
    wins: wins.length,
    losses: n - wins.length,
    open: rs.filter((r) => !r.outcome || r.outcome === 'OPEN').length,
    expired: rs.filter((r) => r.outcome === 'EXPIRED').length,
    winRate: n > 0 ? wins.length / n : null,
    avgWinR: winR.length > 0 ? winR.reduce((a, b) => a + b, 0) / winR.length : null,
  }
}

function pct(v: number | null): number | null {
  return v === null ? null : Math.round(v * 1000) / 1000
}

// GET /api/signals/stats — the desk's honest scoreboard (managed-trade R:
// half banked at T1, half at the exit — stop-out −1R, T1→breakeven ≥ +1R,
// T1→T2 ≥ +2.75R)
export async function GET() {
  try {
    await ensureTables()

    await db.signalRun.updateMany({
      where: { status: 'running', createdAt: { lt: new Date(Date.now() - STALE_MS) } },
      data: { status: 'failed', error: 'Run timed out (server restart or engine stall).', completedAt: new Date() },
    })

    const runs: CompactRun[] = await db.signalRun.findMany({
      where: { status: 'completed' },
      orderBy: { createdAt: 'desc' },
      take: 500, // every completed run the desk has ever produced
      select: {
        symbol: true,
        direction: true,
        confidence: true,
        regime: true,
        entryLow: true,
        entryHigh: true,
        stop: true,
        target1: true,
        target2: true,
        outcome: true,
        rMultiple: true,
        entryFilled: true,
        outcomeSource: true,
        infoOnly: true,
        createdAt: true,
      },
    })

    // info-only rows are analyses, not positions — they never enter the scoreboard
    const directional = runs.filter(
      (r) => (r.direction === 'LONG' || r.direction === 'SHORT') && !r.infoOnly,
    )
    const standAside = runs.filter((r) => r.direction === 'NEUTRAL' && !r.infoOnly).length

    const total = group(directional)
    const rList = directional
      .filter((r) => TERMINAL.has(r.outcome ?? ''))
      .map(tradeR)
      .filter((v): v is number => v !== null)
    const resolvedCount = total.resolved
    const expectancyR =
      resolvedCount > 0 && rList.length > 0
        ? rList.reduce((a, b) => a + b, 0) / resolvedCount
        : null

    const pathEvaluated = directional.filter((r) => r.outcomeSource === 'path')
    const pathResolved = pathEvaluated.filter((r) => r.outcome && r.outcome !== 'OPEN').length
    const fillKnown = pathEvaluated.filter((r) => r.entryFilled !== null)
    const entryFillRate = fillKnown.length > 0 ? fillKnown.filter((r) => r.entryFilled).length / fillKnown.length : null

    // confidence buckets — does the desk's own conviction score predict outcomes?
    const buckets: Array<{ bucket: string; lo: number; hi: number }> = [
      { bucket: '≥ 85', lo: 85, hi: 101 },
      { bucket: '75–84', lo: 75, hi: 85 },
      { bucket: '70–74', lo: 70, hi: 75 },
      { bucket: '< 70', lo: 0, hi: 70 },
    ]
    const confidence = buckets
      .map((b) => ({
        bucket: b.bucket,
        ...group(directional.filter((r) => (r.confidence ?? 0) >= b.lo && (r.confidence ?? 0) < b.hi)),
      }))
      .filter((g) => g.resolved > 0 || g.open > 0)

    // per-symbol + per-regime breakdowns — one symbol / one regime hides risk
    const collect = (key: 'symbol' | 'regime') => {
      const map = new Map<string, CompactRun[]>()
      for (const r of directional) {
        const k = r[key] ?? 'unknown'
        map.set(k, [...(map.get(k) ?? []), r])
      }
      return [...map.entries()]
        .map(([k, rs]) => ({ key: k, ...group(rs) }))
        .sort((a, b) => b.resolved + b.open - (a.resolved + a.open))
    }

    return NextResponse.json({
      totals: {
        completed: runs.length,
        directional: directional.length,
        standAside,
        standAsideRate: runs.length > 0 ? pct(standAside / runs.length) : null,
        resolved: resolvedCount,
        wins: total.wins,
        losses: total.losses,
        open: total.open,
        expired: total.expired,
        winRate: pct(total.winRate),
        avgWinR: total.avgWinR === null ? null : Math.round(total.avgWinR * 100) / 100,
        expectancyR: expectancyR === null ? null : Math.round(expectancyR * 100) / 100,
        pathShare: resolvedCount > 0 ? pct(pathResolved / resolvedCount) : null,
        entryFillRate: entryFillRate === null ? null : pct(entryFillRate),
        window: {
          from: runs.length ? runs[runs.length - 1].createdAt.toISOString() : null,
          to: runs.length ? runs[0].createdAt.toISOString() : null,
        },
      },
      confidence,
      bySymbol: collect('symbol'),
      byRegime: collect('regime'),
    })
  } catch (e) {
    console.error('[api/signals/stats] error:', e)
    return NextResponse.json({ error: 'Failed to compute stats.' }, { status: 500 })
  }
}
