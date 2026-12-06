'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { SignalCard } from './SignalCard'
import { PipelinePanel } from './PipelinePanel'
import { ReportsPanel } from './ReportsPanel'
import { PerformanceStats } from './PerformanceStats'
import { fmtPrice, type SignalRunDetail, type SignalRunRow } from './types'
import { detailToRow, loadLocalRuns, persistRuns, saveRunsMerged, upsertLocalRun } from '@/lib/signals/run-store'
import { useToast } from '@/hooks/use-toast'
import { scopedGetJson, scopedSetJson } from '@/lib/user-scope'
import { Bell, BellOff, Bitcoin, Bot, Clock, Crosshair, History, TrendingUp } from 'lucide-react'

const QUICK_PICKS: Array<{ symbol: string; market: 'crypto' | 'stock'; label: string }> = [
  { symbol: 'BTC', market: 'crypto', label: 'BTC' },
  { symbol: 'ETH', market: 'crypto', label: 'ETH' },
  { symbol: 'SOL', market: 'crypto', label: 'SOL' },
  { symbol: 'AAPL', market: 'stock', label: 'AAPL' },
  { symbol: 'TSLA', market: 'stock', label: 'TSLA' },
  { symbol: 'NVDA', market: 'stock', label: 'NVDA' },
]

function outcomeChip(outcome?: string | null): { label: string; color: string } {
  switch (outcome) {
    case 'TARGET2_HIT':
      return { label: 'T2 hit', color: 'var(--bull)' }
    case 'TARGET1_HIT':
      return { label: 'T1 hit', color: 'var(--bull)' } // legacy single-shot grading
    case 'STOP_HIT':
      return { label: 'Stopped', color: 'var(--bear)' }
    case 'BREAKEVEN_EXIT':
      return { label: 'Breakeven', color: 'var(--warn)' }
    case 'REVERSAL_EXIT':
      return { label: 'Reversed', color: 'var(--warn)' }
    case 'EXPIRED':
      return { label: 'Expired', color: 'var(--tv-muted2)' }
    case 'INVALIDATED':
      return { label: 'Invalidated', color: 'var(--warn)' }
    default:
      return { label: 'Open', color: 'var(--tv-muted)' }
  }
}

const CLOSE_LABELS: Record<string, { label: string; color: string }> = {
  STOP_LOSS: { label: 'Stopped', color: 'var(--bear)' },
  BREAKEVEN: { label: 'BE exit', color: 'var(--warn)' },
  TARGET2: { label: 'T2 hit', color: 'var(--bull)' },
  REVERSAL: { label: 'Reversed', color: 'var(--warn)' },
  UNFILLED_EXPIRED: { label: 'Expired', color: 'var(--tv-muted2)' },
  EXPIRED: { label: 'Expired', color: 'var(--tv-muted2)' },
}

/** Lifecycle-aware chip for a history row — position state beats raw outcome. */
function positionChip(h: SignalRunRow): { label: string; color: string } {
  if (h.infoOnly) return { label: 'Info only', color: 'var(--tv-muted2)' }
  if (h.closeReason) return CLOSE_LABELS[h.closeReason] ?? outcomeChip(h.outcome)
  if (h.lifecycle === 'TP1_LOCKED') return { label: 'TP1 SECURED', color: 'var(--bull)' }
  if (h.lifecycle === 'ACTIVE') return { label: 'LIVE', color: h.direction === 'LONG' ? 'var(--bull)' : 'var(--bear)' }
  if (h.lifecycle === 'UNFILLED') return { label: 'WAITING FILL', color: 'var(--warn)' }
  return outcomeChip(h.outcome)
}

function dirBadge(direction?: string | null): { label: string; bg: string; fg: string; border: string } | null {
  if (direction === 'LONG') return { label: 'LONG', bg: 'var(--bull-soft)', fg: 'var(--bull)', border: 'var(--bull-line)' }
  if (direction === 'SHORT') return { label: 'SHORT', bg: 'var(--bear-soft)', fg: 'var(--bear)', border: 'var(--bear-line)' }
  if (direction === 'NEUTRAL') return { label: 'WAIT', bg: 'var(--warn-soft)', fg: 'var(--warn)', border: 'var(--warn-line)' }
  return null
}

// ─── entry alerts (client helpers) ────────────────────────────────────────

const ALERT_FRESH_MS = 36 * 60 * 60 * 1000 // signals older than 36h stop alerting
const NEAR_ZONE_PCT = 0.75 // "close to entry" threshold (% from zone edge)
const OUTCOME_REFRESH_MS = 15 * 60 * 1000 // re-check open outcomes at most every 15 min

interface EntryAlertView {
  run: SignalRunRow
  pctAway: number
}

