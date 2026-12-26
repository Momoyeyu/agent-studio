import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Terminal } from '@xterm/headless'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { stripAnsi } from '../../src/kernel/ansi.ts'
import { hasLoneSlashDraft, probeComposerDraft } from '../../src/kernel/composer-draft-probe.ts'
import { type CallerContext, dispatchRpc, type RpcBody } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { extractHeadlessLines } from '../../src/kernel/headless-text.ts'
import { observeNativePalette } from '../../src/kernel/native-observe.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import type { LiveNode } from '../../src/kernel/pty-types.ts'
import { StudioService } from '../../src/kernel/service.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'
import type { AgentNode, NativeCatalog } from '../../src/shared/types.ts'

const helpMock = vi.hoisted(() => {
  const state = { pending: Promise.resolve<null>(null) }
  return { state, readTrustedHelp: vi.fn(() => state.pending) }
})

vi.mock('../../src/kernel/native-discovery.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/kernel/native-discovery.ts')>()),
  readTrustedHelp: helpMock.readTrustedHelp,
}))

const COLS = 80
const ROWS = 24
const ESC = '\u001b'
const BACKSPACE = '\u007f'
const PALETTE_ROWS = [
  '  /model            [model]   Switch the model',
  '  /status                     Show session status',
]
const NOTHING_TYPED = {
  blocked: expect.stringContaining('nothing was typed'),
  evidence: [],
}
const NOTHING_DISMISSED = { blocked: expect.stringContaining('nothing was dismissed') }

const dirs: string[] = []
const dbs: StudioDb[] = []
const terminals: Terminal[] = []

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  helpMock.state.pending = Promise.resolve(null)
  helpMock.readTrustedHelp.mockClear()
  for (const term of terminals.splice(0)) term.dispose()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const createFixture = async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-observe-cwd-')))
  dirs.push(cwd)
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
  vi.spyOn(pty, 'isLive').mockReturnValue(false)
  const stop = vi.spyOn(pty, 'stop').mockResolvedValue()
  const start = vi.spyOn(pty, 'start').mockResolvedValue()
  vi.spyOn(pty, 'getRenderedScreen').mockImplementation((nodeId, lines = 32) => {
    const entry = pty.liveNodes.get(nodeId)
    return entry ? extractHeadlessLines(entry.headless, lines) : ''
  })
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const project = service.createProject({ name: 'p', directories: [cwd] })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'observe',
    preset_id: 'claude',
    root_name: 'root',
  })
  start.mockClear()
  stop.mockClear()
  const recruit = (name: string, parent: AgentNode) =>
    service.recruit({ task_id: task.id, parent_id: parent.id, name, start: false })
  const rpc = <T>(method: string, body: RpcBody, ctx: CallerContext) =>
    dispatchRpc(method, { task_id: task.id, ...body }, ctx, {
      service,
      broadcast: () => {},
    }) as Promise<T>
  return { db, pty, service, task, root, recruit, rpc, start, stop }
}

const renderScreen = (term: Terminal, lines: string[]) =>
  new Promise<void>((resolve) => {
    term.write(`\u001bc${lines.join('\r\n')}\r\n`, resolve)
  })

interface FakeScreenState {
  prompt: { label: string } | null
  localMenu: boolean
}

interface FakeCliOptions {
  glyph?: string
  opensPalette?: boolean
  draftAfterEsc?: string
  onSlash?: (live: LiveNode, screen: FakeScreenState) => void
  onSettled?: () => void | Promise<void>
}

