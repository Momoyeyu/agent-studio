import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import {
  applyKittyKeyboardPop,
  applyKittyKeyboardPush,
  applyKittyKeyboardSet,
  buildKittyBufferRestoreSeq,
  createKittyKeyboardState,
  type KittyKeyboardState,
  restoreKittyKeyboardState,
  swapKittyKeyboardBuffer,
} from '../../src/renderer/src/components/terminal-shortcuts.ts'
import type { AgentNode, TerminalSnapshot } from '../../src/shared/types.ts'

const require = createRequire(import.meta.url)
const { Terminal: HeadlessTerminal } =
  require('@xterm/headless') as typeof import('@xterm/headless')

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for condition')
}

const hexOf = (text: string): string => Buffer.from(text, 'utf8').toString('hex')

const extractHexChunks = (screen: string): string[] =>
  [...screen.matchAll(/HEX\[([0-9a-f]*)\]\s+LEN\[\d+\]/g)].map((m) => m[1] ?? '')

const firstCsiNumber = (param: number | number[] | undefined, fallback: number): number => {
  if (Array.isArray(param)) return param[0] ?? fallback
  return param ?? fallback
}

// Mirrors TerminalView's Kitty observers + snapshot finishHydration so integration tests exercise
// the exact PtyManager <-> renderer hydration contract over real serialized terminal state.
const hydrateSnapshot = (snapshot: TerminalSnapshot) => {
  const term = new HeadlessTerminal({
    cols: snapshot.cols ?? 80,
    rows: snapshot.rows ?? 24,
    allowProposedApi: true,
    vtExtensions: { kittyKeyboard: true },
  })
  const kitty: KittyKeyboardState = createKittyKeyboardState()
  term.parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
    applyKittyKeyboardPush(
      kitty,
      firstCsiNumber(params[0], 0),
      term.buffer.active.type === 'alternate'
    )
    return false
  })
  term.parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
    applyKittyKeyboardPop(
      kitty,
      firstCsiNumber(params[0], 1),
      term.buffer.active.type === 'alternate'
    )
    return false
  })
  term.parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
    applyKittyKeyboardSet(kitty, firstCsiNumber(params[0], 0), firstCsiNumber(params[1], 1))
    return false
  })
  const onAltSwitch = (toAlt: boolean) => (params: (number | number[])[]) => {
    const isAlt = term.buffer.active.type === 'alternate'
    for (const param of params) {
      const mode = firstCsiNumber(param, 0)
      if (mode === 47 || mode === 1047 || mode === 1049) {
        swapKittyKeyboardBuffer(kitty, toAlt, isAlt)
        break
      }
    }
    return false
  }
  term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, onAltSwitch(true))
  term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, onAltSwitch(false))

  const write = (data: string) => new Promise<void>((r) => term.write(data, r))
  return {
    term,
    kitty,
    write,
    async hydrate() {
      const kittyState = snapshot.kitty_state
      const mainSeed = kittyState
        ? buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
        : ''
      if (snapshot.data || mainSeed) {
        await write(`${mainSeed}${snapshot.data}`)
      }
      if (kittyState) {
        const isAlt = term.buffer.active.type === 'alternate'
        let seq = ''
        if (kittyState.alt_active && !isAlt) seq += '\u001b[?1049h'
        else if (!kittyState.alt_active && isAlt) seq += '\u001b[?1049l'
        seq += kittyState.alt_active
          ? buildKittyBufferRestoreSeq(kittyState.alt_flags, kittyState.alt_stack)
          : buildKittyBufferRestoreSeq(kittyState.main_flags, kittyState.main_stack)
        await write(seq)
        restoreKittyKeyboardState(kitty, kittyState)
      } else if (typeof snapshot.kitty_flags === 'number' && kitty.flags !== snapshot.kitty_flags) {
        await write(`\u001b[=${snapshot.kitty_flags};1u`)
      }
    },
    dispose() {
      term.dispose()
    },
  }
}

