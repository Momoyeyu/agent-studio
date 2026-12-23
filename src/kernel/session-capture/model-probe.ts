import { createSessionModelCatalog, type SessionModelCatalog } from '../model-discovery.ts'
import { statOrNull } from './fs.ts'
import {
  extractModelSwitchFromOutput,
  normalizeModelOutputLines,
  readTranscriptModelRecord,
  shouldFlushModelOutputTail,
  type TranscriptModelRecord,
} from './models.ts'
import { readCaptureOutput } from './output.ts'
import { isQwenSidecarOrRegistry } from './qwen.ts'
import type { CaptureSetup, SessionBindingState } from './state.ts'
import { locateSessionTranscripts } from './transcripts.ts'
import type { DetectedModelMeta, ModelCommandRequest, SessionCaptureInput } from './types.ts'

const ESC = '\u001b'
const BEL = '\u0007'
const INCOMPLETE_ANSI_RE = new RegExp(
  `${ESC}(?!\\\\)(?:\\[[0-?]*[ -/]*|\\][^${BEL}${ESC}]*|[PX^_][^${ESC}]*)?$`
)
const MAX_PENDING_LINE_CHARS = 1024
const MAX_RECENT_SWITCH_KEYS = 12
const OUTPUT_SCAN_DEBOUNCE_MS = 100
const STALE_RECORD_TOLERANCE_MS = 250
const SAME_SWITCH_DEDUP_MS = 2000

interface ExplicitModelLock {
  model: string
  switchedAt: number
  file: string | null
  byteOffset: number
}

const fileByteSize = (file: string | null, stat: ReturnType<typeof statOrNull>): number =>
  file && !file.endsWith('.json') ? (stat?.size ?? 0) : 0

// A transcript record only supersedes a confirmed `/model` switch once it was written after that
// switch. Timestamp is authoritative when present; byte offset covers records without timestamps.
const isRecordStaleForLock = (
  record: TranscriptModelRecord,
  lock: ExplicitModelLock,
  file: string,
  fileMtimeMs: number
): boolean => {
  if (record.timestampMs !== null) {
    return record.timestampMs < lock.switchedAt - STALE_RECORD_TOLERANCE_MS
  }
  if (lock.file === file && record.byteOffset >= 0) {
    return record.byteOffset < lock.byteOffset
  }
  return fileMtimeMs < lock.switchedAt - STALE_RECORD_TOLERANCE_MS
}

// Scan each completed output line once so overlapping repaints never re-arm a released lock.
const createModelOutputScanner = (
  input: SessionCaptureInput,
  brand: string,
  onSwitch: (raw: string, explicit: boolean) => void
) => {
  let scannedOffset = 0
  let pendingRawTail = ''
  let pendingLine = ''
  let timer: ReturnType<typeof setTimeout> | null = null

  const scanNow = () => {
    if (input.signal.aborted) return
    const totalLength = input.getOutputLength?.()
    if (totalLength !== undefined && totalLength <= scannedOffset) return
    const raw = readCaptureOutput(input, scannedOffset, totalLength)
    if (!raw) return
    if (totalLength !== undefined) {
      // A trimmed, unread gap can leave a previous partial line or escape disconnected.
      if (totalLength - raw.length > scannedOffset) {
        pendingRawTail = ''
        pendingLine = ''
      }
      scannedOffset = totalLength
    }
    let chunk = pendingRawTail + raw
    pendingRawTail = chunk.match(INCOMPLETE_ANSI_RE)?.[0] ?? ''
    if (pendingRawTail) chunk = chunk.slice(0, -pendingRawTail.length)
    const lines = (pendingLine + normalizeModelOutputLines(chunk)).split('\n')
    const tail = lines.pop() ?? ''
    if (shouldFlushModelOutputTail(chunk, tail)) {
      lines.push(tail)
      pendingLine = ''
    } else {
      pendingLine = tail.slice(-MAX_PENDING_LINE_CHARS)
    }
    if (lines.length === 0) return
    const match = extractModelSwitchFromOutput(lines.join('\n'), brand, {
      hasModelCommandSignal: input.hasModelCommandSignal?.() ?? false,
    })
    if (match) onSwitch(match.model, match.explicit)
  }

  const noteOutput = () => {
    if (input.signal.aborted || timer) return
    timer = setTimeout(() => {
      timer = null
      scanNow()
    }, OUTPUT_SCAN_DEBOUNCE_MS)
    timer.unref?.()
  }

  const stop = () => {
    if (!timer) return
    clearTimeout(timer)
    timer = null
  }

  return { scanNow, noteOutput, stop }
}

