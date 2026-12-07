import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  __t2wTablesReady?: Promise<void> | undefined
  __t2wPrismaInitError?: string | undefined
}

function createClient(): PrismaClient {
  return new PrismaClient({
    log: process.env.NODE_ENV === 'production' ? [] : ['query'],
  })
}

function makeDb(): PrismaClient {
  try {
    return createClient()
  } catch (e) {
    // Capture the construction failure (engine/schema resolution, env, …) so
    // /api/health can report it. Do NOT throw here: a module-scope throw kills
    // every route that imports db with an opaque plain-text 500. Instead hand
    // back a proxy that raises the original error on first real use — route
    // handlers turn that into their normal JSON error shape.
    const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
    globalForPrisma.__t2wPrismaInitError = msg
    const boom = (): never => {
      throw new Error(`Prisma client failed to initialize — ${msg}`)
    }
    return new Proxy({} as PrismaClient, {
      get: () => boom(),
      apply: () => boom(),
      construct: () => boom(),
    })
  }
}

export const db =
  globalForPrisma.prisma ?? makeDb()

export function prismaInitError(): string | undefined {
  return globalForPrisma.__t2wPrismaInitError
}

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = db

// ─── Serverless bootstrap (Vercel) ──────────────────────────────────────────
// Two deployment shapes need a lazy schema check:
//  • /tmp SQLite (ephemeral serverless disk) — every cold start begins empty
//  • hosted Postgres (Neon) — the table exists but columns added in later
//    releases must be added on first request (no deploy-time migration step)
// Local dev (file:./db/…) is untouched — `prisma db push` owns that schema.
const BASE_COLUMNS_SQLITE = `
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbol" TEXT NOT NULL,
    "market" TEXT NOT NULL,
    "displayName" TEXT,
    "source" TEXT,
    "status" TEXT NOT NULL DEFAULT 'running',
    "stage" TEXT NOT NULL DEFAULT 'queued',
    "progress" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "priceAtRun" REAL,
    "change24h" REAL,
    "regime" TEXT,
    "timeframe" TEXT,
    "direction" TEXT,
    "confidence" INTEGER,
    "entryLow" REAL,
    "entryHigh" REAL,
    "stop" REAL,
    "target1" REAL,
    "target2" REAL,
    "runner" REAL,
    "riskReward" TEXT,
    "invalidation" TEXT,
    "planNote" TEXT,
    "artifacts" TEXT,
    "outcome" TEXT,
    "outcomeCheckedAt" DATETIME,
    "outcomePrice" REAL,
    "outcomeAt" DATETIME,
    "entryFilled" BOOLEAN,
    "outcomeSource" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" DATETIME
`

const BASE_COLUMNS_PG = BASE_COLUMNS_SQLITE.replace(/DATETIME/g, 'TIMESTAMP(3)').replace(/REAL/g, 'DOUBLE PRECISION')

// Liquidity Lab → Live Signals board: latest persisted read per symbol+timeframe
const LIQ_COLUMNS_SQLITE = `
    "id" TEXT NOT NULL PRIMARY KEY,
    "symbol" TEXT NOT NULL,
    "timeframe" TEXT NOT NULL DEFAULT '4h',
    "displayName" TEXT,
    "spot" REAL,
    "change24hPct" REAL,
    "direction" TEXT NOT NULL,
    "model" TEXT,
    "confidence" INTEGER,
    "entryLow" REAL,
    "entryHigh" REAL,
    "stop" REAL,
    "target1" REAL,
    "target2" REAL,
    "riskReward" TEXT,
    "trigger" TEXT,
    "invalidation" TEXT,
    "evidence" TEXT,
    "blockers" TEXT,
    "structureTrend" TEXT,
    "movementVerdict" TEXT,
    "flowScore" REAL,
    "asOf" DATETIME,
    "since" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "runCount" INTEGER NOT NULL DEFAULT 1,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
`