/** Compute actionable entry states from signal history (price vs entry zone). */
function entryAlertViews(history: SignalRunRow[]): { active: EntryAlertView[]; near: EntryAlertView[]; waiting: number } {
  const now = Date.now()
  const active: EntryAlertView[] = []
  const near: EntryAlertView[] = []
  let waiting = 0
  for (const r of history) {
    if (r.status !== 'completed') continue
    if (r.direction !== 'LONG' && r.direction !== 'SHORT') continue
    if (r.infoOnly) continue // advisory rows are not positions
    if (r.outcome && r.outcome !== 'OPEN') continue
    // already in the position — entry alerts are moot; only unfilled plans alert
    if (r.lifecycle === 'ACTIVE' || r.lifecycle === 'TP1_LOCKED') continue
    if (r.entryLow === null || r.entryHigh === null) continue
    if (now - new Date(r.createdAt).getTime() > ALERT_FRESH_MS) continue
    const px = r.outcomePrice
    if (px === null || px === undefined || !Number.isFinite(px)) {
      waiting++
      continue
    }
    let pctAway: number
    if (px >= r.entryLow && px <= r.entryHigh) {
      pctAway = 0
    } else if (r.direction === 'LONG') {
      pctAway = px > r.entryHigh ? ((px - r.entryHigh) / px) * 100 : ((r.entryLow - px) / px) * 100
    } else {
      pctAway = px < r.entryLow ? ((r.entryLow - px) / px) * 100 : ((px - r.entryHigh) / px) * 100
    }
    if (pctAway <= 0) active.push({ run: r, pctAway: 0 })
    else if (pctAway <= NEAR_ZONE_PCT) near.push({ run: r, pctAway })
    else waiting++
  }
  return { active, near, waiting }
}

const LIVE_STATES = ['UNFILLED', 'ACTIVE', 'TP1_LOCKED']

function lifecycleHeadline(p: SignalRunRow): string {
  if (p.lifecycle === 'TP1_LOCKED') return 'TP1 SECURED — SL MOVED TO SAFE'
  if (p.lifecycle === 'UNFILLED') return 'WAITING FOR ENTRY FILL'
  return 'POSITION LIVE'
}

/** One live position per symbol — prominent tracking banner above the feed. */
function LivePositionBanner({ position, onOpen }: { position: SignalRunRow; onOpen: (id: string) => void }) {
  const p = position
  const isLong = p.direction === 'LONG'
  const locked = p.lifecycle === 'TP1_LOCKED'
  const unfilled = p.lifecycle === 'UNFILLED'
  const cur = 'USD'
  const accent = isLong ? 'var(--bull)' : 'var(--bear)'
  return (
    <motion.button
      onClick={() => onOpen(p.id)}
      suppressHydrationWarning
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: 'easeOut' }}
      aria-label={`Open live ${p.symbol} ${p.direction} position`}
      className="w-full text-left rounded-2xl border bg-tv-panel shadow-sm px-4 py-3.5 transition-colors hover:bg-tv-panel2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50"
      style={{ borderColor: isLong ? 'var(--bull-line)' : 'var(--bear-line)' }}
    >
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="flex items-center gap-2 min-w-0">
          <span
            className="h-2 w-2 rounded-full shrink-0 animate-pulse"
            style={{ background: accent }}
            aria-hidden="true"
          />
          <span className="text-[13.5px] font-bold text-tv-ink tracking-tight">
            {p.symbol} {p.direction}
          </span>
          <span
            className="px-2 py-0.5 rounded-full text-[10.5px] font-bold"
            style={{ color: accent, background: isLong ? 'var(--bull-soft)' : 'var(--bear-soft)', border: `1px solid ${isLong ? 'var(--bull-line)' : 'var(--bear-line)'}` }}
          >
            {lifecycleHeadline(p)}
          </span>
        </span>
        <span className="text-[11px] font-semibold text-tv-muted shrink-0">Manage →</span>
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-[11.5px] tabular-nums text-tv-muted">
        <span>
          entry <b className="text-tv-ink font-semibold">{fmtPrice(p.entryLow, cur)} – {fmtPrice(p.entryHigh, cur)}</b>
        </span>
        <span>
          {locked ? (
            <>
              SL <s className="opacity-60">{fmtPrice(p.stop, cur)}</s> → <b className="text-warn font-semibold">{fmtPrice(p.stopCurrent ?? p.stop, cur)} (safe)</b>
            </>
          ) : (
            <>
              SL <b className="text-bear font-semibold">{fmtPrice(p.stopCurrent ?? p.stop, cur)}</b>
            </>
          )}
        </span>
        <span>
          TP1 <b className="text-info font-semibold">{fmtPrice(p.target1, cur)}</b>
          {locked && <span className="text-bull font-bold"> ✓</span>}
        </span>
        <span>
          TP2 <b className="text-info font-semibold">{fmtPrice(p.target2, cur)}</b>
        </span>
        {p.outcomePrice != null && (
          <span>
            now <b className="text-tv-ink font-semibold">{fmtPrice(p.outcomePrice, cur)}</b>
          </span>
        )}
      </div>
      {locked && (
        <p className="mt-1.5 text-[11px] text-warn font-medium">
          Half banked at TP1 · stop lives at entry from here — worst case is a breakeven exit (≥ +1R blended).
        </p>
      )}
      {unfilled && (
        <p className="mt-1.5 text-[11px] text-tv-muted">
          Price has not reached the limit zone yet — the plan expires (frees the slot) after 72h unfilled.
        </p>
      )}
    </motion.button>
  )
}