const goLive = async (pty: PtyManager, node: AgentNode, options: FakeCliOptions = {}) => {
  const glyph = options.glyph ?? '❯'
  const opensPalette = options.opensPalette ?? true
  const headless = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
  terminals.push(headless)
  const screen: FakeScreenState = { prompt: null, localMenu: false }
  const keys: string[] = []
  let settledHook = options.onSettled
  let draft = ''
  let pendingWrite = renderScreen(headless, ['⏺ Ready.', `${glyph} ${draft}`.trimEnd()])
  const redraw = (nextDraft: string, rowsBelow: string[] = []) => {
    draft = nextDraft
    const lines = ['⏺ Ready.', `${glyph} ${draft}`.trimEnd(), ...rowsBelow]
    pendingWrite = pendingWrite.then(() => renderScreen(headless, lines))
  }
  const screenState = () => ({
    prompt: screen.prompt,
    localMenu: screen.localMenu,
    contentBlocker: screen.prompt?.label ?? (screen.localMenu ? 'local menu' : null),
  })
  const live = {
    nodeId: node.id,
    taskId: node.task_id,
    capabilities: PUBLIC_CLI_CAPABILITIES[node.preset_id] ?? null,
    incarnation: 1,
    userStopped: false,
    status: 'idle',
    claudeWaiting: false,
    activeInteraction: null,
    userComposing: false,
    userTyping: false,
    hasUnsubmittedPaste: false,
    userDraftChars: 0,
    promptDraft: '',
    draftSlashCommand: false,
    userInputSeq: 0,
    deferredPrompts: [],
    headless,
    writer: {
      hasQueuedWork: false,
      enqueue: <T>(job: () => Promise<T>) => job(),
      writeKey: (key: string) => {
        keys.push(key)
        if (key === '/') {
          redraw('/', opensPalette ? PALETTE_ROWS : [])
          options.onSlash?.(live as unknown as LiveNode, screen)
        }
        if (key === ESC) redraw(options.draftAfterEsc ?? '/')
        if (key === BACKSPACE) redraw(draft.slice(0, -1))
        return true
      },
      screenState,
      settledScreenState: async () => {
        await pendingWrite
        const hook = settledHook
        settledHook = undefined
        await hook?.()
        return screenState()
      },
    },
  } as unknown as LiveNode
  pty.liveNodes.set(node.id, live)
  await pendingWrite
  return { live, keys, headless }
}

const observe = async (service: StudioService, node: AgentNode, isAuthorized?: () => boolean) => {
  vi.useFakeTimers()
  const pending = observeNativePalette(service, node, isAuthorized)
  await vi.advanceTimersByTimeAsync(5_000)
  return pending
}

describe('hasLoneSlashDraft', () => {
  const render = async (ansi: string) => {
    const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true })
    terminals.push(term)
    await renderScreen(term, ansi.split('\r\n'))
    return term
  }

  const boxedKimi = (draft: string) => {
    const width = 56
    const rule = '─'.repeat(width - 2)
    const content = ` > ${draft}`
    const padded = content + ' '.repeat(Math.max(0, width - 2 - stripAnsi(content).length))
    return [
      '  Worked for 1s · done 12:55 AM',
      `╭${rule}╮`,
      `│${padded}│`,
      `╰${rule}╯`,
      '  context: 18% (21.3k/125k)',
    ].join('\r\n')
  }

  it.each([
    ['a Claude prompt', '⏺ Ready.\r\n❯ /'],
    ['a Codex prompt', '⏺ Ready.\r\n› /'],
    ['a boxed Kimi composer', boxedKimi('/')],
  ])('is true for a lone slash in %s', async (_label, ansi) => {
    expect(hasLoneSlashDraft(await render(ansi))).toBe(true)
  })

  it.each([
    ['a partial command', '⏺ Ready.\r\n❯ /mo'],
    ['a command with arguments', '⏺ Ready.\r\n❯ / x'],
    ['an empty composer', '⏺ Ready.\r\n❯ '],
    ['plain text', '⏺ Ready.\r\n❯ hello'],
    ['a screen with no composer', '⏺ Done.\r\n  All tests passed.'],
  ])('is false for %s', async (_label, ansi) => {
    expect(hasLoneSlashDraft(await render(ansi))).toBe(false)
  })
})

