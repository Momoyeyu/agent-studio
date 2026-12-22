import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import {
  buildKittyBufferRestoreSeq,
  createKittyKeyboardState,
  resolveTerminalShortcut,
  restoreKittyKeyboardState,
} from '../../src/renderer/src/components/terminal-shortcuts.ts'
import { resolveImagePaste } from '../../src/shared/image-paste.ts'
import { isKernelAnsweredTerminalReply } from '../../src/shared/terminal.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const require = createRequire(import.meta.url)
const { Terminal: HeadlessTerminal } =
  require('@xterm/headless') as typeof import('@xterm/headless')

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate: () => boolean, timeoutMs = 10000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(20)
  }
  return false
}

const FAKE_KITTY_TUI_SOURCE = `
const { appendFileSync } = require('node:fs')
const rxLog = process.env.PROBE_RX_LOG
const flags = process.env.FAKE_KITTY_FLAGS || '5'
const alt = process.env.FAKE_ALT_SCREEN === '1'
const nested = process.env.FAKE_NESTED_PUSH || ''
const cleanup = () => { process.stdout.write('\\u001b[<u\\u001b[?1049l\\u001b[0m'); process.exit(0) }
process.on('SIGTERM', cleanup)
process.on('SIGINT', cleanup)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()
process.stdin.on('data', (buf) => {
  if (rxLog) appendFileSync(rxLog, JSON.stringify({ text: buf.toString('utf8') }) + '\\n')
  if (buf.toString('utf8').includes('\\u0004')) cleanup()
})
process.stdout.write('\\u001b[?u\\u001b[>0q\\u001b[c\\u001b[6n\\u001b]11;?\\u0007')
setTimeout(() => {
  if (alt) process.stdout.write('\\u001b[?1049h\\u001b[H')
  process.stdout.write('\\u001b[>' + flags + 'u\\u001b[?u\\u001b[6n')
  if (nested) process.stdout.write('\\u001b[>' + nested + 'u\\u001b[?u')
  console.log('FAKE_TUI_READY flags=' + flags)
}, 250)
setInterval(() => {}, 1000)
`

const readRxTexts = (path: string): string[] => {
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { text: string }).text)
}

const whichBinary = (bin: string): boolean => {
  const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], {
    encoding: 'utf8',
  })
  return res.status === 0
}

