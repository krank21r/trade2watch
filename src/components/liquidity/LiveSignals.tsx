'use client'

/**
 * Live Signals — the Liquidity Lab's accuracy-gated 4H setups, board-wide.
 *
 * Every Lab analysis run (a manual press, the Lab's 60s auto-refresh, or the
 * watchlist scan below) upserts one row per symbol server-side and lands here
 * automatically (GET /api/liquidity/signals). Tradeable LONG / SHORT setups
 * show first with the full plan — entry zone, stop, targets, trigger and the
 * evidence chain — followed by the symbols standing aside. "Scan watchlist"
 * runs the 5-stage pipeline across every symbol sequentially (polite to the
 * vendors) and the board refills as each result lands.
 * Research tool — not financial advice.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  ListOrdered,
  Loader2,
  Radar,
  Shield,
  Square,
  TriangleAlert,
  Zap,
} from 'lucide-react'
import { PINNED_SYMBOLS } from '@/lib/liquidity/symbols'
import { fmtPct, fmtPx } from '@/lib/liquidity/fmt'
import type { LiveSignalRow, LiveSignalsResponse } from '@/lib/liquidity/types'

// ─── constants ───────────────────────────────────────────────────────────────

const BOARD_REFRESH_MS = 30_000
/** breathe between scanned symbols — stay polite to the vendors */
const SCAN_GAP_MS = 400

/** thin custom scrollbar (same recipe as LiquidityLab / smc/ui.tsx) */
const SCROLL_CLS =
  'overflow-y-auto [scrollbar-width:thin] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-tv-line-strong'

const BULL_CHIP = 'border-bull/40 bg-bull/10 text-bull'
const BEAR_CHIP = 'border-bear/40 bg-bear/10 text-bear'
const MUTED_CHIP = 'border-tv-line bg-tv-panel2 text-tv-muted'

type BoardResponse = LiveSignalsResponse | { ok: false; error: string }

// ─── helpers ─────────────────────────────────────────────────────────────────

/** "2h 14m ago" style relative stamp */
const ago = (iso: string): string => {
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ${m % 60}m ago`
  return `${Math.floor(h / 24)}d ${h % 24}h ago`
}

const dirChipCls = (d: LiveSignalRow['direction']): string =>
  d === 'LONG' ? 'border-bull-line bg-bull-soft text-bull-ink' : d === 'SHORT' ? 'border-bear-line bg-bear-soft text-bear' : MUTED_CHIP

const trendChipCls = (t: string | null): string => (t === 'BULL' ? BULL_CHIP : t === 'BEAR' ? BEAR_CHIP : MUTED_CHIP)

const moveChipCls = (v: string | null): string =>
  v === null ? MUTED_CHIP : v.endsWith('_UP') ? BULL_CHIP : v.endsWith('_DOWN') ? BEAR_CHIP : MUTED_CHIP

function Chip({ children, cls = MUTED_CHIP }: { children: ReactNode; cls?: string }) {
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-semibold ${cls}`}>
      {children}
    </span>
  )
}

/** tiny-uppercase-label level cell (same recipe as LiquidityLab) */
function LevelCell({ label, value, cls = 'text-tv-ink', sub }: { label: string; value: string; cls?: string; sub?: string }) {
  return (
    <div className="rounded-lg border border-tv-line bg-tv-panel2/40 px-2.5 py-1.5">
      <div className="text-[10px] font-semibold uppercase tracking-wider text-tv-muted2">{label}</div>
      <div className={`text-[12.5px] font-bold tabular-nums ${cls}`}>{value}</div>
      {sub && <div className="text-[10px] tabular-nums text-tv-muted">{sub}</div>}
    </div>
  )
}

// ─── the board ───────────────────────────────────────────────────────────────