function placeholderRun(sym: string, mkt: 'crypto' | 'stock'): SignalRunDetail {
  return {
    id: 'pending',
    symbol: sym.toUpperCase(),
    market: mkt,
    displayName: null,
    status: 'running',
    stage: 'queued',
    progress: 3,
    error: null,
    priceAtRun: null,
    change24h: null,
    regime: null,
    timeframe: null,
    direction: null,
    confidence: null,
    entryLow: null,
    entryHigh: null,
    stop: null,
    target1: null,
    target2: null,
    runner: null,
    riskReward: null,
    invalidation: null,
    planNote: null,
    lifecycle: null,
    stopCurrent: null,
    t1HitAt: null,
    t2HitAt: null,
    closedAt: null,
    closeReason: null,
    exitPrice: null,
    rMultiple: null,
    infoOnly: false,
    advisory: null,
    createdAt: new Date().toISOString(),
    completedAt: null,
    artifacts: null,
  }
}

export function SignalDashboard() {
  const [symbol, setSymbol] = useState('BTC')
  const [market, setMarket] = useState<'crypto' | 'stock'>('crypto')
  const [run, setRun] = useState<SignalRunDetail | null>(null)
  const [history, setHistory] = useState<SignalRunRow[]>([])
  const [starting, setStarting] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [desktopAlerts, setDesktopAlerts] = useState(false)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const missesRef = useRef(0)
  const zoneSeenRef = useRef<Set<string> | null>(null) // entry-zone activations already notified
  const desktopAlertsRef = useRef(false)
  const localRef = useRef<SignalRunRow[]>([]) // browser-local run store mirror (survives reloads)
  const { toast } = useToast()

  const stopPolling = useCallback(() => {
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = null
  }, [])

  const loadHistory = useCallback(async () => {
    try {
      const res = await fetch('/api/signals?limit=15', { cache: 'no-store' })
      const d = await res.json()
      if (Array.isArray(d.runs)) {
        // production runs on ephemeral per-instance /tmp SQLite — merge whatever
        // the server currently sees with this browser's local copy so history
        // and entry alerts survive reloads and instance swaps
        localRef.current = saveRunsMerged(d.runs as SignalRunRow[], localRef.current)
        setHistory([...localRef.current])
      }
    } catch {
      /* history is non-critical */
    }
  }, [])

  // Live-price refresh for OPEN runs — keeps the entry-zone alert distances
  // fresh between server polls. Outcome MARKING happens only on the server
  // (path-based candle replay in /api/signals — the honest scoreboard); the
  // browser never labels a run win/loss anymore.
  const evalLocalOutcomes = useCallback(async () => {
    const now = Date.now()
    const stale = localRef.current.filter(
      (r) =>
        r.status === 'completed' &&
        (r.direction === 'LONG' || r.direction === 'SHORT') &&
        (!r.outcome || r.outcome === 'OPEN') &&
        (!r.outcomeCheckedAt || now - new Date(r.outcomeCheckedAt).getTime() > OUTCOME_REFRESH_MS),
    )
    if (stale.length === 0) return
    const priced = new Set<string>()
    let budget = 6
    let changed = false
    for (const r of stale) {
      if (budget <= 0) break
      const key = `${r.symbol}:${r.market}`
      if (priced.has(key)) continue
      priced.add(key)
      budget--
      try {
        const res = await fetch(
          `/api/market/price?symbol=${encodeURIComponent(r.symbol)}&market=${r.market === 'stock' ? 'stock' : 'crypto'}`,
          { cache: 'no-store' },
        )
        if (!res.ok) continue
        const d = await res.json()
        if (typeof d.price !== 'number' || !Number.isFinite(d.price)) continue
        const checkedAt = new Date().toISOString()
        for (const row of localRef.current) {
          if (row.symbol !== r.symbol || row.market !== r.market) continue
          if (row.status !== 'completed' || !row.direction || row.direction === 'NEUTRAL') continue
          if (row.outcome && row.outcome !== 'OPEN') continue
          row.outcomePrice = d.price
          row.outcomeCheckedAt = checkedAt
          changed = true
        }
      } catch {
        /* vendor unavailable — retry next cycle */
      }
    }
    if (changed) {
      persistRuns(localRef.current)
      setHistory([...localRef.current])
    }
  }, [])

  const fireDesktopNotification = useCallback((title: string, body: string) => {
    if (!desktopAlertsRef.current) return
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
      const n = new Notification(title, { body, tag: `t2w:${title}`, icon: '/favicon.ico' })
      n.onclick = () => {
        window.focus()
        n.close()
      }
    } catch {
      /* notifications unsupported here — in-page toasts still cover it */
    }
  }, [])

  const toggleDesktopAlerts = useCallback(async () => {
    if (desktopAlertsRef.current) {
      desktopAlertsRef.current = false
      setDesktopAlerts(false)
      scopedSetJson('desktop-alerts', false)
      return
    }
    if (typeof Notification === 'undefined') {
      toast({
        title: 'Desktop alerts unavailable',
        description: 'This browser does not support the Notifications API.',
        variant: 'destructive',
      })
      return
    }
    let perm = Notification.permission
    if (perm === 'default') {
      try {
        perm = await Notification.requestPermission()
      } catch {
        perm = 'denied'
      }
    }
    if (perm !== 'granted') {
      toast({
        title: 'Desktop alerts blocked',
        description: 'Allow notifications for this site (padlock icon in the address bar), then toggle again.',
        variant: 'destructive',
      })
      return
    }
    desktopAlertsRef.current = true
    setDesktopAlerts(true)
    scopedSetJson('desktop-alerts', true)
    fireDesktopNotification('🔔 Desktop alerts on', 'You will be notified when a trade plan is ready, when price reaches an entry zone, and the moment a card flips to TAKE.')
  }, [toast, fireDesktopNotification])

  const pollRun = useCallback(
    async (id: string) => {
      try {
        const res = await fetch(`/api/signals/run/${id}`, { cache: 'no-store' })
        const d = await res.json()
        if (d.run) {
          if (d.run.status !== 'running') {
            missesRef.current = 0
            stopPolling()
            setStarting(false)
            setRun(d.run)
            // position-management advisory (align / reversal / stand-aside)
            if ((d.run as SignalRunDetail).advisory) {
              toast({ title: `${d.run.symbol} position update`, description: (d.run as SignalRunDetail).advisory! })
            }
            // keep the finished run in the browser-local store (survives reloads)
            localRef.current = upsertLocalRun(detailToRow(d.run as SignalRunDetail))
            setHistory([...localRef.current])
            loadHistory()
            void evalLocalOutcomes()
          } else {
            // async desk: live stage/progress while the pipeline executes
            // post-response — real server data replaces the placeholder climb
            missesRef.current = 0
            setRun((r) => (r && r.id === d.run.id ? (d.run as SignalRunDetail) : r))
          }
        } else {
          // 404 / tracking lost (server restart, serverless instance swap) —
          // never spin forever: give up after ~30s of consecutive misses.
          missesRef.current++
          if (missesRef.current > 12) {
            stopPolling()
            setStarting(false)
            setRun((r) =>
              r && r.status === 'running'
                ? { ...r, status: 'failed', error: 'Run tracking was lost (the server restarted). Please run the analysis again.' }
                : r,
            )
          }
        }
      } catch {
        /* transient poll failure — keep polling */
      }
    },
    [loadHistory, stopPolling, evalLocalOutcomes],
  )

  useEffect(() => {
    // instant history from the browser-local store — production server history
    // is per-instance ephemeral, so this cache is what makes results survive reloads
    localRef.current = loadLocalRuns()
    if (localRef.current.length > 0) setHistory([...localRef.current])
    // restore the desktop-alerts preference after first paint (no hydration drift)
    const savedAlerts = scopedGetJson('desktop-alerts', false)
    desktopAlertsRef.current = savedAlerts
    setDesktopAlerts(savedAlerts)
    void loadHistory()
    void evalLocalOutcomes()
    // refresh history + outcomes every 60s (entry-zone watcher keeps working)
    const h = setInterval(() => {
      void loadHistory()
      void evalLocalOutcomes()
    }, 60_000)
    return () => {
      stopPolling()
      clearInterval(h)
    }
  }, [stopPolling, loadHistory, evalLocalOutcomes])

  const startRun = useCallback(
    async (sym: string, mkt: 'crypto' | 'stock') => {
      setFormError(null)
      setStarting(true)
      missesRef.current = 0
      // Show the pipeline panel immediately. The POST answers instantly with
      // a running row + runId (the desk executes the pipeline post-response,
      // serverless-safe via after/waitUntil). A gentle progress climb keeps
      // the panel alive until the first poll returns real stage data.
      let keepBusy = false
      setRun(placeholderRun(sym, mkt))
      stopPolling()
      pollRef.current = setInterval(() => {
        setRun((r) =>
          r && r.status === 'running' && r.progress < 90
            ? { ...r, progress: Math.min(90, r.progress + 1 + Math.round(Math.random() * 2)) }
            : r,
        )
      }, 2200)
      try {
        const res = await fetch('/api/signals/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: sym, market: mkt }),
        })
        // The server may answer a 5xx with an HTML error page (e.g. Vercel's
        // "This page is unavailable" middleware outage) — res.json() would
        // then throw and mask the real failure as a generic network error.
        const d = await res.json().catch(() => null)
        if (!res.ok) {
          stopPolling()
          setRun(null)
          setFormError(
            res.status >= 500
              ? `Server error ${res.status} — the analysis request did not reach the engine. This is a hosting-side problem (check the platform status / env vars) — please try again shortly.`
              : d?.error || 'Failed to start analysis.',
          )
          return
        }
        if (d.run && d.run.status !== 'running') {
          // authoritative finished row (mirror mode / legacy in-request desks)
          stopPolling()
          setRun(d.run)
          if ((d.run as SignalRunDetail).advisory) {
            toast({ title: `${d.run.symbol} position update`, description: (d.run as SignalRunDetail).advisory! })
          }
          // persist the finished run locally so it survives reloads / instance swaps
          localRef.current = upsertLocalRun(detailToRow(d.run as SignalRunDetail))
          setHistory([...localRef.current])
          loadHistory()
          void evalLocalOutcomes()
        } else if (d.runId) {
          // async desk — poll for the result; keep the button disabled until
          // the poller observes a terminal state (pollRun clears `starting`)
          keepBusy = true
          setRun((r) => (r ? { ...r, id: d.runId } : r))
          stopPolling()
          pollRef.current = setInterval(() => pollRun(d.runId), 2500)
          pollRun(d.runId)
        } else {
          stopPolling()
          setRun(null)
          setFormError('Unexpected server response — please try again.')
        }
      } catch {
        stopPolling()
        setRun(null)
        setFormError(
          'Network error starting the analysis. If the button does nothing after a recent update, hard-refresh the page (Ctrl+Shift+R / Cmd+Shift+R) and try again.',
        )
      } finally {
        if (!keepBusy) setStarting(false)
      }
    },
    [pollRun, loadHistory, stopPolling, evalLocalOutcomes],
  )

  const openRun = useCallback(
    async (id: string) => {
      setRun({ id, status: 'loading' } as SignalRunDetail)
      try {
        const res = await fetch(`/api/signals/run/${id}`, { cache: 'no-store' })
        const d = await res.json()
        if (d.run) {
          setRun(d.run)
          window.scrollTo({ top: 0, behavior: 'smooth' })
          return
        }
      } catch {
        /* fall through to the local copy */
      }
      // serverless instance swap — the server may no longer know this run;
      // show the browser-local copy (full plan, no agent transcripts)
      const local = localRef.current.find((r) => r.id === id)
      if (local) {
        setRun({ ...local, artifacts: null } as SignalRunDetail)
        toast({
          title: `Opened ${local.symbol} from local history`,
          description: 'The server instance holding the full transcripts was recycled — the trade plan is intact, agent reports are unavailable.',
        })
      } else {
        setRun(null)
        toast({ title: 'Run not found', description: 'This analysis is no longer available.', variant: 'destructive' })
      }
      window.scrollTo({ top: 0, behavior: 'smooth' })
    },
    [toast],
  )

  const busy = run?.status === 'running'
  const alerts = useMemo(() => entryAlertViews(history), [history])

  // one live position per symbol — the newest row occupying the slot
  const livePositions = useMemo(() => {
    const byKey = new Map<string, SignalRunRow>()
    for (const r of history) {
      if (r.status !== 'completed' || r.infoOnly) continue
      if (r.direction !== 'LONG' && r.direction !== 'SHORT') continue
      if (!r.lifecycle || !LIVE_STATES.includes(r.lifecycle)) continue
      const key = `${r.symbol}|${r.market}`
      const cur = byKey.get(key)
      if (!cur || new Date(r.createdAt).getTime() > new Date(cur.createdAt).getTime()) byKey.set(key, r)
    }
    return [...byKey.values()].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
  }, [history])

  // lifecycle transition watcher — announce TP1 (stop → safe), stop-outs, T2,
  // breakeven exits and reversals the moment the server marks them
  const lifecycleSeenRef = useRef<Map<string, string> | null>(null)
  useEffect(() => {
    if (lifecycleSeenRef.current === null) {
      lifecycleSeenRef.current = new Map(
        history.filter((r) => r.lifecycle || r.closeReason).map((r) => [r.id, `${r.lifecycle}|${r.closeReason ?? ''}`]),
      )
      return
    }
    const map = lifecycleSeenRef.current
    for (const r of history) {
      const key = `${r.lifecycle}|${r.closeReason ?? ''}`
      const prev = map.get(r.id)
      if (prev === undefined) {
        if (r.lifecycle || r.closeReason) map.set(r.id, key)
        continue
      }
      if (prev === key) continue
      map.set(r.id, key)
      const sym = `${r.symbol} ${r.direction}`
      if (r.closeReason === 'STOP_LOSS') {
        toast({ title: `${sym} stopped out`, description: 'Position closed at the stop. The slot is free — the desk can signal again.', variant: 'destructive' })
        fireDesktopNotification(`🛑 ${sym} STOPPED`, 'Closed at the stop — new signals allowed.')
      } else if (r.closeReason === 'TARGET2') {
        toast({ title: `${sym} hit T2 — full target`, description: 'Position closed in profit (both halves).' })
        fireDesktopNotification(`🎯 ${sym} T2 HIT`, 'Full target reached — position closed.')
      } else if (r.closeReason === 'BREAKEVEN') {
        toast({ title: `${sym} closed at breakeven`, description: 'TP1 half was banked, the rest exited at entry (stop-to-safe).' })
        fireDesktopNotification(`⚖️ ${sym} BREAKEVEN EXIT`, 'TP1 half banked, rest out at entry.')
      } else if (r.closeReason === 'REVERSAL') {
        toast({ title: `${sym} reversed`, description: 'An opposite-direction signal closed this position.' })
      } else if (r.closeReason === 'UNFILLED_EXPIRED' || (r.closeReason === 'EXPIRED' && !r.entryFilled)) {
        toast({ title: `${sym} expired unfilled`, description: 'Price never reached the entry zone in 72h — plan cancelled, slot free.' })
      } else if (r.lifecycle === 'TP1_LOCKED' && !prev.startsWith('TP1_LOCKED')) {
        toast({ title: `${sym} hit TP1`, description: 'Half banked — stop moved to entry (safe). Position still running to T2.' })
        fireDesktopNotification(`🔒 ${sym} TP1 HIT`, 'Half banked — stop moved to entry (safe).')
      }
    }
  }, [history, toast, fireDesktopNotification])

  // 🔔 desktop notification the moment price ENTERS a standing signal's zone
  useEffect(() => {
    if (zoneSeenRef.current === null) {
      zoneSeenRef.current = new Set(alerts.active.map((v) => v.run.id)) // first paint — seed silently
      return
    }
    const seen = zoneSeenRef.current
    for (const v of alerts.active) {
      if (seen.has(v.run.id)) continue
      seen.add(v.run.id)
      fireDesktopNotification(
        `🚀 ${v.run.symbol} is IN the entry zone`,
        `${v.run.direction} · entry ${fmtPrice(v.run.entryLow)} – ${fmtPrice(v.run.entryHigh)} · stop ${fmtPrice(v.run.stop)} — check the plan now.`,
      )
    }
  }, [alerts.active, fireDesktopNotification])

  return (
    <div className="max-w-[1400px] mx-auto px-4 sm:px-6 py-5 sm:py-6">
      <div className="grid grid-cols-1 lg:grid-cols-[380px_1fr] gap-5 items-start">
        {/* ── left column: new analysis + history ── */}
        <div className="space-y-5 order-2 lg:order-1">
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25, ease: 'easeOut' }}
            className="rounded-2xl border border-tv-line bg-tv-panel shadow-sm p-4 sm:p-5 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span
                  className="h-8 w-8 rounded-xl bg-tv-panel2 border border-tv-line text-tv-muted inline-flex items-center justify-center"
                  aria-hidden="true"
                >
                  <Crosshair className="h-4 w-4" />
                </span>
                <h3 className="text-sm font-semibold tracking-tight text-tv-ink">New analysis</h3>
              </div>
              <button
                onClick={() => void toggleDesktopAlerts()}
                suppressHydrationWarning
                aria-pressed={desktopAlerts}
                title="Browser notifications when a signal is ready, price reaches an entry zone, or a card flips to TAKE"
                className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info/50 ${
                  desktopAlerts
                    ? 'border-info/45 bg-info/12 text-info'
                    : 'border-tv-line bg-tv-panel2 text-tv-muted hover:text-tv-ink'
                }`}
              >
                {desktopAlerts ? (
                  <>
                    <Bell className="h-3.5 w-3.5" aria-hidden="true" />
                    Alerts on
                  </>
                ) : (
                  <>
                    <BellOff className="h-3.5 w-3.5" aria-hidden="true" />
                    Alerts off
                  </>
                )}
              </button>
            </div>

            <div className="bg-tv-panel2 rounded-full p-1 flex">
              {(['crypto', 'stock'] as const).map((m) => (
                <button
                  key={m}
                  onClick={() => setMarket(m)}
                  suppressHydrationWarning
                  className={`relative flex-1 rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50 ${
                    market === m ? 'text-bull' : 'text-tv-muted hover:text-tv-ink'
                  }`}
                >
                  {market === m && (
                    <motion.span
                      layoutId="market-pill"
                      className="absolute inset-0 rounded-full border border-tv-line-strong/60 bg-tv-panel shadow-sm"
                      transition={{ type: 'spring', stiffness: 420, damping: 34 }}
                    />
                  )}
                  <span className="relative z-10">{m === 'crypto' ? 'Crypto' : 'Stocks'}</span>
                </button>
              ))}
            </div>

            <label className="flex flex-col gap-1.5 text-xs font-semibold text-tv-muted">
              Symbol
              <input
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy && !starting) startRun(symbol, market)
                }}
                suppressHydrationWarning
                placeholder={market === 'crypto' ? 'BTC, ETH, SOL…' : 'AAPL, TSLA, NVDA…'}
                className="w-full rounded-xl bg-tv-panel2 border border-tv-line px-3 py-2 text-sm font-bold tracking-wide text-tv-ink placeholder:text-tv-muted2 placeholder:font-normal focus:outline-none focus:ring-2 focus:ring-bull/40 focus:border-bull/60 transition"
              />
            </label>

            <div className="flex flex-wrap gap-1.5">
              {QUICK_PICKS.filter((q) => q.market === market).map((q) => (
                <button
                  key={q.symbol}
                  onClick={() => {
                    setSymbol(q.symbol)
                    setMarket(q.market)
                  }}
                  suppressHydrationWarning
                  className={`rounded-full px-3 py-1 text-[12px] font-semibold border transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50 ${
                    symbol === q.symbol
                      ? 'bg-info/12 text-info border-info/35'
                      : 'bg-tv-panel2 border-tv-line text-tv-muted hover:text-tv-ink'
                  }`}
                >
                  {q.label}
                </button>
              ))}
            </div>

            <button
              onClick={() => startRun(symbol, market)}
              disabled={busy || starting}
              suppressHydrationWarning
              className="w-full rounded-xl px-4 py-2.5 text-sm font-semibold bg-bull text-white hover:bg-bull-deep active:bg-bull-ink transition disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50"
            >
              {busy || starting ? 'Analysis running…' : 'Run multi-agent analysis'}
            </button>

            {formError && (
              <p
                role="alert"
                className="rounded-xl bg-bear/12 text-bear border border-bear/40 px-3 py-2.5 text-[13px] leading-relaxed"
              >
                {formError}
              </p>
            )}

            <p className="text-[11.5px] leading-relaxed text-tv-muted">
              ~10 LLM calls across 6 stages (analysts → debate → plan → risk → portfolio manager). Takes 1–2 minutes.
            </p>
          </motion.div>

          {/* history */}
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25, ease: 'easeOut', delay: 0.05 }}
            className="rounded-2xl border border-tv-line bg-tv-panel shadow-sm p-4 sm:p-5"
          >
            <div className="flex items-center gap-2.5 mb-3">
              <span
                className="h-8 w-8 rounded-xl bg-tv-panel2 border border-tv-line text-tv-muted inline-flex items-center justify-center"
                aria-hidden="true"
              >
                <History className="h-4 w-4" />
              </span>
              <h3 className="text-sm font-semibold tracking-tight text-tv-ink">Signal history</h3>
            </div>
            <div className="max-h-[440px] overflow-y-auto">
              {history.length === 0 && <p className="px-3 py-6 text-center text-xs text-tv-muted">No analyses yet — run one above.</p>}
              {history.map((h, i) => {
                const badge = dirBadge(h.direction)
                const oc = positionChip(h)
                const selected = run?.id === h.id
                return (
                  <motion.button
                    key={h.id}
                    onClick={() => openRun(h.id)}
                    suppressHydrationWarning
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, ease: 'easeOut', delay: Math.min(i, 15) * 0.03 }}
                    className={`w-full text-left rounded-xl px-3 py-2.5 border-b border-tv-div last:border-0 hover:bg-tv-panel2 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50 ${
                      selected ? 'bg-tv-panel2 ring-1 ring-bull/40' : ''
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[13px] font-semibold text-tv-ink">
                        {h.symbol}
                        <span
                          className="ml-1.5 inline-flex items-center align-[-2px] text-tv-muted2"
                          aria-hidden="true"
                        >
                          {h.market === 'crypto' ? <Bitcoin className="h-3 w-3" /> : <TrendingUp className="h-3 w-3" />}
                        </span>
                        {h.source === 'auto' && (
                          <span
                            className="ml-1 inline-flex items-center align-[-2px] text-tv-muted2"
                            title="Generated by the auto desk"
                            suppressHydrationWarning
                          >
                            <Bot className="h-3 w-3" aria-hidden="true" />
                          </span>
                        )}
                      </span>
                      {badge && (
                        <span
                          className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold"
                          style={{ background: badge.bg, color: badge.fg, border: `1px solid ${badge.border}` }}
                        >
                          {badge.label}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1 text-[11.5px] tabular-nums text-tv-muted">
                      <span>
                        {fmtPrice(h.priceAtRun)} · conf {h.confidence ?? '—'}%
                      </span>
                      <span
                        className="px-2 py-0.5 rounded-full text-[10.5px] font-semibold inline-flex items-center gap-1.5"
                        style={{ color: oc.color }}
                      >
                        <span
                          className="h-1.5 w-1.5 rounded-full shrink-0"
                          style={{
                            background:
                              h.status === 'running' ? 'var(--warn)' : h.status === 'failed' ? 'var(--bear)' : oc.color,
                          }}
                          aria-hidden="true"
                        />
                        {h.status === 'running' ? 'Running' : h.status === 'failed' ? 'Failed' : oc.label}
                      </span>
                    </div>
                  </motion.button>
                )
              })}
            </div>
          </motion.div>

          {/* honest scoreboard — candle-path outcomes, per symbol / confidence / regime */}
          <PerformanceStats />
        </div>

        {/* ── right column: live positions + entry alerts + run view ── */}
        <div className="space-y-5 order-1 lg:order-2 min-w-0">
          {livePositions.length > 0 && (
            <div className="space-y-2" aria-label="Live positions">
              {livePositions.map((p) => (
                <LivePositionBanner key={p.id} position={p} onOpen={(id) => void openRun(id)} />
              ))}
            </div>
          )}

          {(alerts.active.length > 0 || alerts.near.length > 0 || alerts.waiting > 0) && (
            <div className="space-y-2" aria-label="Entry alerts">
              {alerts.active.slice(0, 3).map(({ run: r }) => {
                const isLong = r.direction === 'LONG'
                // soft-tinted alert chip — hover deepens the tint slightly (no brightness tricks)
                const c = isLong
                  ? 'bg-bull-soft border-bull-line text-bull hover:bg-bull/15'
                  : 'bg-bear-soft border-bear-line text-bear hover:bg-bear/15'
                return (
                  <motion.button
                    key={r.id}
                    onClick={() => void openRun(r.id)}
                    suppressHydrationWarning
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.25, ease: 'easeOut' }}
                    className={`w-full text-left rounded-2xl border px-4 py-3 flex items-center justify-between gap-3 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bull/50 ${c}`}
                  >
                    <div className="min-w-0">
                      <p className="text-[13px] font-semibold truncate">
                        {r.symbol} {r.direction} — ENTRY ZONE ACTIVE
                      </p>
                      <p className="text-[11.5px] text-tv-muted mt-0.5 tabular-nums truncate">
                        entry {fmtPrice(r.entryLow)} – {fmtPrice(r.entryHigh)} · stop {fmtPrice(r.stop)} · T1{' '}
                        {fmtPrice(r.target1)} · conf {r.confidence ?? '—'}%
                      </p>
                    </div>
                    <span className="text-[11px] font-semibold shrink-0">View plan →</span>
                  </motion.button>
                )
              })}
              {(alerts.near.length > 0 || alerts.waiting > 0) && (
                <div className="rounded-2xl border border-warn-line bg-warn-soft/40 px-4 py-2.5 space-y-0.5">
                  {alerts.near.slice(0, 2).map(({ run: r, pctAway }) => (
                    <p key={r.id} className="flex items-center gap-1.5 text-[12px] text-warn font-medium">
                      <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>
                        {r.symbol} {r.direction} — price {pctAway.toFixed(1)}% from the entry zone
                      </span>
                    </p>
                  ))}
                  {alerts.waiting > 0 && (
                    <p className="text-[11.5px] text-tv-muted">
                      {alerts.waiting} open signal{alerts.waiting > 1 ? 's' : ''} waiting for entry — run an analysis to refresh the plan.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {!run && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, ease: 'easeOut', delay: 0.1 }}
              className="rounded-2xl border border-dashed border-tv-line-strong bg-tv-panel2/50 p-10 text-center text-tv-muted"
            >
              <div className="flex items-center justify-center gap-2 mb-3 text-tv-muted2" aria-hidden="true">
                <Bot className="h-7 w-7" />
                <TrendingUp className="h-7 w-7" />
              </div>
              <h2 className="text-lg font-semibold tracking-tight mb-2 text-tv-ink">AI trade-setup desk</h2>
              <p className="text-[13px] leading-relaxed max-w-md mx-auto">
                A multi-agent system inspired by{' '}
                <a
                  href="https://github.com/TAuricResearch/TradingAgents"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-info underline decoration-dotted rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-info/50"
                >
                  TradingAgents
                </a>
                : analyst team → bull/bear debate → trade-plan engineer → risk committee → portfolio manager. Entries, stops
                and targets are computed from live price structure (ATR, pivots, EMAs) — never invented by the LLM.
              </p>
              <p className="text-[11.5px] mt-4">
                Pick a symbol on the left and hit <b>Run multi-agent analysis</b>.
              </p>
            </motion.div>
          )}

          {run && run.status === 'loading' && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, ease: 'easeOut' }}
              className="rounded-2xl border border-tv-line bg-tv-panel shadow-sm p-10 text-center text-sm text-tv-muted"
            >
              Loading run…
            </motion.div>
          )}

          {run && run.status === 'running' && (
            <PipelinePanel stage={run.stage} progress={run.progress} status={run.status} />
          )}

          {run && run.status === 'failed' && (
            <>
              <PipelinePanel stage={run.stage} progress={run.progress} status={run.status} error={run.error} />
              {run.stage && (
                <p className="text-xs text-center text-tv-muted">
                  Partial artifacts (if any) are preserved — pick a different symbol or retry.
                </p>
              )}
            </>
          )}

          {run && run.status === 'completed' && (
            <>
              <SignalCard run={run} />
              <PipelinePanel stage={run.stage} progress={run.progress} status={run.status} />
              <ReportsPanel run={run} />
            </>
          )}
        </div>
      </div>

      <footer className="mt-8 pt-4 border-t border-tv-line text-[11.5px] leading-relaxed text-tv-muted">
        <b className="text-tv-ink">Trade2watch AI Signals</b> — multi-agent analysis inspired by TradingAgents (MIT).
        Decisions are generated by LLMs from public market data (Binance, Yahoo Finance, Google News) with deterministic
        risk engineering.{' '}
        <b className="text-tv-ink">Not financial advice.</b> Crypto and stocks are volatile — never trade money you
        can&apos;t afford to lose. Always re-validate levels before acting.
      </footer>
    </div>
  )
}