interface ProbeDeps {
  isCaptured: () => boolean
  resolveFile: (boundStat: ReturnType<typeof statOrNull>) => {
    file: string | null
    stat: ReturnType<typeof statOrNull>
  }
  report: (model: string, meta?: DetectedModelMeta) => void
}

const createExplicitModelLock = (deps: ProbeDeps) => {
  let lock: ExplicitModelLock | null = null
  let pending: { model: string; switchedAt: number; confirmed: boolean } | null = null

  const arm = (model: string, switchedAt: number, confirmed = false) => {
    if (!deps.isCaptured()) {
      pending = { model, switchedAt, confirmed }
      return
    }
    if (
      !confirmed &&
      lock?.model === model &&
      switchedAt - lock.switchedAt < SAME_SWITCH_DEDUP_MS
    ) {
      return
    }
    const { file, stat } = deps.resolveFile(null)
    lock = { model, switchedAt, file, byteOffset: fileByteSize(file, stat) }
    deps.report(model, { explicit: true, confirmed, switchedAt })
  }

  const seed = (model: string, switchedAt: number) => {
    const bound = deps.resolveFile(null)
    lock = { model, switchedAt, file: bound.file, byteOffset: fileByteSize(bound.file, bound.stat) }
  }

  const reset = (clearPending: boolean) => {
    lock = null
    if (clearPending) pending = null
  }

  const flushPending = () => {
    if (!pending) return
    const { model, switchedAt, confirmed } = pending
    pending = null
    arm(model, switchedAt, confirmed)
  }

  // Returns the canonical model to keep when the lock stays authoritative, or null when the
  // transcript record is fresh and should take over.
  const guardRecord = (
    record: TranscriptModelRecord,
    file: string,
    fileStat: NonNullable<ReturnType<typeof statOrNull>>,
    isEquivalent: (a: string, b: string) => boolean
  ): string | null => {
    if (!lock) return null
    if (!lock.file) {
      lock.file = file
      lock.byteOffset = fileByteSize(file, fileStat)
    }
    if (isEquivalent(lock.model, record.model)) {
      const kept = lock.model
      lock = null
      return kept
    }
    if (isRecordStaleForLock(record, lock, file, fileStat.mtimeMs)) return lock.model
    lock = null
    return null
  }

  return {
    arm,
    seed,
    reset,
    flushPending,
    guardRecord,
    isActive: () => lock !== null,
  }
}

// Ignore out-of-order historical confirmations re-emitted by TUI repaints/resizes unless the
// user just submitted `/model` again to switch back.
const createSwitchHistoryGuard = (input: SessionCaptureInput) => {
  let keys: string[] = []
  return {
    reset: () => {
      keys = []
    },
    isHistoricalRepaint: (key: string): boolean => {
      const index = keys.lastIndexOf(key)
      if (index < 0) {
        keys.push(key)
        if (keys.length > MAX_RECENT_SWITCH_KEYS) keys.shift()
        return false
      }
      if (index === keys.length - 1) return false
      if (!input.hasModelCommandSignal?.()) return true
      keys.splice(index, 1)
      keys.push(key)
      return false
    },
  }
}

const createTranscriptFileResolver = (
  input: SessionCaptureInput,
  setup: CaptureSetup,
  binding: SessionBindingState
) => {
  let transcriptFile: string | null = null
  return {
    reset: () => {
      transcriptFile = null
    },
    resolve: (boundStat: ReturnType<typeof statOrNull>) => {
      const { captured, boundFile } = binding
      // Qwen binds sessions/<pid>.json first; sample the session's chats/*.jsonl for the model.
      const usableBound =
        boundFile && !(setup.brand === 'qwen' && isQwenSidecarOrRegistry(boundFile))
          ? boundFile
          : null
      if (!usableBound && !transcriptFile && captured) {
        transcriptFile =
          locateSessionTranscripts({
            brand: setup.brand,
            preset: input.preset,
            cwd: setup.cwd,
            sessionId: captured,
          })[0] ?? null
      }
      const file = usableBound ?? transcriptFile
      if (!file) return { file: null, stat: null }
      const stat = (file === boundFile ? boundStat : null) ?? statOrNull(file)
      if (!stat && file === transcriptFile) transcriptFile = null
      return { file: stat ? file : null, stat }
    },
  }
}