export default function LiveSignals({ onSelectSymbol }: { onSelectSymbol?: (symbol: string) => void }) {
  const [signals, setSignals] = useState<LiveSignalRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loadedAt, setLoadedAt] = useState<Date | null>(null)

  // watchlist scan — non-null = running
  const [scan, setScan] = useState<{ current: string; done: number; total: number; ok: number; failed: number } | null>(null)
  const stopScanRef = useRef(false)
  const mounted = useRef(true)
  const autoScanned = useRef(false)

  const scanning = scan !== null
  const tradeable = useMemo(() => signals.filter((s) => s.direction !== 'NO_TRADE'), [signals])
  const standing = useMemo(() => signals.filter((s) => s.direction === 'NO_TRADE'), [signals])
  /** scan the pinned list + anything the user has ever analyzed (persisted rows) */
  const scanList = useMemo(() => Array.from(new Set<string>([...PINNED_SYMBOLS, ...signals.map((s) => s.symbol)])), [signals])

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/liquidity/signals', { cache: 'no-store' })
      const body = (await res.json()) as BoardResponse
      if (!mounted.current) return
      if (!res.ok || body.ok !== true) throw new Error(body.ok === false && body.error ? body.error : 'could not load live signals')
      setSignals(body.signals)
      setLoadedAt(new Date())
      setError(null)
    } catch (e) {
      if (!mounted.current) return
      setError(e instanceof Error && e.message ? e.message : 'could not load live signals')
    } finally {
      if (mounted.current) {
        setLoaded(true)
        setLoading(false)
      }
    }
  }, [])

  /** sequential analyze across the watchlist — each result persists server-side and refills the board */
  const runScan = useCallback(
    async (symbols: string[]) => {
      if (symbols.length === 0) return
      stopScanRef.current = false
      setScan({ current: symbols[0], done: 0, total: symbols.length, ok: 0, failed: 0 })
      let ok = 0
      let failed = 0
      for (let i = 0; i < symbols.length; i++) {
        if (stopScanRef.current || !mounted.current) break
        const sym = symbols[i]
        setScan({ current: sym, done: i, total: symbols.length, ok, failed })
        try {
          const res = await fetch(`/api/liquidity/analyze?symbol=${encodeURIComponent(sym)}`, { cache: 'no-store' })
          if (res.ok) ok++
          else failed++
        } catch {
          failed++
        }
        if (!mounted.current) return
        setScan({ current: sym, done: i + 1, total: symbols.length, ok, failed })
        await load() // progressive board fill
        if (i < symbols.length - 1 && !stopScanRef.current) await new Promise((r) => setTimeout(r, SCAN_GAP_MS))
      }
      if (!mounted.current) return
      setScan(null)
      await load()
    },
    [load],
  )

  useEffect(() => {
    mounted.current = true
    void load()
    return () => {
      mounted.current = false
      stopScanRef.current = true
    }
  }, [load])

  // board poll — 30s, quiet while hidden or stopping (the scan reloads progressively)
  useEffect(() => {
    const iv = setInterval(() => {
      if (stopScanRef.current || document.hidden) return
      void load()
    }, BOARD_REFRESH_MS)
    return () => clearInterval(iv)
  }, [load])

  // first visit on an empty board → auto-scan the watchlist so the page is never blank
  useEffect(() => {
    if (autoScanned.current || !loaded || loading || scanning || signals.length > 0 || scanList.length === 0) return
    autoScanned.current = true
    void runScan(scanList)
  }, [loaded, loading, scanning, signals.length, scanList, runScan])

  return (
    <div className="mx-auto flex w-full max-w-[1400px] flex-col gap-4 px-4 py-5 sm:px-6 sm:py-6">
      {/* ── page header + actions ───────────────────────────────────────────── */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold tracking-tight text-tv-ink">Live Signals</h1>
          <p className="text-[11.5px] text-tv-muted">
            The Liquidity Lab&apos;s accuracy-gated 4H setups across the watchlist — every analysis run lands here
            automatically. Tradeable LONG / SHORT plans first, symbols standing aside below.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <button
            suppressHydrationWarning
            onClick={() => void runScan(scanList)}
            disabled={scanning}
            className="btn gap-1.5 rounded-xl bg-bull px-4 py-2 text-[12px] font-semibold text-white hover:bg-bull-deep active:bg-bull-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            {scanning ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Radar className="h-3.5 w-3.5" aria-hidden />}
            {scanning ? `Scanning ${scan?.current ?? ''} (${Math.min((scan?.done ?? 0) + 1, scan?.total ?? 0)}/${scan?.total ?? 0})` : 'Scan watchlist'}
          </button>
          {scanning && (
            <button
              suppressHydrationWarning
              onClick={() => {
                stopScanRef.current = true
              }}
              className="btn inline-flex items-center gap-1.5 rounded-xl border border-tv-line bg-tv-panel2 px-3 py-2 text-[12px] font-semibold text-tv-muted hover:text-tv-ink"
            >
              <Square className="h-3 w-3" aria-hidden /> Stop
            </button>
          )}
          <div className="leading-tight">
            <div className="text-[11px] text-tv-muted" suppressHydrationWarning>
              {loadedAt ? `board ${loadedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : loading ? 'loading…' : 'not loaded'}
              {scanning && (
                <span className="ml-1.5 inline-flex items-center gap-1 font-semibold text-bull">
                  <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                  scanning
                </span>
              )}
            </div>
            <div className="text-[10px] text-tv-muted2">auto every 30s</div>
          </div>
        </div>
      </div>

      {/* ── error — warn strip; stale rows stay visible below ────────────────── */}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-2xl border border-warn-line bg-warn-soft p-3.5">
          <TriangleAlert className="h-4 w-4 shrink-0 text-warn" aria-hidden />
          <p className="min-w-0 flex-1 text-[11.5px] font-semibold text-warn">Live board failed to load — {error}</p>
          <button
            suppressHydrationWarning
            onClick={() => void load()}
            className="btn rounded-xl border border-warn-line bg-tv-panel px-3 py-1.5 text-[11.5px] font-semibold text-warn hover:bg-warn/10"
          >
            Retry
          </button>
        </div>
      )}

      {/* ── first-load spinner ──────────────────────────────────────────────── */}
      {!loaded && loading && (
        <div role="status" className="flex items-center justify-center gap-2 rounded-2xl border border-tv-line bg-tv-panel p-8 text-[12px] text-tv-muted">
          <Loader2 className="h-4 w-4 animate-spin text-bull" aria-hidden />
          Loading the live board…
        </div>
      )}

      {/* ── summary strip ───────────────────────────────────────────────────── */}
      {signals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2" role="status">
          <Chip cls={BULL_CHIP}>
            <ArrowUpRight className="h-3 w-3" aria-hidden />
            {tradeable.filter((s) => s.direction === 'LONG').length} long
          </Chip>
          <Chip cls={BEAR_CHIP}>
            <ArrowDownRight className="h-3 w-3" aria-hidden />
            {tradeable.filter((s) => s.direction === 'SHORT').length} short
          </Chip>
          <Chip cls={MUTED_CHIP}>{standing.length} standing aside</Chip>
          <span className="text-[10px] text-tv-muted2">sorted by confidence — setups first</span>
        </div>
      )}

      {/* ── empty state ─────────────────────────────────────────────────────── */}
      {loaded && !loading && signals.length === 0 && !scanning && (
        <div className="rounded-xl border border-dashed border-tv-line bg-tv-panel2/40 px-3 py-6 text-center text-[11.5px] text-tv-muted">
          No live signals yet — every Liquidity Lab analysis lands here automatically. Press{' '}
          <span className="font-bold text-tv-ink">Scan watchlist</span> to run the full board now.
        </div>
      )}

      {/* ── tradeable setups — LONG/SHORT first, confidence-sorted ──────────── */}
      {tradeable.length > 0 && (
        <section aria-label="Tradeable setups" className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {tradeable.map((row) => (
            <TradeCard key={row.symbol} row={row} onOpen={() => onSelectSymbol?.(row.symbol)} />
          ))}
        </section>
      )}

      {/* ── standing aside — compact, no qualifying setup ───────────────────── */}
      {standing.length > 0 && (
        <section aria-label="Standing aside" className="flex flex-col gap-2">
          <h2 className="text-[10.5px] font-semibold uppercase tracking-wider text-tv-muted2">
            Standing aside — no setup cleared the accuracy gates
          </h2>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {standing.map((row) => (
              <StandAsideCard key={row.symbol} row={row} onOpen={() => onSelectSymbol?.(row.symbol)} />
            ))}
          </div>
        </section>
      )}

      {/* ── footer note ─────────────────────────────────────────────────────── */}
      <p className="text-[10px] text-tv-muted2">
        Rows update from the Liquidity Lab&apos;s 4H pipeline on every run. &quot;live&quot; = how long the exact setup has stood ·
        &quot;run&quot; = last analysis. Research tool — not financial advice.
      </p>
    </div>
  )
}

// ─── tradeable card — the full plan ──────────────────────────────────────────

function TradeCard({ row, onOpen }: { row: LiveSignalRow; onOpen: () => void }) {
  const isLong = row.direction === 'LONG'
  const [evOpen, setEvOpen] = useState(false)

  const entryMid = row.entryLow !== null && row.entryHigh !== null ? (row.entryLow + row.entryHigh) / 2 : null
  const inZone = row.spot !== null && row.entryLow !== null && row.entryHigh !== null && row.spot >= row.entryLow && row.spot <= row.entryHigh
  const distPct = entryMid !== null && row.spot ? ((entryMid - row.spot) / row.spot) * 100 : null
  const distHint = inZone
    ? 'price inside the zone now'
    : distPct !== null
      ? `${Math.abs(distPct).toFixed(1)}% ${distPct >= 0 ? 'above' : 'below'} spot`
      : undefined

  return (
    <article className={`flex min-w-0 flex-col gap-3 rounded-2xl border bg-tv-panel p-4 ${isLong ? 'border-bull-line' : 'border-bear-line'}`}>
      {/* head — symbol + direction pill */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[15px] font-bold tracking-tight text-tv-ink">{row.symbol}</span>
        {row.displayName && <span className="text-[11px] text-tv-muted2">{row.displayName}</span>}
        <span
          className={`ml-auto inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-bold uppercase tracking-wide ${dirChipCls(row.direction)}`}
        >
          {isLong ? <ArrowUpRight className="h-3.5 w-3.5" aria-hidden /> : <ArrowDownRight className="h-3.5 w-3.5" aria-hidden />}
          {row.direction}
        </span>
      </div>

      {/* pipeline context chips */}
      <div className="flex flex-wrap items-center gap-1.5">
        {row.model && row.model !== 'NONE' && <Chip cls={isLong ? BULL_CHIP : BEAR_CHIP}>{row.model.replace(/_/g, ' ').toLowerCase()}</Chip>}
        {row.confidence !== null && <Chip cls={isLong ? BULL_CHIP : BEAR_CHIP}>conf {row.confidence}%</Chip>}
        {row.structureTrend && <Chip cls={trendChipCls(row.structureTrend)}>{row.structureTrend}</Chip>}
        {row.movementVerdict && <Chip cls={moveChipCls(row.movementVerdict)}>{row.movementVerdict.replace(/_/g, ' ').toLowerCase()}</Chip>}
      </div>

      {/* spot strip */}
      <div className="flex items-center justify-between gap-2 rounded-lg border border-tv-line bg-tv-panel2/60 px-2.5 py-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-tv-muted2">Spot</span>
        <span className="text-[13px] font-bold tabular-nums tracking-tight text-tv-ink">{fmtPx(row.spot ?? Number.NaN)}</span>
        {row.change24hPct !== null ? (
          <Chip cls={row.change24hPct >= 0 ? BULL_CHIP : BEAR_CHIP}>
            {row.change24hPct >= 0 ? <ArrowUpRight className="h-3 w-3" aria-hidden /> : <ArrowDownRight className="h-3 w-3" aria-hidden />}
            {fmtPct(row.change24hPct)} 24h
          </Chip>
        ) : (
          <span className="text-[10px] tabular-nums text-tv-muted2">24h —</span>
        )}
      </div>

      {/* the plan */}
      <div className="grid grid-cols-2 gap-2">
        <LevelCell label="Entry zone" value={row.entryLow !== null && row.entryHigh !== null ? `${fmtPx(row.entryLow)}–${fmtPx(row.entryHigh)}` : '—'} sub={distHint} />
        <LevelCell label="Stop" value={fmtPx(row.stop ?? Number.NaN)} cls="text-bear" />
        <LevelCell label="Target 1" value={fmtPx(row.target1 ?? Number.NaN)} cls="text-bull" sub={row.riskReward ?? undefined} />
        <LevelCell label="Target 2" value={fmtPx(row.target2 ?? Number.NaN)} cls="text-bull" />
      </div>

      {row.trigger && (
        <p className="flex items-start gap-1.5 rounded-lg border border-warn-line bg-warn-soft px-2.5 py-1.5 text-[11px] font-semibold leading-snug text-warn">
          <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Trigger: {row.trigger}</span>
        </p>
      )}
      {row.invalidation && (
        <p className="flex items-start gap-1.5 rounded-lg border border-bear-line bg-bear-soft px-2.5 py-1.5 text-[11px] font-semibold leading-snug text-bear">
          <Shield className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          <span>Invalidation: {row.invalidation}</span>
        </p>
      )}

      {/* evidence chain — collapsible, the pipeline step by step */}
      {row.evidence.length > 0 && (
        <div>
          <button
            suppressHydrationWarning
            onClick={() => setEvOpen((v) => !v)}
            aria-expanded={evOpen}
            className="btn flex w-full items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-tv-muted2 hover:text-tv-ink"
          >
            <ListOrdered className="h-3.5 w-3.5" aria-hidden />
            Evidence chain ({row.evidence.length})
            {evOpen ? <ChevronUp className="ml-auto h-3.5 w-3.5" aria-hidden /> : <ChevronDown className="ml-auto h-3.5 w-3.5" aria-hidden />}
          </button>
          {evOpen && (
            <ol className={`mt-1.5 flex max-h-44 flex-col gap-1.5 border-l-2 border-tv-line pl-3 pr-1 ${SCROLL_CLS}`}>
              {row.evidence.map((step, i) => (
                <li key={i} className="flex items-start gap-2 text-[11px] leading-snug text-tv-muted">
                  <span
                    aria-hidden
                    className="mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-tv-line bg-tv-panel2 text-[10px] font-bold text-tv-ink"
                  >
                    {i + 1}
                  </span>
                  <span className="min-w-0">{step}</span>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {/* footer — age accounting + jump into the Lab */}
      <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-tv-div pt-2.5 text-[10px] text-tv-muted2">
        <span className="font-semibold uppercase">{row.timeframe}</span>
        <span aria-hidden>·</span>
        <span title={`first seen ${new Date(row.since).toLocaleString()}`} suppressHydrationWarning>
          live {ago(row.since)}
        </span>
        <span aria-hidden>·</span>
        <span title={`last run ${new Date(row.updatedAt).toLocaleString()}`} suppressHydrationWarning>
          run {ago(row.updatedAt)}
        </span>
        {row.runCount > 1 && (
          <>
            <span aria-hidden>·</span>
            <span title={`${row.runCount} runs reproduced this exact setup`}>×{row.runCount}</span>
          </>
        )}
        <button
          suppressHydrationWarning
          onClick={onOpen}
          className="btn ml-auto inline-flex items-center gap-1 font-semibold text-bull hover:text-bull-ink"
        >
          Liquidity Lab <ExternalLink className="h-3 w-3" aria-hidden />
        </button>
      </div>
    </article>
  )
}

// ─── standing-aside card — compact ───────────────────────────────────────────

function StandAsideCard({ row, onOpen }: { row: LiveSignalRow; onOpen: () => void }) {
  const why = row.blockers[0] ?? 'No setup cleared the accuracy gates'
  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-tv-line bg-tv-panel2/40 p-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[12.5px] font-bold text-tv-ink">{row.symbol}</span>
        <Chip>no trade</Chip>
        {row.structureTrend && <Chip cls={trendChipCls(row.structureTrend)}>{row.structureTrend}</Chip>}
        <span className="ml-auto text-[10px] text-tv-muted2" suppressHydrationWarning>
          {ago(row.updatedAt)}
        </span>
      </div>
      <p className="line-clamp-2 text-[11px] leading-snug text-tv-muted">{why}</p>
      <button suppressHydrationWarning onClick={onOpen} className="btn self-start text-[10.5px] font-semibold text-bull hover:text-bull-ink">
        open in Liquidity Lab →
      </button>
    </div>
  )
}
