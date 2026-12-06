// Shared types for the AI Signals UI — mirrors the Prisma SignalRun model.

export interface AgentReport {
  stance: 'BULLISH' | 'BEARISH' | 'NEUTRAL'
  confidence: number
  summary: string
  keyPoints: string[]
}

export interface ResearchVerdict {
  direction: 'LONG' | 'SHORT' | 'NEUTRAL'
  conviction: number
  rationale: string
  keyDrivers: string[]
}

export interface TradePlan {
  strategy: string
  entryLow: number
  entryHigh: number
  stop: number
  target1: number
  target2: number
  runner: number | null
  riskReward: string
  invalidation: string
  note: string
}

export interface RiskOpinion {
  verdict: 'APPROVE' | 'ADJUST' | 'REJECT'
  note: string
}

export interface FinalVerdict {
  decision: 'APPROVE' | 'ADJUST' | 'REJECT'
  direction: 'LONG' | 'SHORT' | 'NEUTRAL'
  confidence: number
  reasoning: string
  adjustments: Partial<Pick<TradePlan, 'entryLow' | 'entryHigh' | 'stop' | 'target1' | 'target2'>> | null
}

export interface NewsItem {
  title: string
  source: string
  pubDate: string
}

export interface Artifacts {
  snapshotSummary?: string
  news?: NewsItem[]
  analysts?: { technical: AgentReport; news: AgentReport; structure: AgentReport }
  debate?: { bull: string; bear: string; manager: ResearchVerdict }
  plan?: TradePlan | null
  risk?: { aggressive: RiskOpinion; conservative: RiskOpinion; neutral: RiskOpinion }
  memory?: Array<{ at: string; direction: string; confidence: number | null; outcome: string }>
  verdict?: FinalVerdict
}

export interface SignalRunRow {
  id: string
  symbol: string
  market: string
  displayName: string | null
  status: string
  stage: string
  progress: number
  error: string | null
  priceAtRun: number | null
  change24h: number | null
  regime: string | null
  timeframe: string | null
  direction: string | null
  confidence: number | null
  entryLow: number | null
  entryHigh: number | null
  stop: number | null
  target1: number | null
  target2: number | null
  runner: number | null
  riskReward: string | null
  invalidation: string | null
  planNote: string | null
  source?: string | null // 'auto' (scheduled desk) | 'manual' (user click)
  outcome?: string | null // OPEN | TARGET2_HIT | STOP_HIT | BREAKEVEN_EXIT | REVERSAL_EXIT | EXPIRED (legacy TARGET1_HIT)
  outcomePrice?: number | null // price at the last outcome check
  outcomeCheckedAt?: string | null // when the outcome was last evaluated
  // position lifecycle — ONE live position per symbol
  lifecycle?: string | null // UNFILLED | ACTIVE | TP1_LOCKED | CLOSED (null = informational)
  stopCurrent?: number | null // effective stop (entry mid after T1)
  t1HitAt?: string | null // TP1 touch time (stop moved to safe)
  t2HitAt?: string | null
  closedAt?: string | null
  closeReason?: string | null // STOP_LOSS | BREAKEVEN | TARGET2 | REVERSAL | UNFILLED_EXPIRED | EXPIRED
  exitPrice?: number | null
  rMultiple?: number | null // blended realized R (half at T1 + half at exit)
  infoOnly?: boolean | null // analysis recorded, live position kept — no new signal
  advisory?: string | null // position-management instruction for the trader
  createdAt: string
  completedAt: string | null
}

export interface SignalRunDetail extends SignalRunRow {
  artifacts: Artifacts | null
}

export const STAGES = [
  { key: 'queued', label: 'Queued' },
  { key: 'data', label: 'Market data' },
  { key: 'analysts', label: 'Analyst team' },
  { key: 'debate', label: 'Bull/Bear debate' },
  { key: 'plan', label: 'Trade plan' },
  { key: 'risk', label: 'Risk committee' },
  { key: 'decision', label: 'Portfolio manager' },
] as const

export const STAGE_ORDER = ['queued', 'data', 'analysts', 'debate', 'plan', 'risk', 'decision', 'done']

export function fmtPrice(x: number | null | undefined, currency = 'USD'): string {
  if (x === null || x === undefined || !Number.isFinite(x)) return '—'
  let num: string
  if (x >= 1000) num = Math.round(x).toLocaleString('en-US')
  else if (x >= 1) num = String(Math.round(x * 100) / 100)
  else if (x >= 0.01) num = String(Math.round(x * 10000) / 10000)
  else if (x > 0) num = String(parseFloat(x.toPrecision(4))) // micro-price coins (PEPE etc.)
  else num = '0'
  return currency === 'USD' ? `$${num}` : `${num} ${currency}`
}
