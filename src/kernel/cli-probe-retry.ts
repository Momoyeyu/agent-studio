import { execFile } from 'node:child_process'

const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ERR_CHILD_PROCESS_IO_TIMEOUT'])
const TRANSIENT_CODES = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'EBUSY', 'ETXTBSY'])

export type ProbeCommandFailureKind = 'timeout' | 'transient' | 'deterministic'

export type ProbeCommandResult =
  | { ok: true; output: string; attempts: number }
  | {
      ok: false
      kind: ProbeCommandFailureKind
      code: string | null
      attempts: number
      budgetExhausted: boolean
    }

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv
    cwd: string
    timeout: number
    killSignal: 'SIGKILL'
    maxBuffer: number
    windowsHide: boolean
    windowsVerbatimArguments?: boolean
    encoding: 'utf8'
  },
  callback: (error: unknown, stdout: unknown, stderr: unknown) => void
) => void

const defaultExecFile: ExecFileRunner = (file, args, options, callback) => {
  execFile(file, args, options, callback)
}

export const defaultProbeSleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
  })

const toCode = (code: unknown): string | null => {
  if (typeof code === 'string') return code
  if (typeof code === 'number') return String(code)
  return null
}

const errorDetails = (error: unknown): { kind: ProbeCommandFailureKind; code: string | null } => {
  const record = (error ?? {}) as { killed?: unknown; code?: unknown }
  const code = toCode(record.code)
  if (record.killed === true || (code !== null && TIMEOUT_CODES.has(code))) {
    return { kind: 'timeout', code: code ?? 'TIMEOUT' }
  }
  if (code !== null && TRANSIENT_CODES.has(code)) return { kind: 'transient', code }
  return { kind: 'deterministic', code }
}

export interface ProbeCommandOptions {
  file: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd: string
  timeoutMs: number
  maxBuffer: number
  maxAttempts: number
  retryDelayMs: number
  deadlineMs: number
  platform?: NodeJS.Platform
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  execFileImpl?: ExecFileRunner
}

const runAttempt = (
  opts: ProbeCommandOptions,
  timeout: number
): Promise<
  { output: string } | { failure: { kind: ProbeCommandFailureKind; code: string | null } }
> =>
  new Promise((resolve) => {
    const platform = opts.platform ?? process.platform
    const isBatch = platform === 'win32' && /\.(?:cmd|bat)$/i.test(opts.file)
    const command = isBatch ? opts.env.ComSpec || 'cmd.exe' : opts.file
    const args = isBatch ? ['/d', '/s', '/c', `"${opts.file}" ${opts.args.join(' ')}`] : opts.args
    const runner = opts.execFileImpl ?? defaultExecFile
    try {
      runner(
        command,
        args,
        {
          env: opts.env,
          cwd: opts.cwd,
          timeout,
          killSignal: 'SIGKILL',
          maxBuffer: opts.maxBuffer,
          windowsHide: true,
          ...(isBatch ? { windowsVerbatimArguments: true } : {}),
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve({ failure: errorDetails(error) })
            return
          }
          resolve({ output: String(stdout || stderr || '').slice(0, opts.maxBuffer) })
        }
      )
    } catch (error) {
      resolve({ failure: errorDetails(error) })
    }
  })

// Bounded retry (timeout/transient errors only; deterministic exits and clean empty output are never
// retried) under a per-read deadline: per-attempt caps never widen past timeoutMs, clamp to the
// remaining budget, and retries abort before sleeping past the deadline. Every attempt SIGKILLs, so
// simulated command+sleep time stays within the read budget (plus process-spawn/kill syscall cost).
export const runBoundedProbeCommand = async (
  opts: ProbeCommandOptions
): Promise<ProbeCommandResult> => {
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? defaultProbeSleep
  const attemptsCap = Math.max(1, Math.floor(opts.maxAttempts))
  let attempts = 0
  let lastFailure: { kind: ProbeCommandFailureKind; code: string | null } = {
    kind: 'timeout',
    code: 'READ_BUDGET_EXHAUSTED',
  }
  for (;;) {
    const remaining = opts.deadlineMs - now()
    if (remaining <= 0) {
      return { ok: false, ...lastFailure, attempts, budgetExhausted: true }
    }
    attempts += 1
    const result = await runAttempt(opts, Math.min(opts.timeoutMs, remaining))
    if ('output' in result) return { ok: true, output: result.output, attempts }
    lastFailure = result.failure
    const retryable = result.failure.kind === 'timeout' || result.failure.kind === 'transient'
    if (!retryable || attempts >= attemptsCap) {
      return { ok: false, ...result.failure, attempts, budgetExhausted: false }
    }
    if (opts.deadlineMs - now() <= opts.retryDelayMs) {
      return { ok: false, ...result.failure, attempts, budgetExhausted: true }
    }
    await sleep(opts.retryDelayMs)
  }
}
