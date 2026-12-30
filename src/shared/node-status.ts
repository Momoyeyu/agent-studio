import type { NodeStatus } from './types.ts'

const EXPECTED_EXIT_CODES: ReadonlySet<number> = new Set([0, 129, 143])

const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  HUP: 1,
  INT: 2,
  QUIT: 3,
  ILL: 4,
  TRAP: 5,
  ABRT: 6,
  FPE: 8,
  KILL: 9,
  SEGV: 11,
  PIPE: 13,
  ALRM: 14,
  TERM: 15,
  XCPU: 24,
  XFSZ: 25,
  VTALRM: 26,
  PROF: 27,
  WINCH: 28,
}

const parseSignalNumber = (signal: number | string | null | undefined): number | null => {
  if (typeof signal === 'number') {
    return Number.isFinite(signal) && signal > 0 ? Math.trunc(signal) : null
  }
  if (typeof signal !== 'string') return null
  const trimmed = signal.trim()
  if (/^\d+$/.test(trimmed)) {
    const num = Number(trimmed)
    return num > 0 ? num : null
  }
  const name = trimmed.toUpperCase().replace(/^SIG/, '')
  return SIGNAL_NUMBERS[name] ?? null
}

export const normalizePtyExitCode = (
  exitCode: number | null | undefined,
  signal?: number | string | null
): number | null => {
  if (exitCode !== null && exitCode !== undefined && exitCode !== 0) return exitCode
  const signalNumber = parseSignalNumber(signal)
  if (signalNumber !== null) return 128 + signalNumber
  return exitCode ?? null
}

export const isExpectedExitCode = (exitCode: number | null | undefined): boolean =>
  exitCode === null || exitCode === undefined || EXPECTED_EXIT_CODES.has(exitCode)

export const isAbnormalExitStatus = (
  status: NodeStatus | null | undefined,
  exitCode: number | null | undefined
): boolean => status === 'exited' && !isExpectedExitCode(exitCode)
