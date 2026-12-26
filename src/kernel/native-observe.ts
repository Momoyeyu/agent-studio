import { PUBLIC_CLI_CAPABILITIES } from '../shared/presets.ts'
import type { AgentNode, NativeCommandBlock, NativeCommandInfo } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'
import { hasLoneSlashDraft, probeComposerDraft } from './composer-draft-probe.ts'
import { hasNodeDraft } from './db-drafts.ts'
import { nativeLiveBlock } from './native-guards.ts'
import { nodePresetBrand } from './preset-resolution.ts'
import { hasProtectedInput, type LiveNode } from './pty-types.ts'
import type { StudioService } from './service.ts'

/** A palette entry as the CLI showed it. */
export type ObservedCommand = Pick<NativeCommandInfo, 'name' | 'argument_hint' | 'description'>

/** Entries are valid only for the live process (`incarnation`) that showed them. */
export type PaletteObservation =
  | { incarnation: number; commands: ObservedCommand[]; evidence: string[] }
  | { blocked: string; evidence: string[] }

const FIELD_CHARS = 200
const PALETTE_ROW_RE = /^\s*(?:[❯›>▶▸•*]\s+)?(\/[A-Za-z0-9][A-Za-z0-9._:-]{0,127})(?:\s+(.+))?$/
const HINT_RE = /^(?:[<[]|--?[A-Za-z]|\S*\|\S*)/

/** Palette rows (`/name  [hint]  description`) among the lines that appeared after typing `/`. */
export const parsePaletteRows = (lines: readonly string[]): ObservedCommand[] => {
  const seen = new Map<string, ObservedCommand>()
  for (const line of lines) {
    const match = PALETTE_ROW_RE.exec(stripAnsi(line).trimEnd())
    if (!match?.[1] || seen.has(match[1])) continue
    const parts = (match[2] ?? '')
      .split(/\s{2,}/)
      .map((part) => part.trim())
      .filter(Boolean)
    const hint = parts[0] && HINT_RE.test(parts[0]) ? parts.shift() : undefined
    seen.set(match[1], {
      name: match[1],
      argument_hint: hint?.slice(0, FIELD_CHARS) ?? null,
      description: parts.join(' ').slice(0, FIELD_CHARS) || null,
    })
  }
  return [...seen.values()].slice(0, 200)
}

const GUARD_MESSAGES: Partial<Record<NativeCommandBlock, string>> = {
  not_running: 'The target CLI is not running.',
  stale: 'The running CLI differs from the selected preset.',
  dialog_pending: 'A dialog or picker is open; it was not answered.',
  busy: 'The CLI is busy; observe it once it is idle.',
  draft_pending: 'The target has unsent input; nothing was typed.',
  queued: 'Other input is queued for the target.',
}

const PALETTE_WAIT_MS = 1_200
const PALETTE_POLL_MS = 60
const CLEAN_WAIT_MS = 1_000
const EVIDENCE_LINES = 12
const ESC = '\u001b'
const BACKSPACE = '\u007f'
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Predicates over one live process, checked again before every key this observation sends. */
const paletteProbe = (
  service: StudioService,
  node: AgentNode,
  live: LiveNode,
  brand: string,
  isAuthorized: () => boolean
) => {
  const { incarnation, userInputSeq, writer } = live
  const isSame = () =>
    service.pty.liveNodes.get(node.id) === live &&
    live.incarnation === incarnation &&
    !live.userStopped
  const untouched = () => isSame() && live.userInputSeq === userInputSeq
  // A prompt or detected interaction is never ours; our palette is only a local menu.
  const hasForeignDialog = () =>
    Boolean(
      live.activeInteraction || service.getInteraction(node.id) || writer.screenState().prompt
    )
  const hasDialog = () => hasForeignDialog() || Boolean(writer.screenState().contentBlocker)
  const composerClean = () => !probeComposerDraft(live.headless).hasDraft
  // The node row, its CLI and the caller's scope as requested; `--refresh` may have awaited.
  const isSameTarget = () => {
    const current = service.db.getNode(node.id)
    return Boolean(
      current &&
        !current.startup_command?.trim() &&
        nodePresetBrand(service.db, current) === brand &&
        isAuthorized()
    )
  }
  return {
    isSame,
    hasDialog,
    composerClean,
    canType: () =>
      untouched() &&
      isSameTarget() &&
      live.status === 'idle' &&
      !live.claudeWaiting &&
      !hasDialog() &&
      !hasProtectedInput(live) &&
      !hasNodeDraft(service.db.db, node.id) &&
      composerClean(),
    // Cleanup touches only what we typed: never a new dialog, another process or human input.
    mayClean: () => untouched() && !hasProtectedInput(live) && !hasForeignDialog(),
    isOnlyOurSlash: () => hasLoneSlashDraft(live.headless),
    lines: async () => {
      await writer.settledScreenState()
      return service.pty
        .getRenderedScreen(node.id, 40)
        .split('\n')
        .map((line) => line.trimEnd())
        .filter(Boolean)
    },
  }
}

type PaletteProbe = ReturnType<typeof paletteProbe>

const readPalette = async (probe: PaletteProbe, before: Set<string>) => {
  let fresh: string[] = []
  let commands: ObservedCommand[] = []
  for (let waited = 0; waited < PALETTE_WAIT_MS && !commands.length; waited += PALETTE_POLL_MS) {
    await sleep(PALETTE_POLL_MS)
    fresh = (await probe.lines()).filter((line) => !before.has(line))
    commands = parsePaletteRows(fresh)
  }
  if (commands.length > 0) {
    await sleep(PALETTE_POLL_MS * 2)
    fresh = (await probe.lines()).filter((line) => !before.has(line))
    commands = parsePaletteRows(fresh)
  }
  return { fresh, commands }
}

/** Esc closes only our open palette; a lone `/` left behind is removed with one Backspace. */
const dismissOwnPalette = async (live: LiveNode, probe: PaletteProbe, hasPalette: boolean) => {
  const { writer } = live
  if (hasPalette || writer.screenState().localMenu) writer.writeKey(ESC)
  await sleep(PALETTE_POLL_MS * 2)
  await writer.settledScreenState()
  if (probe.mayClean() && probe.isOnlyOurSlash()) writer.writeKey(BACKSPACE)
  let clean = false
  for (let waited = 0; waited <= CLEAN_WAIT_MS && !clean; waited += PALETTE_POLL_MS) {
    await sleep(PALETTE_POLL_MS)
    await writer.settledScreenState()
    clean = probe.mayClean() && probe.composerClean() && !probe.hasDialog()
  }
  return clean
}

/**
 * Explicit, guarded live observation of a node's command palette. Type `/` only after rechecking
 * the target, its CLI, the caller's scope and the composer right before the key. Read the screen,
 * then clean up only what we typed: one Esc for our open palette and at most one Backspace for a
 * lone `/`. Never Enter or a second Esc (Claude rewinds, Codex backtracks). A new dialog, user
 * input or a replaced process means blocked, and nothing is answered or dismissed.
 */
export const observeNativePalette = async (
  service: StudioService,
  node: AgentNode,
  isAuthorized: () => boolean = () => true
): Promise<PaletteObservation> => {
  if (node.startup_command?.trim()) {
    return { blocked: 'A custom startup command is never typed into.', evidence: [] }
  }
  const brand = nodePresetBrand(service.db, node)
  if (!PUBLIC_CLI_CAPABILITIES[brand]) {
    return { blocked: 'Only a known public CLI is observed, never a shell.', evidence: [] }
  }
  const guard = nativeLiveBlock(service, node, brand)
  const live = service.pty.liveNodes.get(node.id)
  if (guard || !live) {
    return {
      blocked: GUARD_MESSAGES[guard ?? 'not_running'] ?? 'Not observable now.',
      evidence: [],
    }
  }
  const probe = paletteProbe(service, node, live, brand, isAuthorized)
  const changed = {
    blocked: 'The target changed before observing; nothing was typed.',
    evidence: [],
  }
  return live.writer.enqueue(async (): Promise<PaletteObservation> => {
    if (!probe.canType()) return changed
    const before = new Set(await probe.lines())
    // The settled-screen wait can let input, a dialog, a restart or a scope change arrive.
    if (!probe.canType()) return changed
    if (!live.writer.writeKey('/')) {
      return { blocked: 'The target CLI is not running.', evidence: [] }
    }
    const { fresh, commands } = await readPalette(probe, before)
    const evidence = fresh.slice(-EVIDENCE_LINES).map((line) => line.slice(0, FIELD_CHARS))
    if (!probe.mayClean()) {
      return {
        blocked: 'Input, a dialog or a restart interrupted the observation; nothing was dismissed.',
        evidence,
      }
    }
    const clean = await dismissOwnPalette(live, probe, commands.length > 0)
    if (!probe.isSame()) {
      return { blocked: 'The CLI process changed during the observation.', evidence }
    }
    if (!clean) {
      return {
        blocked:
          'The composer did not return to a clean state, or a dialog is open; nothing was answered.',
        evidence,
      }
    }
    if (commands.length === 0)
      return { blocked: 'No command palette appeared after "/".', evidence }
    return { incarnation: live.incarnation, commands, evidence }
  })
}