describe('Shortcuts + QA-1 + Kitty snapshot real PTY integration', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-kb-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-kb-root-'))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
    kernel.service.upsertPreset({
      id: 'probe-legacy',
      display_name: 'Keyprobe Legacy',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_MODE: 'keyprobe' },
    })
    kernel.service.upsertPreset({
      id: 'probe-kitty5',
      display_name: 'Keyprobe Kitty 5',
      command: process.execPath,
      args: [fixturePath],
      env: { FAKE_CLI_MODE: 'keyprobe', FAKE_CLI_KITTY_FLAGS: '5' },
    })
  })

  afterEach(async () => {
    await kernel.shutdown()
    delete process.env.AGENT_STUDIO_HOME
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const startProbe = async (presetId: string, name: string): Promise<AgentNode> => {
    const project = kernel.service.createProject({ name: `p-${name}`, root_dir: rootDir })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: `t-${name}`,
      preset_id: presetId,
      root_name: name,
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes(`KEYPROBE READY ${name}`))
    const node = kernel.db.getNode(root.id)
    if (!node) throw new Error(`Missing root node ${root.id}`)
    return node
  }

  const runProbeCommand = async (node: AgentNode, command: string) => {
    const marker = `PROBE_OK ${command}`
    const before = kernel.pty.getHistory(node).split(marker).length
    kernel.pty.writeInput(node.id, `PROBE:${command}\r`)
    // fake-cli emits the escape sequence before PROBE_OK; peek/getSnapshotAsync flush headless writes.
    await waitFor(() => kernel.pty.getHistory(node).split(marker).length > before)
  }

  it('QA-1: concurrent human keystrokes during paste→Enter never splice into the pasted payload', async () => {
    const node = await startProbe('probe-legacy', 'qa1-worker')
    const prompt = 'alpha-beta-gamma-delta'

    const submitting = kernel.pty.submitPrompt(node.id, prompt, { verifySubmit: true })
    await waitFor(
      () =>
        extractHexChunks(kernel.pty.peek(node, 40))
          .join('')
          .includes(hexOf(`\u001b[200~${prompt}\u001b[201~`)),
      4000
    )
    kernel.pty.writeInput(node.id, 'X')
    kernel.pty.writeInput(node.id, 'Y')
    await submitting

    await waitFor(() => {
      const all = extractHexChunks(kernel.pty.peek(node, 40)).join('')
      return all.includes(hexOf(prompt)) && all.endsWith(hexOf('XY'))
    }, 4000)

    const stream = Buffer.from(
      extractHexChunks(kernel.pty.peek(node, 40)).join(''),
      'hex'
    ).toString('utf8')
    expect(stream).toContain(`\u001b[200~${prompt}\u001b[201~`)
    expect(stream).not.toContain('alpha-X')
    expect(stream).not.toContain('Xbeta')
    // Human bytes must land strictly AFTER the submit CR, never inside the bracketed paste.
    const pasteEnd = stream.indexOf('\u001b[201~')
    const crIdx = stream.indexOf('\r', pasteEnd)
    const xyIdx = stream.indexOf('XY')
    expect(pasteEnd).toBeGreaterThanOrEqual(0)
    expect(crIdx).toBeGreaterThan(pasteEnd)
    expect(xyIdx).toBeGreaterThan(crIdx)
  })

  it('preserves Kitty flags=5 across getSnapshotAsync node-switch hydration and sendKeys', async () => {
    const nodeA = await startProbe('probe-kitty5', 'kitty-a')
    const nodeB = await startProbe('probe-legacy', 'legacy-b')

    const snapA = await kernel.pty.getSnapshotAsync(nodeA)
    expect(snapA.serialized).toBe(true)
    expect(snapA.kitty_flags).toBe(5)
    expect(snapA.data).toContain('\u001b[=5;1u')

    const hydratedA = hydrateSnapshot(snapA)
    await hydratedA.hydrate()
    expect(hydratedA.term.buffer.active.type).toBe('normal')
    expect(hydratedA.kitty.flags).toBe(5)
    hydratedA.dispose()

    const snapB = await kernel.pty.getSnapshotAsync(nodeB)
    expect(snapB.kitty_flags).toBe(0)

    const snapAAgain = await kernel.pty.getSnapshotAsync(nodeA)
    expect(snapAAgain.kitty_flags).toBe(5)
    const hydratedAgain = hydrateSnapshot(snapAAgain)
    await hydratedAgain.hydrate()
    expect(hydratedAgain.kitty.flags).toBe(5)
    hydratedAgain.dispose()

    await kernel.pty.sendKeys(nodeA.id, { keys: ['shift+enter', 'ctrl+enter', 'ctrl+s'] })
    const hexes = extractHexChunks(kernel.pty.peek(nodeA, 40))
    expect(hexes).toEqual(
      expect.arrayContaining([hexOf('\u001b[13;2u'), hexOf('\u001b[13;5u'), hexOf('\u001b[115;5u')])
    )
  })

  it('tracks Kitty flag push/pop stack and independent main vs alt-screen stacks', async () => {
    const node = await startProbe('probe-legacy', 'stack-worker')
    const peekHexes = () => extractHexChunks(kernel.pty.peek(node, 100))

    await runProbeCommand(node, 'kitty=7')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(7)
    await runProbeCommand(node, 'kittypop=2')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(0)

    await runProbeCommand(node, 'kittyset=5;1')
    await runProbeCommand(node, 'kittyset=8;2')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(13)
    await runProbeCommand(node, 'kittyset=8;3')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(5)
    await runProbeCommand(node, 'kittyset=0;1')

    await runProbeCommand(node, 'kitty=5')
    await kernel.pty.sendKeys(node.id, { keys: ['ctrl+s'] })
    expect(peekHexes()).toContain(hexOf('\u001b[115;5u'))
    await runProbeCommand(node, 'kitty=7')
    await runProbeCommand(node, 'alt=on')
    // Entering alt screen restores alt flags (0), so Ctrl+S falls back to legacy XOFF byte 0x13.
    await kernel.pty.sendKeys(node.id, { keys: ['ctrl+s'] })
    expect(peekHexes()).toContain('13')

    await runProbeCommand(node, 'kitty=9')
    // flags=9 includes reportAll (bit 8): plain Enter becomes CSI 13 u.
    await kernel.pty.sendKeys(node.id, { keys: ['enter'] })
    expect(peekHexes()).toContain(hexOf('\u001b[13u'))

    await runProbeCommand(node, 'alt=off')
    // Back on main screen: flags=7 restored from kittyMainFlags.
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(7)
    await kernel.pty.sendKeys(node.id, { keys: ['shift+enter'] })
    expect(peekHexes()).toContain(hexOf('\u001b[13;2u'))

    await runProbeCommand(node, 'kitty=pop')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(5)
    await runProbeCommand(node, 'kitty=pop')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(0)

    // Alt screen still retains its own stack + flags=9 independently.
    await runProbeCommand(node, 'alt=on')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(9)
    await runProbeCommand(node, 'kitty=pop')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(0)
  })

  it('alt-screen snapshot hydration preserves both main and alt Kitty flags and stacks', async () => {
    const node = await startProbe('probe-kitty5', 'alt-hydrate')
    await runProbeCommand(node, 'kitty=7')
    await runProbeCommand(node, 'alt=on')
    await runProbeCommand(node, 'kitty=9')
    await runProbeCommand(node, 'kitty=13')

    const snap = await kernel.pty.getSnapshotAsync(node)
    expect(snap.kitty_flags).toBe(13)
    expect(snap.kitty_state).toEqual({
      main_flags: 7,
      main_stack: [0, 5],
      alt_flags: 13,
      alt_stack: [0, 9],
      alt_active: true,
    })

    const hydrated = hydrateSnapshot(snap)
    await hydrated.hydrate()
    expect(hydrated.term.buffer.active.type).toBe('alternate')
    expect(hydrated.kitty).toEqual({
      flags: 13,
      mainFlags: 7,
      altFlags: 13,
      mainStack: [0, 5],
      altStack: [0, 9],
    })

    await runProbeCommand(node, 'alt=off')
    await hydrated.write('\u001b[?1049l')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(7)
    expect(hydrated.term.buffer.active.type).toBe('normal')
    expect(hydrated.kitty.flags).toBe(7)
    expect(hydrated.kitty.mainStack).toEqual([0, 5])

    await runProbeCommand(node, 'kitty=pop')
    await hydrated.write('\u001b[<u')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(5)
    expect(hydrated.kitty.flags).toBe(5)
    expect(hydrated.kitty.mainStack).toEqual([0])

    await runProbeCommand(node, 'alt=on')
    await hydrated.write('\u001b[?1049h')
    expect((await kernel.pty.getSnapshotAsync(node)).kitty_flags).toBe(13)
    expect(hydrated.kitty.flags).toBe(13)
    expect(hydrated.kitty.altStack).toEqual([0, 9])
    hydrated.dispose()
  })
})
