import { type ExecFileSyncOptionsWithStringEncoding, execFileSync } from 'node:child_process'
import { readlinkSync, realpathSync } from 'node:fs'
import { auxiliaryProcessEnv } from './auxiliary-env.ts'

export interface ProcessIdentity {
  startedAtMs: number
  exeRealpath: string
}

export const PROCESS_START_TOLERANCE_MS = 2000

const MAX_PID = 0xffffffff
const PS_LSTART_RE =
  /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/
const PS_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

export const currentProcessIdentity = (): ProcessIdentity => {
  let exeRealpath = process.execPath
  try {
    exeRealpath = realpathSync(process.execPath)
  } catch {
    // Keep process.execPath when the executable cannot be resolved on disk.
  }
  return {
    startedAtMs: Math.round(Date.now() - process.uptime() * 1000),
    exeRealpath,
  }
}

export const normalizeExePath = (
  value: string,
  platform: NodeJS.Platform = process.platform
): string => {
  if (platform !== 'win32') return value
  const normalized = value.trim().replaceAll('/', '\\').toLowerCase()
  if (normalized.startsWith('\\\\?\\unc\\')) return `\\\\${normalized.slice(8)}`
  if (normalized.startsWith('\\\\?\\')) return normalized.slice(4)
  return normalized
}

export const isSameProcessIdentity = (
  expected: ProcessIdentity,
  actual: ProcessIdentity,
  platform: NodeJS.Platform = process.platform
): boolean => {
  if (!expected.exeRealpath || !actual.exeRealpath) return false
  const isSameExe =
    normalizeExePath(actual.exeRealpath, platform) ===
    normalizeExePath(expected.exeRealpath, platform)
  if (!isSameExe) return false
  // On Linux, ps lstart derives from btime = CLOCK_REALTIME - CLOCK_BOOTTIME, so a wall-clock step
  // shifts a live owner's probed start time away from the value frozen in its lock. Treat that
  // ambiguity as fail-closed (same executable => still owned) rather than reclaiming a live lock.
  if (platform === 'linux') return true
  return Math.abs(actual.startedAtMs - expected.startedAtMs) <= PROCESS_START_TOLERANCE_MS
}

export const parsePsLstart = (raw: string): number | null => {
  const match = PS_LSTART_RE.exec(raw.trim())
  if (!match) return null
  const [, monthName, dayRaw, hourRaw, minuteRaw, secondRaw, yearRaw] = match
  if (!monthName || !dayRaw || !hourRaw || !minuteRaw || !secondRaw || !yearRaw) return null
  const month = PS_MONTHS.indexOf(monthName)
  const day = Number(dayRaw)
  const hour = Number(hourRaw)
  const minute = Number(minuteRaw)
  const second = Number(secondRaw)
  const year = Number(yearRaw)
  if (month < 0 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const date = new Date(Date.UTC(year, month, day, hour, minute, second))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
    return null
  }
  return date.getTime()
}

export const parseLsofTxtPath = (raw: string): string | null => {
  for (const line of raw.split('\n')) {
    const fieldLine = line.endsWith('\r') ? line.slice(0, -1) : line
    if (!fieldLine.startsWith('n')) continue
    const exePath = fieldLine.slice(1)
    return exePath.length > 0 ? exePath : null
  }
  return null
}

export const parseWindowsIdentity = (
  raw: string
): { startedAtMs: number; exePath: string | null } | null => {
  const firstLine = raw
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0)
  if (!firstLine) return null
  const match = /^(\d+)\|([^|]*)$/.exec(firstLine.trim())
  if (!match) return null
  const [, msRaw, pathRaw] = match
  if (!msRaw || pathRaw === undefined) return null
  const startedAtMs = Number(msRaw)
  if (!Number.isSafeInteger(startedAtMs) || startedAtMs <= 0) return null
  const exePath = pathRaw.trim()
  return { startedAtMs, exePath: exePath.length > 0 ? exePath : null }
}

const resolveRealpath = (exePath: string): string | null => {
  try {
    const resolved = realpathSync(exePath)
    return resolved.length > 0 ? resolved : null
  } catch {
    return null
  }
}

const probeUnixStartTimeMs = (pid: number): number | null => {
  const args = ['-o', 'lstart=', '-p', String(pid)]
  const options: ExecFileSyncOptionsWithStringEncoding = {
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 4096,
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { ...auxiliaryProcessEnv(process.env), LC_ALL: 'C', TZ: 'UTC' },
  }
  try {
    return parsePsLstart(execFileSync('/bin/ps', args, options))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  try {
    return parsePsLstart(execFileSync('ps', args, options))
  } catch {
    return null
  }
}

const probeDarwinExePath = (pid: number): string | null => {
  const raw = execFileSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-F', 'pn'], {
    env: auxiliaryProcessEnv(process.env),
    encoding: 'utf8',
    timeout: 2000,
    maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return parseLsofTxtPath(raw)
}

const probeLinuxExePath = (pid: number): string | null => {
  const exePath = readlinkSync(`/proc/${pid}/exe`)
  if (!exePath || exePath.endsWith(' (deleted)')) return null
  return exePath
}

const probeWindowsIdentity = (pid: number): ProcessIdentity | null => {
  const script = [
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ',
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction Stop; `,
    'if ($p -and $p.CreationDate) { ',
    "$ms = [long]($p.CreationDate.ToUniversalTime() - ([datetime]'1970-01-01Z').ToUniversalTime()).TotalMilliseconds; ",
    '[Console]::Out.Write("$ms|$($p.ExecutablePath)") }',
  ].join('')
  const raw = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', script],
    {
      env: auxiliaryProcessEnv(process.env),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 65536,
      stdio: ['ignore', 'pipe', 'ignore'],
    }
  )
  const parsed = parseWindowsIdentity(raw)
  if (!parsed?.exePath) return null
  const exeRealpath = resolveRealpath(parsed.exePath)
  if (!exeRealpath) return null
  return { startedAtMs: parsed.startedAtMs, exeRealpath }
}

export const probeProcessIdentity = (
  pid: number,
  platform: NodeJS.Platform = process.platform
): ProcessIdentity | null => {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_PID) return null
  try {
    if (platform === 'win32') return probeWindowsIdentity(pid)
    if (platform !== 'darwin' && platform !== 'linux') return null
    const startedAtMs = probeUnixStartTimeMs(pid)
    if (startedAtMs === null) return null
    const exePath = platform === 'darwin' ? probeDarwinExePath(pid) : probeLinuxExePath(pid)
    if (!exePath) return null
    const exeRealpath = resolveRealpath(exePath)
    if (!exeRealpath) return null
    return { startedAtMs, exeRealpath }
  } catch {
    return null
  }
}