const LIQ_COLUMNS_PG = LIQ_COLUMNS_SQLITE.replace(/DATETIME/g, 'TIMESTAMP(3)').replace(/REAL/g, 'DOUBLE PRECISION')

function ddlFor(url: string): string[] {
  const isPg = url.startsWith('postgres')
  const createTable = isPg
    ? `CREATE TABLE IF NOT EXISTS "SignalRun" (${BASE_COLUMNS_PG})`
    : `CREATE TABLE IF NOT EXISTS "SignalRun" (${BASE_COLUMNS_SQLITE})`
  const liqCreate = isPg
    ? `CREATE TABLE IF NOT EXISTS "LiquiditySignal" (${LIQ_COLUMNS_PG})`
    : `CREATE TABLE IF NOT EXISTS "LiquiditySignal" (${LIQ_COLUMNS_SQLITE})`
  // columns added in later releases — keep pre-existing databases working
  // (SQLite has no ADD COLUMN IF NOT EXISTS; duplicates are caught + ignored)
  const addedColumns = [
    `ALTER TABLE "SignalRun" ADD COLUMN "source" TEXT`,
    `ALTER TABLE "SignalRun" ADD COLUMN "outcomeAt" ${isPg ? 'TIMESTAMP(3)' : 'DATETIME'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "entryFilled" BOOLEAN`,
    `ALTER TABLE "SignalRun" ADD COLUMN "outcomeSource" TEXT`,
    // position-lifecycle columns (one live position per symbol)
    `ALTER TABLE "SignalRun" ADD COLUMN "lifecycle" TEXT`,
    `ALTER TABLE "SignalRun" ADD COLUMN "stopCurrent" ${isPg ? 'DOUBLE PRECISION' : 'REAL'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "t1HitAt" ${isPg ? 'TIMESTAMP(3)' : 'DATETIME'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "t2HitAt" ${isPg ? 'TIMESTAMP(3)' : 'DATETIME'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "closedAt" ${isPg ? 'TIMESTAMP(3)' : 'DATETIME'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "closeReason" TEXT`,
    `ALTER TABLE "SignalRun" ADD COLUMN "exitPrice" ${isPg ? 'DOUBLE PRECISION' : 'REAL'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "rMultiple" ${isPg ? 'DOUBLE PRECISION' : 'REAL'}`,
    `ALTER TABLE "SignalRun" ADD COLUMN "infoOnly" BOOLEAN NOT NULL DEFAULT false`,
    `ALTER TABLE "SignalRun" ADD COLUMN "advisory" TEXT`,
  ]
  return [
    createTable,
    ...addedColumns,
    liqCreate,
    `CREATE UNIQUE INDEX IF NOT EXISTS "LiquiditySignal_symbol_timeframe_key" ON "LiquiditySignal"("symbol", "timeframe")`,
    `CREATE INDEX IF NOT EXISTS "LiquiditySignal_updatedAt_idx" ON "LiquiditySignal"("updatedAt")`,
    `CREATE INDEX IF NOT EXISTS "SignalRun_symbol_createdAt_idx" ON "SignalRun"("symbol", "createdAt")`,
    `CREATE INDEX IF NOT EXISTS "SignalRun_status_idx" ON "SignalRun"("status")`,
    `CREATE INDEX IF NOT EXISTS "SignalRun_createdAt_idx" ON "SignalRun"("createdAt")`,
  ]
}

export function ensureTables(): Promise<void> {
  const url = process.env.DATABASE_URL ?? ''
  const needsBootstrap = url.startsWith('file:/tmp') || url.startsWith('postgres')
  if (!needsBootstrap) return Promise.resolve()
  globalForPrisma.__t2wTablesReady ??= (async () => {
    for (const stmt of ddlFor(url)) {
      try {
        await db.$executeRawUnsafe(stmt)
      } catch {
        // concurrent cold start may have created it first, or the column
        // already exists — safe to ignore
      }
    }
  })()
  return globalForPrisma.__t2wTablesReady
}
