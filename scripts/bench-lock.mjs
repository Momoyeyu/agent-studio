#!/usr/bin/env node
/**
 * Cooperative benchmark mutex so concurrent AB runs on a shared host (e.g. build-host)
 * do not inflate loadavg and distort CPU / latency numbers.
 *
 * Lock path: <lockDir>/bench.lock/ (atomic mkdir) with owner.json inside.
 * Default lockDir: <os.tmpdir()>/as-perf-v062-bench (shared across SSH sessions on the host).
 *
 * Library:
 *   import { acquireBenchLock, releaseBenchLock, DEFAULT_LOCK_ROOT } from './bench-lock.mjs'
 *
 * CLI wrapper (for bench-kernel.mjs, builds, or any ad-hoc benchmark):
 *   node scripts/bench-lock.mjs -- node scripts/bench-kernel.mjs --iters 15
 *   node scripts/bench-lock.mjs --lock-dir /tmp/as-perf-v062-bench -- pnpm build
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { safeRmSync } from './safe-rm.mjs'

export const DEFAULT_LOCK_ROOT = join(tmpdir(), 'as-perf-v062-bench')
const LOCK_STALE_MS = 2 * 60 * 60 * 1000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const currentCommit = () => {
  try {
    return (
      spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).stdout?.trim() || 'unknown'
    )
  } catch {
    return 'unknown'
  }
}

const isProcessAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export const acquireBenchLock = async (lockRoot = DEFAULT_LOCK_ROOT, label = '') => {
  if (!lockRoot) return null
  mkdirSync(lockRoot, { recursive: true })
  const lockPath = join(lockRoot, 'bench.lock')
  const ownerPath = join(lockPath, 'owner.json')
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const owner = {
    token,
    pid: process.pid,
    host: hostname(),
    commit: currentCommit(),
    label,
    started_at: new Date().toISOString(),
  }
  let announced = false
  while (true) {
    try {
      mkdirSync(lockPath)
      writeFileSync(ownerPath, JSON.stringify(owner, null, 2))
      if (announced) console.log('[lock] acquired')
      return { lockPath, ownerPath, token }
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
    }
    let current = null
    try {
      current = JSON.parse(readFileSync(ownerPath, 'utf8'))
    } catch {
      // Owner is mid-write or crashed before writing owner.json; fall back to mtime.
    }
    const ageMs = Date.now() - Date.parse(current?.started_at ?? '')
    const sameHostDead =
      current && current.host === hostname() && !isProcessAlive(Number(current.pid))
    let staleByAge = false
    try {
      staleByAge = Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS
    } catch {}
    if (sameHostDead || (Number.isFinite(ageMs) && ageMs > LOCK_STALE_MS) || staleByAge) {
      // Re-check ownership right before removing so we never delete a freshly acquired lock.
      let sameToken = false
      try {
        const latest = JSON.parse(readFileSync(ownerPath, 'utf8'))
        sameToken = latest?.token === current?.token
      } catch {}
      if (sameToken) safeRmSync(lockPath)
      continue
    }
    if (!announced) {
      console.log(
        `[lock] waiting for ${current?.host ?? 'unknown'} pid=${current?.pid ?? '?'} ${current?.label ?? ''} (since ${current?.started_at ?? 'unknown'})`
      )
      announced = true
    }
    await sleep(5000)
  }
}

export const releaseBenchLock = (handle) => {
  if (!handle) return
  try {
    const current = JSON.parse(readFileSync(handle.ownerPath, 'utf8'))
    if (current?.token === handle.token) safeRmSync(handle.lockPath)
  } catch {}
}

const isCli = () => {
  const entry = process.argv[1] ? resolve(process.argv[1]) : ''
  return entry === fileURLToPath(import.meta.url)
}

if (isCli()) {
  const raw = process.argv.slice(2)
  const sep = raw.indexOf('--')
  const flags = sep === -1 ? [] : raw.slice(0, sep)
  const cmd = sep === -1 ? raw : raw.slice(sep + 1)
  let lockDir = DEFAULT_LOCK_ROOT
  const dirIdx = flags.indexOf('--lock-dir')
  if (dirIdx !== -1 && flags[dirIdx + 1]) lockDir = flags[dirIdx + 1]
  if (cmd.length === 0) {
    console.error('Usage: node scripts/bench-lock.mjs [--lock-dir <dir>] -- <command> [args...]')
    process.exit(2)
  }
  const lock = await acquireBenchLock(lockDir, cmd.join(' ').slice(0, 120))
  let child = null
  const forward = (sig) => {
    try {
      child?.kill(sig)
    } catch {}
  }
  process.on('SIGINT', () => forward('SIGINT'))
  process.on('SIGTERM', () => forward('SIGTERM'))
  try {
    const code = await new Promise((resolveExit) => {
      child = spawn(cmd[0], cmd.slice(1), {
        stdio: 'inherit',
        shell: process.platform === 'win32',
      })
      child.on('error', (err) => {
        console.error(err.message)
        resolveExit(1)
      })
      child.on('exit', (exitCode, signal) => {
        resolveExit(signal ? 128 + (signal === 'SIGINT' ? 2 : 15) : (exitCode ?? 1))
      })
    })
    process.exitCode = code
  } finally {
    releaseBenchLock(lock)
  }
}
