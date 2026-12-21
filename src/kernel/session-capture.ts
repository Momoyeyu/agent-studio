import { extractCommandSessionId } from '../shared/handoff-command.ts'
import type { SessionCaptureSpec } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { createClaudeLineageTracker } from './session-capture/claude.ts'
import { statOrNull } from './session-capture/fs.ts'
import {
  createPromptSampler,
  inspectSessionFile,
  scanGlobSessionFiles,
} from './session-capture/glob-probe.ts'
import { createBoundModelProbe } from './session-capture/model-probe.ts'
import { probeBrandRegistry } from './session-capture/registry.ts'
import { prepareSessionCapture, SessionBindingState } from './session-capture/state.ts'
import { locateSessionTranscripts as findSessionTranscripts } from './session-capture/transcripts.ts'
import type {
  SessionCaptureHandle,
  SessionCaptureInput,
  SessionProbeHooks,
} from './session-capture/types.ts'
import { createSessionProbeScheduler } from './session-probe-scheduler.ts'

export { readFirstJsonLine } from './session-capture/fs.ts'
export {
  extractModelSwitchFromOutput,
  extractTranscriptModel,
  readTranscriptModelRecord,
} from './session-capture/models.ts'
export {
  type LocateSessionTranscriptsInput,
  locateSessionTranscripts,
} from './session-capture/transcripts.ts'
export type {
  SessionCaptureCandidate,
  SessionCaptureHandle,
  SessionCaptureInput,
} from './session-capture/types.ts'

const buildStdoutRegexes = (brand: string, spec: SessionCaptureSpec | undefined): RegExp[] => {
  const list: RegExp[] = []
  if (spec?.kind === 'stdout-regex') {
    const re = new RegExp(spec.pattern)
    list.push(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))
  }
  if (brand === 'agy') {
    list.push(
      /\bResume with[^\n]*?(?:\r?\n+\s*|[\s:]+)(?:\S*agy\s+)?--conversation[=:\s]+([0-9a-fA-F-]{36})/g
    )
    list.push(/^\s*Conversation ID:\s*([0-9a-fA-F-]{36})\b/gm)
    list.push(/^\s*Resuming conversation\s+([0-9a-fA-F-]{36})\b/gm)
  } else if (brand === 'codex') {
    list.push(
      /\bTo continue this session, run:?(?:\r?\n+\s*|\s+)(?:\S*codex\s+)?resume\s+([0-9a-fA-F-]{36})\b/g
    )
  } else if (brand === 'kimi') {
    list.push(/│\s+Session:\s+(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})/g)
    list.push(/\bSession:\s+(session_[0-9a-fA-F-]{36})\b/g)
    list.push(/^\s*Session(?:\s+ID)?:\s*(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})\b/gm)
    list.push(
      /\b(?:To resume[^\n]*?(?:\r?\n+\s*|[\s:]+))?(?:kimi\s+(?:-r|-S|--session)|--session)[=\s]+(session_[0-9a-fA-F-]{36}|[0-9a-fA-F-]{36})\b/g
    )
  }
  return list
}

export const extractSessionIdFromCommand = (command: string | null | undefined): string | null =>
  extractCommandSessionId(command)

const CWD_VERIFIED_STDOUT_BRANDS = new Set(['codex', 'kimi', 'gemini', 'qwen'])

const createStdoutScanner = (
  input: SessionCaptureInput,
  regexes: RegExp[],
  hooks: SessionProbeHooks,
  brand: string,
  isBound: () => boolean
) => {
  let scannedOffset = 0
  return (): string | null => {
    const totalLength = input.getOutputLength?.()
    if (totalLength !== undefined && totalLength <= scannedOffset) return null
    const raw = input.getOutput()
    let rawSlice = raw
    if (totalLength !== undefined) {
      const bufferStart = Math.max(0, totalLength - raw.length)
      // Overlap 512 raw chars (>= 128 stripped chars in typical TUI output) across probes.
      const from = Math.max(bufferStart, scannedOffset - 512)
      rawSlice = raw.slice(from - bufferStart)
      scannedOffset = totalLength
    }
    const slice = stripAnsi(rawSlice)
    if (!slice) return null
    for (const globalRe of regexes) {
      let latest: string | null = null
      for (const match of slice.matchAll(globalRe)) {
        const candidate = match[1]?.trim()
        if (candidate && !hooks.isUnavailable(candidate)) latest = candidate
      }
      if (!latest) continue
      if (hooks.shouldDeferNewSession) {
        const bound = isBound()
        // Terminal text is untrusted (a `cat` or echoed log can contain another cwd's resume hint).
        if (!bound || CWD_VERIFIED_STDOUT_BRANDS.has(brand)) {
          const verified = findSessionTranscripts({
            brand,
            preset: input.preset,
            cwd: input.cwd,
            sessionId: latest,
          }).some((file) => {
            const inspected = inspectSessionFile(brand, file, hooks.normalizedCwd, hooks.cwd)
            return (
              inspected.kind === 'candidate' &&
              (brand !== 'codex' || (inspected.id === latest && !inspected.filenameOnly))
            )
          })
          if (!verified) continue
        }
        if (hooks.shouldDeferNewSession({ id: latest, mtimeMs: Date.now(), source: 'stdout' })) {
          continue
        }
      }
      const emitted = hooks.emit(latest)
      if (emitted) return emitted
    }
    return null
  }
}

