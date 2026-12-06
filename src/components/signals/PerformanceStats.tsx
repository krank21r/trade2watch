'use client'

import { useEffect, useState } from 'react'
import { Gauge, RefreshCw } from 'lucide-react'

interface Group {
  resolved: number
  wins: number
  losses: number
  open: number
  expired: number
  winRate: number | null
  avgWinR: number | null
}

interface StatsPayload {
  totals: {
    completed: number
    directional: number
    standAside: number
    standAsideRate: number | null
    resolved: number
    wins: number
    losses: number
    open: number
    expired: number
    winRate: number | null
    avgWinR: number | null
    expectancyR: number | null
    pathShare: number | null
    entryFillRate: number | null
    window: { from: string | null; to: string | null }
  }
  confidence: Array<{ bucket: string } & Group>
  bySymbol: Array<{ key: string } & Group>
  byRegime: Array<{ key: string } & Group>
}

const pctLabel = (v: number | null | undefined, digits = 0) =>
  v === null || v === undefined ? '—' : `${(v * 100).toFixed(digits)}%`

const rLabel = (v: number | null | undefined) =>
  v === null || v === undefined ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}R`

function rateColor(winRate: number | null): string {
  if (winRate === null) return 'var(--tv-muted)'
  if (winRate >= 0.6) return 'var(--bull)'
  if (winRate >= 0.45) return 'var(--warn)'
  return 'var(--bear)'
}

/** compact labelled row: name · n trades · win-rate bar */
function RateRow({ label, resolved, wins, winRate, open }: { label: string; resolved: number; wins: number; winRate: number | null; open: number }) {
  const w = winRate ?? 0
  return (
    <div className="flex items-center gap-2.5 py-1" title={`${wins}W / ${resolved - wins}L · ${open} open`}>
      <span className="w-20 shrink-0 truncate text-[11.5px] font-medium text-tv-ink">{label}</span>
      <span className="w-10 shrink-0 text-[10.5px] tabular-nums text-tv-muted">{resolved > 0 ? `${resolved} res` : `${open} open`}</span>
      <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-tv-panel2">
        <div className="h-full rounded-full transition-all" style={{ width: `${resolved > 0 ? Math.max(4, w * 100) : 0}%`, background: rateColor(winRate) }} />
      </div>
      <span className="w-12 shrink-0 text-right text-[11px] font-semibold tabular-nums" style={{ color: rateColor(winRate) }}>
        {pctLabel(winRate)}
      </span>
    </div>
  )
}

export function PerformanceStats() {
  const [stats, setStats] = useState<StatsPayload | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const res = await fetch('/api/signals/stats', { cache: 'no-store' })
        if (!res.ok) throw new Error(String(res.status))
        const d = (await res.json()) as StatsPayload
        if (alive) {
          setStats(d)
          setFailed(false)
        }
      } catch {
        if (alive) setFailed(true)
      }
    }
    void load()
    const h = setInterval(load, 60_000)
    return () => {
      alive = false
      clearInterval(h)
    }
  }, [])

  const t = stats?.totals

  return (
    <section
      aria-label="Desk performance"
      className="rounded-2xl border border-tv-line bg-tv-panel shadow-sm p-4 sm:p-5"
    >
      <div className="flex items-center gap-2.5 mb-3">
        <span
          className="h-8 w-8 rounded-xl bg-tv-panel2 border border-tv-line text-tv-muted inline-flex items-center justify-center"
          aria-hidden="true"
        >
          <Gauge className="h-4 w-4" />
        </span>
        <h3 className="text-sm font-semibold tracking-tight text-tv-ink">Desk performance</h3>
        {stats && (
          <span className="ml-auto inline-flex items-center gap-1 text-[10.5px] text-tv-muted2 tabular-nums" title="Recomputed live from candle-path outcomes">
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            {stats.totals.window.from ? `${stats.totals.window.from.slice(0, 10)} → ${stats.totals.window.to.slice(0, 10)}` : ''}
          </span>
        )}
      </div>

      {!stats && !failed && <p className="px-1 py-6 text-center text-xs text-tv-muted">Computing the scoreboard…</p>}
      {failed && !stats && <p className="px-1 py-6 text-center text-xs text-tv-muted">Stats unavailable right now.</p>}

      {stats && t && (
        <>
          {/* headline */}
          <div className="grid grid-cols-2 gap-2.5 mb-4">
            <div className="rounded-xl border border-tv-line bg-tv-panel2/60 px-3 py-2.5">
              <p className="text-[10.5px] uppercase tracking-wide text-tv-muted2">Win rate</p>
              <p className="text-xl font-bold tabular-nums" style={{ color: rateColor(t.winRate) }}>
                {pctLabel(t.winRate)}
              </p>
              <p className="text-[10.5px] text-tv-muted tabular-nums">
                {t.wins}W / {t.losses}L
              </p>
            </div>
            <div className="rounded-xl border border-tv-line bg-tv-panel2/60 px-3 py-2.5">
              <p className="text-[10.5px] uppercase tracking-wide text-tv-muted2">Expectancy</p>
              <p
                className="text-xl font-bold tabular-nums"
                style={{ color: (t.expectancyR ?? 0) > 0 ? 'var(--bull)' : (t.expectancyR ?? 0) < 0 ? 'var(--bear)' : 'var(--tv-muted)' }}
              >
                {rLabel(t.expectancyR)}
              </p>
              <p className="text-[10.5px] text-tv-muted">per resolved trade</p>
            </div>
            <div className="rounded-xl border border-tv-line bg-tv-panel2/60 px-3 py-2.5">
              <p className="text-[10.5px] uppercase tracking-wide text-tv-muted2">Avg win</p>
              <p className="text-xl font-bold tabular-nums text-tv-ink">{rLabel(t.avgWinR)}</p>
              <p className="text-[10.5px] text-tv-muted">blended managed R · stop −1R</p>
            </div>
            <div className="rounded-xl border border-tv-line bg-tv-panel2/60 px-3 py-2.5">
              <p className="text-[10.5px] uppercase tracking-wide text-tv-muted2">Sample</p>
              <p className="text-xl font-bold tabular-nums text-tv-ink">{t.resolved}</p>
              <p className="text-[10.5px] text-tv-muted tabular-nums">
                {t.open} open · {t.expired} expired
              </p>
            </div>
          </div>

          {/* breakdowns — stacked: the panel lives in a narrow column */}
          <div className="grid grid-cols-1 gap-y-3">
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-wide text-tv-muted2 mb-0.5">By symbol</p>
              {stats.bySymbol.map((g) => (
                <RateRow key={g.key} label={g.key} resolved={g.resolved} wins={g.wins} winRate={g.winRate} open={g.open} />
              ))}
            </div>
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-wide text-tv-muted2 mb-0.5">By desk confidence</p>
              {stats.confidence.map((g) => (
                <RateRow key={g.bucket} label={g.bucket} resolved={g.resolved} wins={g.wins} winRate={g.winRate} open={g.open} />
              ))}
            </div>
            <div>
              <p className="text-[10.5px] font-semibold uppercase tracking-wide text-tv-muted2 mb-0.5">By regime</p>
              {stats.byRegime.map((g) => (
                <RateRow
                  key={g.key}
                  label={g.key === 'TRENDING_UP' ? 'Trending up' : g.key === 'TRENDING_DOWN' ? 'Trending down' : g.key === 'RANGING' ? 'Ranging' : g.key}
                  resolved={g.resolved}
                  wins={g.wins}
                  winRate={g.winRate}
                  open={g.open}
                />
              ))}
            </div>
          </div>

          <p className="mt-3 text-[10.5px] leading-relaxed text-tv-muted2">
            Positions are tracked from the real 4H candle path: TP1 hit banks half and moves the stop to entry (safe); the
            trade then exits at T2, at breakeven, or at the original stop. R is blended (half at T1 + half at exit); losses
            −1R; same-candle ambiguity always counts worst-case; unfilled entry zones never count as wins. Reversal closes
            (opposite signal) exit at market.
            {t.pathShare !== null && ` ${Math.round((t.pathShare ?? 0) * 100)}% of resolved outcomes are path-tracked.`}{' '}
            {t.standAsideRate !== null && `Desk stood aside on ${Math.round((t.standAsideRate ?? 0) * 100)}% of runs.`}
            {t.entryFillRate !== null && ` Entry zone was reached on ${Math.round((t.entryFillRate ?? 0) * 100)}% of tracked plans.`}
          </p>
        </>
      )}
    </section>
  )
}