describe('v0.5.0 renderer ↔ kernel Kitty negotiation and reply deduplication', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let projectId: string
  let studioHome: string
  let projectRoot: string
  let prevStudioHome: string | undefined
  const tempDirs: string[] = []

  const makeTemp = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(async () => {
    studioHome = makeTemp('studio-v050-input-home-')
    projectRoot = makeTemp('studio-v050-input-root-')
    prevStudioHome = process.env.AGENT_STUDIO_HOME
    process.env.AGENT_STUDIO_HOME = studioHome
    kernel = await bootstrapKernel({
      dbPath: ':memory:',
      masterToken: 'probe-master-token',
      autoRestore: false,
    })
    projectId = kernel.service.createProject({ name: 'probe', root_dir: projectRoot }).id
  })

  afterEach(async () => {
    await kernel.shutdown()
    if (prevStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME
    else process.env.AGENT_STUDIO_HOME = prevStudioHome
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  // Mirrors TerminalView's hydration + sendInput dedup path against the live kernel PTY.
  const attachSimulatedRenderer = async (node: AgentNode) => {
    const snapshot = await kernel.pty.getSnapshotAsync(node)
    const term = new HeadlessTerminal({
      cols: snapshot.cols || 120,
      rows: snapshot.rows || 32,
      allowProposedApi: true,
      vtExtensions: { kittyKeyboard: true },
    })
    const kitty = createKittyKeyboardState()
    if (snapshot.kitty_state) restoreKittyKeyboardState(kitty, snapshot.kitty_state)
    const forwarded: string[] = []
    let hydrating = true
    term.onData((data) => {
      if (hydrating || isKernelAnsweredTerminalReply(data)) return
      forwarded.push(data)
      kernel.pty.writeInput(node.id, data)
    })
    await new Promise<void>((resolve) => term.write(snapshot.data, () => resolve()))
    if (!snapshot.serialized && snapshot.kitty_state) {
      const state = snapshot.kitty_state
      const restoreSeq = buildKittyBufferRestoreSeq(
        state.alt_active ? state.alt_flags : state.main_flags,
        state.alt_active ? state.alt_stack : state.main_stack
      )
      await new Promise<void>((resolve) => term.write(restoreSeq, () => resolve()))
    }
    hydrating = false
    return { term, kitty, forwarded, snapshot }
  }

  it('answers background-node Kitty/DA/XTVERSION/CPR queries exactly once without renderer duplicates', async () => {
    for (const cfg of [
      { id: 'main-5', flags: '5', alt: false, nested: '', queries: 2, cprQueries: 2, active: 5 },
      {
        id: 'alt-7-nested-1',
        flags: '7',
        alt: true,
        nested: '1',
        queries: 3,
        cprQueries: 2,
        active: 1,
      },
    ]) {
      const rxLog = join(studioHome, `rx-${cfg.id}.jsonl`)
      kernel.service.upsertPreset({
        id: cfg.id,
        display_name: cfg.id,
        command: process.execPath,
        args: ['-e', FAKE_KITTY_TUI_SOURCE],
        env: {
          PROBE_RX_LOG: rxLog,
          FAKE_KITTY_FLAGS: cfg.flags,
          FAKE_ALT_SCREEN: cfg.alt ? '1' : '0',
          FAKE_NESTED_PUSH: cfg.nested,
        },
      })
      const { root } = await kernel.service.createTask({
        project_id: projectId,
        name: cfg.id,
        preset_id: cfg.id,
      })
      expect(await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE_TUI_READY'))).toBe(true)
      // Leave the node unopened in the background until the kernel answers its queries, then hydrate.
      expect(
        await waitFor(() => readRxTexts(rxLog).join('').includes(`\u001b[?${cfg.active}u`))
      ).toBe(true)
      const view = await attachSimulatedRenderer(root)
      await sleep(100)

      const allRx = readRxTexts(rxLog).join('')
      const ESC = '\u001b'
      const kittyReplies = allRx.match(new RegExp(`${ESC}\\[\\?\\d+u`, 'g')) ?? []
      const daReplies = allRx.match(new RegExp(`${ESC}\\[\\?1;2c`, 'g')) ?? []
      const xtReplies = allRx.match(new RegExp(`${ESC}P>\\|[^${ESC}]*${ESC}\\\\`, 'g')) ?? []
      const cprReplies = allRx.match(new RegExp(`${ESC}\\[\\d+;\\d+R`, 'g')) ?? []

      expect(kittyReplies, cfg.id).toHaveLength(cfg.queries)
      expect(kittyReplies.at(-1), cfg.id).toBe(`\u001b[?${cfg.active}u`)
      // ConPTY interposes its own DA1/CPR replies between child and terminal; Kitty passes through.
      if (process.platform === 'win32') {
        expect(daReplies.length, cfg.id).toBeLessThanOrEqual(1)
        expect(cprReplies.length, cfg.id).toBeGreaterThanOrEqual(cfg.cprQueries)
      } else {
        expect(daReplies, cfg.id).toHaveLength(1)
        expect(cprReplies, cfg.id).toHaveLength(cfg.cprQueries)
      }
      expect(xtReplies, cfg.id).toHaveLength(1)
      expect(
        view.forwarded.filter((data) => isKernelAnsweredTerminalReply(data)),
        cfg.id
      ).toEqual([])
      expect(view.kitty.flags, cfg.id).toBe(cfg.active)
      expect(view.snapshot.kitty_flags ?? 0, cfg.id).toBeGreaterThan(0)
    }
  }, 20000)

  it('never swallows user keystrokes, Kitty image-paste shortcuts, or OSC color replies', () => {
    const mustPass = [
      '\u001b[120;5u', // Ctrl+X
      '\u001b[115;5u', // Ctrl+S
      '\u001b[13;5u', // Ctrl+Enter
      '\u001b[13;2u', // Shift+Enter
      '\u001b[118;5u', // Ctrl+V image paste (macOS / Codex)
      '\u001b[118;3u', // Alt+V image paste (Windows)
      '\u001b[45;5u', // Ctrl+- undo
      '\u001b[115;5:3u', // Kitty key release
      '\u001b[27;9;107~', // Cmd+K modifyOtherKeys
      '\u001b]11;rgb:1a1a/1a1a/1a1a\u001b\\', // OSC background color reply
    ]
    for (const seq of mustPass) {
      expect(isKernelAnsweredTerminalReply(seq), JSON.stringify(seq)).toBe(false)
    }

    const macCtx = { platform: 'darwin', hasSelection: false, kittyFlags: 5 }
    const key = (overrides: Record<string, unknown>) => ({
      key: '',
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      type: 'keydown',
      ...overrides,
    })
    expect(resolveTerminalShortcut(key({ key: 'Enter', shiftKey: true }), macCtx)).toEqual({
      type: 'passthrough',
    })
    expect(
      resolveTerminalShortcut(key({ key: 'Enter', shiftKey: true }), { ...macCtx, kittyFlags: 0 })
    ).toEqual({ type: 'send', data: '\u001b\r' })
    expect(
      resolveTerminalShortcut(key({ key: 'k', metaKey: true }), { ...macCtx, kittyFlags: 0 })
    ).toEqual({ type: 'send', data: '\u001b[27;9;107~' })
    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'darwin',
        kittyKeyboard: true,
        imagePath: '/tmp/a.png',
      })
    ).toEqual({ type: 'send', data: '\u001b[118;5u' })
    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'win32',
        kittyKeyboard: true,
        imagePath: 'C:\\a.png',
      })
    ).toEqual({ type: 'send', data: '\u001b[118;3u' })
  })
})