const createCoalescedProbe = (
  getCaptured: () => string | null,
  signal: AbortSignal,
  pass: (fresh: boolean) => string | null
) => {
  // Same-cwd peers wake each other via flushNow() during lineage checks and onCapture; coalesce
  // re-entrant flushes into one follow-up pass instead of recursing across N sibling nodes.
  let probing = false
  let pendingFresh = false
  return (fresh = false): string | null => {
    if (probing) {
      pendingFresh ||= fresh
      return getCaptured()
    }
    probing = true
    let result: string | null = getCaptured()
    let nextFresh = fresh
    try {
      do {
        pendingFresh = false
        result = pass(nextFresh)
        nextFresh = pendingFresh
      } while (pendingFresh && !signal.aborted)
    } finally {
      probing = false
      pendingFresh = false
    }
    return result
  }
}

const createProbeHooks = (
  input: SessionCaptureInput,
  normalizedCwd: string,
  binding: SessionBindingState
): SessionProbeHooks => ({
  startedAt: input.startedAt,
  cwd: input.cwd,
  normalizedCwd,
  isUnavailable: binding.isUnavailable,
  isStaleCandidate: binding.isStaleCandidate,
  shouldDeferNewSession: input.shouldDeferNewSession,
  checkPeerLineage: input.checkPeerLineage,
  onClaimedCandidate: input.onClaimedCandidate,
  hasResumeSignal: input.hasResumeSignal,
  noteBoundFile: binding.noteBoundFile,
  getChildPid: input.getChildPid,
  emit: binding.emit,
})

export const startSessionCapture = (input: SessionCaptureInput): SessionCaptureHandle => {
  const setup = prepareSessionCapture(input)
  const { brand, normalizedCwd } = setup
  const binding = new SessionBindingState(input, setup)
  const expectedInitialId = input.expectedInitialSessionId?.trim() || null
  const stdoutRegexes = buildStdoutRegexes(brand, input.spec)
  const hooks = createProbeHooks(input, normalizedCwd, binding)

  const scanStdout = createStdoutScanner(input, stdoutRegexes, hooks, brand, () =>
    Boolean(binding.captured)
  )
  const readPrompts = createPromptSampler(brand, Boolean(input.shouldDeferNewSession))
  const claudeLineage = createClaudeLineageTracker()
  const modelProbe = createBoundModelProbe(input, setup, binding)

  const probeSessions = (
    boundStat: ReturnType<typeof statOrNull>,
    fresh: boolean
  ): string | null => {
    const fromRegistry = probeBrandRegistry(setup, hooks, fresh)
    if (fromRegistry) return fromRegistry

    if (setup.globPatterns.length > 0) {
      binding.touchBoundFile(boundStat)
      const glob = scanGlobSessionFiles(
        {
          brand,
          patterns: setup.globPatterns,
          seenFiles: setup.seenFiles,
          expectedInitialId,
          getCaptured: () => binding.captured,
          getBoundFile: () => binding.boundFile,
          claudeLineage,
          readPrompts,
          hooks,
        },
        fresh
      )
      if (glob.outcome !== 'none') return glob.sessionId
    }

    if (stdoutRegexes.length > 0) {
      const emitted = scanStdout()
      if (emitted) return emitted
    }

    return binding.captured
  }

  const probeOnce = createCoalescedProbe(
    () => binding.captured,
    input.signal,
    (fresh) => {
      input.onProbeStart?.()
      const initialBound = binding.boundFile
      const boundStat = initialBound ? statOrNull(initialBound) : null
      const currentStat = binding.boundFile === initialBound ? boundStat : null
      const result = probeSessions(currentStat, fresh)
      modelProbe.probeTranscript(binding.boundFile === initialBound ? boundStat : null)
      return result
    }
  )

  const scheduler = createSessionProbeScheduler({
    probe: () => probeOnce(),
    enabled:
      setup.globPatterns.length > 0 ||
      stdoutRegexes.length > 0 ||
      setup.agyLastFiles.length > 0 ||
      setup.kimiIndexFiles.length > 0 ||
      brand === 'opencode',
    timeoutMs: input.timeoutMs,
    signal: input.signal,
  })

  const flushAll = () => {
    modelProbe.flushOutput()
    return probeOnce(true)
  }

  return {
    get boundFile() {
      return binding.boundFile
    },
    flushNow: flushAll,
    noteOutput: () => {
      modelProbe.noteOutput()
      scheduler.noteOutput()
    },
    noteSessionSignal: scheduler.noteSessionSignal,
    stop: (finalFlush = true) => {
      modelProbe.stop()
      if (finalFlush) flushAll()
      scheduler.stop()
    },
    done: scheduler.done,
  }
}

export const captureSessionId = async (input: SessionCaptureInput): Promise<void> => {
  let handle: SessionCaptureHandle | null = null
  await new Promise<void>((resolveDone) => {
    handle = startSessionCapture({
      ...input,
      timeoutMs: input.timeoutMs ?? 25000,
      onCapture: (id) => {
        input.onCapture(id)
        queueMicrotask(() => handle?.stop())
        resolveDone()
      },
    })
    if (input.signal.aborted) resolveDone()
    else void handle.done.then(resolveDone)
  })
}
