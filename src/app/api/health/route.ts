/**
 * GET /api/health — deployment self-diagnosis (no secrets returned).
 *
 * Never imports anything that can crash module load statically: every risky
 * probe (the Prisma package, the db module) is loaded lazily inside the
 * handler and its failure is REPORTED, not thrown. This route must answer
 * even when every other route is down.
 */

import { NextResponse } from 'next/server'
import fs from 'node:fs'
import path from 'node:path'

export const dynamic = 'force-dynamic'

export async function GET() {
  const dataDir = process.env.T2W_DATA_DIR ?? '/data'
  let dataDirWritable = false
  let dataDirProbe: string | null = null
  try {
    const probe = path.join(dataDir, `.probe-${Date.now()}`)
    fs.writeFileSync(probe, 'ok')
    fs.unlinkSync(probe)
    dataDirWritable = true
  } catch (e) {
    dataDirProbe = e instanceof Error ? e.message : String(e)
  }

  const engineDir = path.join(process.cwd(), 'node_modules', '.prisma', 'client')
  let engineFiles: string[] = []
  try {
    engineFiles = fs.readdirSync(engineDir).filter((f) => f.endsWith('.so.node') || f === 'schema.prisma' || f === 'index.js')
  } catch {
    engineFiles = []
  }

  // probe 0 — what does the deployed tree ACTUALLY contain around prisma?
  const probeFile = (p: string): { exists: boolean; size?: number; error?: string } => {
    try {
      const st = fs.statSync(p)
      return { exists: true, size: st.size }
    } catch (e) {
      return { exists: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  const cwdNm = path.join(process.cwd(), 'node_modules')
  const prismaTree = {
    clientDir: probeFile(path.join(cwdNm, '@prisma', 'client', 'default.js')),
    runtimeDir: (() => {
      try {
        return { exists: true, files: fs.readdirSync(path.join(cwdNm, '@prisma', 'client', 'runtime')) }
      } catch (e) {
        return { exists: false, error: e instanceof Error ? e.message : String(e) }
      }
    })(),
    libraryJs: probeFile(path.join(cwdNm, '@prisma', 'client', 'runtime', 'library.js')),
    prismaClientDir: probeFile(path.join(cwdNm, '.prisma', 'client', 'index.js')),
    nextShimDir: (() => {
      try {
        return { exists: true, files: fs.readdirSync(path.join(process.cwd(), '.next', 'node_modules', '@prisma')) }
      } catch (e) {
        return { exists: false, error: e instanceof Error ? e.message : String(e) }
      }
    })(),
  }

  // probe 1 — can the prisma package itself be required?
  let prismaImportError: string | null = null
  let prismaImportOk = false
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@prisma/client')
    prismaImportOk = typeof mod?.PrismaClient === 'function'
  } catch (e) {
    prismaImportError = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
  }

  // probe 2 — can the app's db module be imported (its module scope runs)?
  let dbImportError: string | null = null
  let prismaInitError: string | null = null
  try {
    const { prismaInitError: err } = await import('@/lib/db')
    prismaInitError = err?.() ?? null
  } catch (e) {
    dbImportError = e instanceof Error ? `${e.name}: ${e.message}` : String(e)
  }

  return NextResponse.json({
    ok: true,
    node: process.version,
    cwd: process.cwd(),
    nodeEnv: process.env.NODE_ENV ?? null,
    dataDir,
    dataDirWritable,
    dataDirProbe,
    databaseUrlSet: Boolean(process.env.DATABASE_URL),
    engineEnv: process.env.PRISMA_QUERY_ENGINE_LIBRARY ?? null,
    engineDir,
    engineFiles,
    prismaTree,
    prismaImportOk,
    prismaImportError,
    dbImportError,
    prismaInitError,
  })
}