const runRealCliMatrix = process.env.PROBE_REAL_CLIS === '1'

describe.runIf(runRealCliMatrix)(
  'v0.5.0 real CLI background-start Kitty matrix (PROBE_REAL_CLIS=1)',
  () => {
    let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
    let prevStudioHome: string | undefined
    const tempDirs: string[] = []

    beforeEach(async () => {
      const home = mkdtempSync(join(tmpdir(), 'studio-v050-realcli-home-'))
      tempDirs.push(home)
      prevStudioHome = process.env.AGENT_STUDIO_HOME
      process.env.AGENT_STUDIO_HOME = home
      kernel = await bootstrapKernel({
        dbPath: ':memory:',
        masterToken: 'probe-master-token',
        autoRestore: false,
      })
    })

    afterEach(async () => {
      await kernel.shutdown()
      if (prevStudioHome === undefined) delete process.env.AGENT_STUDIO_HOME
      else process.env.AGENT_STUDIO_HOME = prevStudioHome
      for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    for (const cli of ['claude', 'codex', 'kimi', 'gemini', 'qwen', 'opencode', 'agy']) {
      it.runIf(whichBinary(cli))(
        `negotiates Kitty on background ${cli} start and stays responsive`,
        async () => {
          const cwd = mkdtempSync(join(tmpdir(), `studio-v050-${cli}-`))
          tempDirs.push(cwd)
          const cliProject = kernel.service.createProject({ name: `probe-${cli}`, root_dir: cwd })
          const { task, root } = await kernel.service.createTask({
            project_id: cliProject.id,
            name: `probe-${cli}`,
            preset_id: cli,
          })
          await sleep(5000)
          const snapshot = await kernel.pty.getSnapshotAsync(root)
          expect(snapshot.kitty_flags ?? 0, `${cli} kitty_flags`).toBeGreaterThan(0)

          kernel.pty.writeInput(root.id, '\u001b[13;2u')
          await sleep(250)
          kernel.pty.writeInput(root.id, '\u001b[120;5u')
          await sleep(350)
          expect(kernel.pty.peek(root, 14).trim().length).toBeGreaterThan(0)
          kernel.pty.writeInput(root.id, '\u001b')
          await kernel.service.deleteTask(task.id)
        },
        30000
      )
    }
  }
)