// Evidence confirms a `/model` only when Studio observed the command in this run: a targeted
// command must match the requested model (so rejections and stale repaints never confirm), and a
// bare picker must land on a model other than the one already reported (so cancelling never does).
const createRequestConfirmer = (
  input: SessionCaptureInput,
  catalog: SessionModelCatalog,
  getLastReported: () => string | null
) => {
  return (detected: string, record?: { value: TranscriptModelRecord; fileMtimeMs: number }) => {
    const request: ModelCommandRequest | null = input.getModelCommandRequest?.() ?? null
    if (!request) return false
    if (record) {
      const at = record.value.timestampMs ?? record.fileMtimeMs
      if (at < request.at - STALE_RECORD_TOLERANCE_MS) return false
    }
    const lastReported = getLastReported()
    const confirmed = request.model
      ? catalog.isEquivalent(request.model, detected)
      : request.picker && (lastReported === null || !catalog.isEquivalent(lastReported, detected))
    if (confirmed) input.clearModelCommandRequest?.()
    return confirmed
  }
}

export const createBoundModelProbe = (
  input: SessionCaptureInput,
  setup: CaptureSetup,
  binding: SessionBindingState
) => {
  const catalog = createSessionModelCatalog(input.preset, setup.brand)
  const enabled =
    Boolean(input.onModelDetected) && setup.brand !== 'agy' && setup.brand !== 'opencode'
  let lastSession: string | null = null
  let lastFile: string | null = null
  let lastFileKey = ''
  let lastReported: string | null = null
  const history = createSwitchHistoryGuard(input)
  const files = createTranscriptFileResolver(input, setup, binding)
  const confirmModelRequest = createRequestConfirmer(input, catalog, () => lastReported)

  const reportModel = (model: string, meta?: DetectedModelMeta) => {
    if (!input.onModelDetected || !binding.captured) return
    // A confirmed `/model` still reports when the session already ran that model, so a drifted
    // `node.model` can catch up with the user's explicit choice.
    if (!meta?.confirmed && lastReported && catalog.isEquivalent(lastReported, model)) return
    lastReported = model
    input.onModelDetected(model, meta)
  }

  const lock = createExplicitModelLock({
    isCaptured: () => Boolean(binding.captured),
    resolveFile: files.resolve,
    report: reportModel,
  })

  const resetForSession = (sessionId: string) => {
    const switchedSession = lastSession !== null && lastSession !== sessionId
    lastSession = sessionId
    lastFile = null
    lastFileKey = ''
    files.reset()
    history.reset()
    lock.reset(switchedSession)
    const initial = input.initialModel
    if (!switchedSession && initial?.sessionId === sessionId && initial.model.trim()) {
      lastReported = initial.model.trim()
      lock.seed(lastReported, initial.switchedAt)
      return
    }
    lastReported = null
  }

  const probeTranscript = (boundStat: ReturnType<typeof statOrNull>) => {
    if (!enabled || !binding.captured) return
    if (binding.captured !== lastSession) resetForSession(binding.captured)
    lock.flushPending()
    const { file, stat: fileStat } = files.resolve(boundStat)
    if (!file || !fileStat) return
    if (file !== lastFile) {
      lastFile = file
      lastFileKey = ''
    }
    const fileKey = `${fileStat.mtimeMs}:${fileStat.size}`
    if (fileKey === lastFileKey) return
    lastFileKey = fileKey
    const record = readTranscriptModelRecord(file, setup.brand)
    if (!record) return
    const kept = lock.guardRecord(record, file, fileStat, catalog.isEquivalent)
    if (kept) {
      lastReported = kept
      return
    }
    const resolved = record.fromCommand ? catalog.resolve(record.model) : record.model
    const confirmed = confirmModelRequest(resolved, {
      value: record,
      fileMtimeMs: fileStat.mtimeMs,
    })
    reportModel(resolved, confirmed ? { confirmed: true } : undefined)
  }

  const scanner = createModelOutputScanner(input, setup.brand, (raw, explicit) => {
    // Passive `model:` status lines must not override a confirmed switch before the transcript
    // catches up (e.g. a stale TUI header repaint).
    if (!explicit && lock.isActive()) return
    const resolved = catalog.resolve(raw)
    if (explicit && history.isHistoricalRepaint(`explicit:${resolved.toLowerCase()}`)) return
    const confirmed = confirmModelRequest(resolved)
    // A passive footer repeating the reported model is not a switch; locking on it would block the
    // next real footer change. It may still confirm an explicit `/model <same>`.
    const isRepeat = lastReported !== null && catalog.isEquivalent(lastReported, resolved)
    if (!explicit && !confirmed && isRepeat) return
    lock.arm(resolved, Date.now(), confirmed)
  })
  const noop = () => {}

  return {
    probeTranscript,
    flushOutput: enabled ? scanner.scanNow : noop,
    noteOutput: enabled ? scanner.noteOutput : noop,
    stop: scanner.stop,
  }
}
