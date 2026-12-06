/**
 * GET /api/liquidity/signals — the Live Signals board feed.
 *
 * Returns the Liquidity Lab's latest persisted read per symbol (one row per
 * symbol on the locked 4H timeframe): tradeable setups first — LONG/SHORT by
 * confidence — then the symbols standing aside (NO_TRADE) by last run time.
 * Rows land here from ANY analysis run: a Lab press, its 60s auto-refresh, or
 * the board's watchlist scan (sent as sequential analyze GETs).
 */

import { NextRequest, NextResponse } from 'next/server'
import { SESSION_COOKIE, verifyToken } from '@/lib/auth'
import { db, ensureTables } from '@/lib/db'
import type { LiveSignalRow, LiveSignalsResponse } from '@/lib/liquidity/types'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await verifyToken(req.cookies.get(SESSION_COOKIE)?.value)
  if (!session?.id) return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })

  try {
    await ensureTables()
    const rows = await db.liquiditySignal.findMany({ orderBy: { updatedAt: 'desc' }, take: 200 })

    const signals: LiveSignalRow[] = rows.map((r) => ({
      symbol: r.symbol,
      displayName: r.displayName,
      timeframe: r.timeframe,
      direction: r.direction as LiveSignalRow['direction'],
      model: r.model,
      confidence: r.confidence,
      spot: r.spot,
      change24hPct: r.change24hPct,
      entryLow: r.entryLow,
      entryHigh: r.entryHigh,
      stop: r.stop,
      target1: r.target1,
      target2: r.target2,
      riskReward: r.riskReward,
      trigger: r.trigger,
      invalidation: r.invalidation,
      evidence: safeList(r.evidence),
      blockers: safeList(r.blockers),
      structureTrend: r.structureTrend,
      movementVerdict: r.movementVerdict,
      flowScore: r.flowScore,
      asOf: r.asOf?.toISOString() ?? null,
      since: r.since.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      runCount: r.runCount,
    }))

    // tradeable setups first (confidence desc), then standing-aside by recency
    signals.sort((a, b) => {
      const ta = a.direction === 'NO_TRADE' ? 1 : 0
      const tb = b.direction === 'NO_TRADE' ? 1 : 0
      if (ta !== tb) return ta - tb
      if (ta === 0) return (b.confidence ?? 0) - (a.confidence ?? 0)
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    })

    const body: LiveSignalsResponse = { ok: true, generatedAt: new Date().toISOString(), signals }
    return NextResponse.json(body)
  } catch (e) {
    console.error('[api/liquidity/signals] failed:', e)
    return NextResponse.json({ ok: false, error: 'could not load live signals' }, { status: 502 })
  }
}

/** stored JSON string[] → list (tolerates legacy/absent blobs) */
function safeList(json: string | null): string[] {
  if (!json) return []
  try {
    const v: unknown = JSON.parse(json)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}