describe('observeNativePalette', () => {
  it('reads the palette, closes it with one Esc and clears the lone slash with one Backspace', async () => {
    const { pty, service, root, start, stop } = await createFixture()
    const { keys, headless } = await goLive(pty, root)
    const result = await observe(service, root)
    expect(keys).toEqual(['/', ESC, BACKSPACE])
    expect(result).toMatchObject({
      incarnation: 1,
      commands: [
        { name: '/model', argument_hint: '[model]', description: 'Switch the model' },
        { name: '/status', argument_hint: null, description: 'Show session status' },
      ],
    })
    expect(probeComposerDraft(headless)).toEqual({ hasDraft: false })
    expect(start).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
  })

  it('clears a lone slash with Backspace only when no palette or local menu appears', async () => {
    const { pty, service, root } = await createFixture()
    const { keys, headless } = await goLive(pty, root, { opensPalette: false })
    const result = await observe(service, root)
    expect(keys).toEqual(['/', BACKSPACE])
    expect(result).toMatchObject({
      blocked: expect.stringContaining('No command palette appeared'),
    })
    expect(probeComposerDraft(headless)).toEqual({ hasDraft: false })
  })

  it('sends no Backspace when Esc leaves more than a lone slash in the composer', async () => {
    const { pty, service, root } = await createFixture()
    const { keys } = await goLive(pty, root, { draftAfterEsc: '/model' })
    const result = await observe(service, root)
    expect(keys).toEqual(['/', ESC])
    expect(result).toMatchObject({
      blocked: expect.stringContaining('did not return to a clean state'),
    })
  })

  it('types nothing when caller scope is lost during the settled-screen wait', async () => {
    const { pty, service, root } = await createFixture()
    const { keys } = await goLive(pty, root)
    const isAuthorized = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const result = await observe(service, root, isAuthorized)
    expect(isAuthorized).toHaveBeenCalledTimes(2)
    expect(keys).toEqual([])
    expect(result).toEqual(NOTHING_TYPED)
  })

  it.each<[string, Parameters<StudioDb['updateNode']>[1]]>([
    ['its CLI brand changes', { preset_id: 'codex' }],
    ['a startup command is set on it', { startup_command: 'claude --resume' }],
  ])('types nothing when %s during the settled-screen wait', async (_label, patch) => {
    const { db, pty, service, root } = await createFixture()
    const { keys } = await goLive(pty, root, {
      onSettled: () => {
        db.updateNode(root.id, patch)
      },
    })
    const result = await observe(service, root)
    expect(keys).toEqual([])
    expect(result).toEqual(NOTHING_TYPED)
  })

  it('types nothing when the live process is replaced during the settled-screen wait', async () => {
    const { pty, service, root } = await createFixture()
    let replaceProcess: () => void = () => {}
    const { keys, live } = await goLive(pty, root, { onSettled: () => replaceProcess() })
    replaceProcess = () => {
      pty.liveNodes.set(root.id, { ...live, incarnation: 2 })
    }
    const result = await observe(service, root)
    expect(keys).toEqual([])
    expect(result).toEqual(NOTHING_TYPED)
  })

  it('dismisses nothing when a foreign dialog arrives right after "/"', async () => {
    const { pty, service, root } = await createFixture()
    const { keys } = await goLive(pty, root, {
      onSlash: (_live, screen) => {
        screen.prompt = { label: 'Do you want to proceed?' }
      },
    })
    const result = await observe(service, root)
    expect(keys).toEqual(['/'])
    expect(result).toMatchObject(NOTHING_DISMISSED)
  })

  it.each<[string, (live: LiveNode) => void]>([
    [
      'new user input arrives',
      (live) => {
        live.userInputSeq += 1
      },
    ],
    [
      'the user starts typing',
      (live) => {
        live.userTyping = true
      },
    ],
  ])('dismisses nothing when %s right after "/"', async (_label, interrupt) => {
    const { pty, service, root } = await createFixture()
    const { keys } = await goLive(pty, root, { onSlash: (live) => interrupt(live) })
    const result = await observe(service, root)
    expect(keys).toEqual(['/'])
    expect(result).toMatchObject(NOTHING_DISMISSED)
  })
})

describe('node.nativeCommands with observe', () => {
  it('rechecks caller scope after a pending refresh before typing into the palette', async () => {
    const { db, pty, service, task, root, recruit, rpc, start, stop } = await createFixture()
    const child = await recruit('child', root)
    const grandchild = await recruit('grandchild', child)
    const { keys } = await goLive(pty, grandchild)
    let resolveHelp: (value: null) => void = () => {}
    helpMock.state.pending = new Promise<null>((resolve) => {
      resolveHelp = resolve
    })
    const pendingCatalog = rpc<NativeCatalog>(
      'node.nativeCommands',
      { target: grandchild.id, observe: true, refresh: true },
      { isMaster: false, node: child }
    )
    expect(helpMock.readTrustedHelp).toHaveBeenCalledWith('claude', { refresh: true })
    service.moveNode(task.id, grandchild.id, root.id)
    expect(db.getNode(grandchild.id)?.parent_id).toBe(root.id)
    resolveHelp(null)
    const catalog = await pendingCatalog
    expect(keys).toEqual([])
    expect(start).not.toHaveBeenCalled()
    expect(stop).not.toHaveBeenCalled()
    expect(catalog.unavailable).toContainEqual({
      what: 'live command list',
      reason: expect.stringContaining('nothing was typed'),
    })
  })
})
