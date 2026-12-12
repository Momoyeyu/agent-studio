import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode } from '../../src/shared/types.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FIXTURE_CLI = join(REPO_ROOT, 'tests', 'fixtures', 'bench-cli.mjs')
const NODE_COUNT = 20

const waitFor = async <T>(
  fn: () => T | null | false | undefined,
  timeoutMs = 10000
): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value) return value
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('Timed out waiting for concurrency contract condition')
}

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

interface TerminalChunk {
  nodeId: string
  data: string
  offset: number
}

const createRealHarness = () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'studio-concurrency-'))
  tempDirs.push(rootDir)
  const homeDir = join(rootDir, 'home')
  mkdirSync(homeDir, { recursive: true })
  const dbPath = join(rootDir, 'studio.db')
  const db = new StudioDb(dbPath)
  const chunks = new Map<string, TerminalChunk[]>()
  const recordChunk = (nodeId: string, data: string, offset: number) => {
    const list = chunks.get(nodeId) ?? []
    list.push({ nodeId, data, offset })
    chunks.set(nodeId, list)
  }
  const pty = new PtyManager(db, { onTerminal: recordChunk, onNodesChanged: () => {} }, (node) => ({
    HOME: homeDir,
    USERPROFILE: homeDir,
    AGENT_STUDIO_HOME: join(homeDir, '.agent-studio'),
    AGENT_STUDIO_NODE_ID: node.id,
    AGENT_STUDIO_NAME: node.name,
  }))
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  service.upsertPreset({
    id: 'concurrency-fixture',
    display_name: 'Concurrency Fixture',
    command: process.execPath,
    args: [FIXTURE_CLI],
  })
  return { rootDir, dbPath, db, pty, service, chunks }
}

const spawnTeam = async (harness: ReturnType<typeof createRealHarness>, count: number) => {
  const { service, rootDir, pty } = harness
  const project = service.createProject({ name: 'concurrency', root_dir: rootDir })
  const { task, root } = await service.createTask({
    project_id: project.id,
    name: 'twenty-nodes',
    preset_id: 'concurrency-fixture',
  })
  const workers = await Promise.all(
    Array.from({ length: count - 1 }, (_, i) =>
      service.recruit(
        {
          task_id: task.id,
          parent_id: root.id,
          name: `w${i + 1}`,
          preset_id: 'concurrency-fixture',
        },
        root.id
      )
    )
  )
  const nodes = [root, ...workers]
  await waitFor(() => nodes.every((n) => pty.peek(n, 10).includes(`BENCH_CLI_READY ${n.name}`)))
  return { task, root, nodes }
}

const textFor = (chunks: Map<string, TerminalChunk[]>, nodeId: string): string =>
  (chunks.get(nodeId) ?? []).map((c) => c.data).join('')

const replyHexFor = (chunks: Map<string, TerminalChunk[]>, nodeId: string): string =>
  [...textFor(chunks, nodeId).matchAll(/REPLY_HEX\[[^\]]+\]\[([0-9a-f]+)\]/g)]
    .map((m) => m[1] ?? '')
    .join('')

// ESC [ ? <digits> u (Kitty keyboard flags) and ESC [ ? <params> c (DA1), hex-encoded.
const KITTY_REPLY_HEX = /1b5b3f(?:3[0-9])+75/
const DA1_REPLY_HEX = /1b5b3f(?:3[0-9]|3b)+63/

describe('20-node concurrent PTY contracts (real SQLite + real PTYs)', () => {
  it('answers background Kitty/DA queries, keeps offsets monotonic across restarts, detects busy/idle, and preserves recovery state', async () => {
    const harness = createRealHarness()
    const { db, dbPath, pty, chunks } = harness
    try {
      const { task, root, nodes } = await spawnTeam(harness, NODE_COUNT)
      expect(nodes).toHaveLength(NODE_COUNT)
      // Only root is focused; all 19 workers stay background (never hydrated by a renderer).
      pty.setFocusedNodes(new Set([root.id]))

      for (const node of nodes) pty.writeInput(node.id, 'PROBE\r')
      await waitFor(() =>
        nodes.every((n) => {
          const hex = replyHexFor(chunks, n.id)
          return KITTY_REPLY_HEX.test(hex) && DA1_REPLY_HEX.test(hex)
        })
      )
      for (const node of nodes.slice(1)) {
        const hex = replyHexFor(chunks, node.id)
        expect(hex).toMatch(KITTY_REPLY_HEX)
        expect(hex).toMatch(DA1_REPLY_HEX)
      }

      // All 20 nodes stream concurrently and interleave unique per-node markers.
      for (const node of nodes) pty.writeInput(node.id, 'RATE 20000\r')
      for (let round = 0; round < 4; round += 1) {
        for (const node of nodes) pty.writeInput(node.id, `MARK r${round}\r`)
      }
      await waitFor(() =>
        nodes.every((n) => {
          const text = textFor(chunks, n.id)
          return [0, 1, 2, 3].every((r) => text.includes(`MARK[${n.name}][r${r}]`))
        })
      )
      await waitFor(() => nodes.every((n) => db.getNode(n.id)?.status === 'running'))

      for (const node of nodes) {
        const list = chunks.get(node.id) ?? []
        expect(list.length).toBeGreaterThan(2)
        for (let i = 1; i < list.length; i += 1) {
          expect(list[i]?.offset).toBeGreaterThan(list[i - 1]?.offset ?? 0)
        }
        const own = textFor(chunks, node.id)
        for (const other of nodes) {
          if (other.id !== node.id) expect(own).not.toContain(`BENCH_CLI_READY ${other.name}\r`)
        }
      }

      for (const node of nodes) pty.writeInput(node.id, 'STOP\r')
      await waitFor(() => nodes.every((n) => db.getNode(n.id)?.status === 'idle'))

      // Focused and background snapshots both serialize headless state at monotonic offsets.
      const focusedSnap = await pty.getSnapshotAsync(root)
      const bgSnap = await pty.getSnapshotAsync(nodes[NODE_COUNT - 1] as AgentNode)
      expect(focusedSnap.serialized).toBe(true)
      expect(bgSnap.serialized).toBe(true)
      expect(bgSnap.total_chars).toBe(
        chunks.get(nodes[NODE_COUNT - 1]?.id ?? '')?.at(-1)?.offset ?? 0
      )
      expect(bgSnap.data).toContain('Ready for input')

      // Restarting a background node must continue its offset monotonically, never reset to 0.
      const restarted = nodes[1] as AgentNode
      const offsetBeforeStop = chunks.get(restarted.id)?.at(-1)?.offset ?? 0
      await pty.stop(restarted.id)
      const offsetAfterStop = chunks.get(restarted.id)?.at(-1)?.offset ?? 0
      expect(offsetAfterStop).toBeGreaterThan(offsetBeforeStop)
      await pty.start(restarted.id)
      const freshNode = db.getNode(restarted.id) as AgentNode
      await waitFor(() => pty.peek(freshNode, 10).includes('BENCH_CLI_READY'))
      pty.writeInput(restarted.id, 'MARK after-restart\r')
      await waitFor(() =>
        textFor(chunks, restarted.id).includes(`MARK[${restarted.name}][after-restart]`)
      )
      const restartChunks = (chunks.get(restarted.id) ?? []).slice(
        chunks.get(restarted.id)?.findIndex((c) => c.offset === offsetAfterStop)
      )
      for (const c of restartChunks) expect(c.offset).toBeGreaterThanOrEqual(offsetAfterStop)
      expect(chunks.get(restarted.id)?.at(-1)?.offset).toBeGreaterThan(offsetAfterStop)

      await pty.flushPendingLogs()
      for (const node of nodes.slice(2, 6)) {
        const history = pty.getHistory(node)
        expect(history).toContain(`BENCH_CLI_READY ${node.name}`)
        expect(history).toContain(`MARK[${node.name}][r3]`)
      }

      // Shutdown recovery snapshot + SQLite reopen must keep all 20 nodes & recovery entries intact.
      const entries = pty.captureShutdownRecoverySnapshot()
      expect(entries.length).toBe(NODE_COUNT)
      db.replaceRecoveryEntries(entries)
      await pty.stopAll({ waitMs: 1000 })
      db.close()

      const reopened = new StudioDb(dbPath)
      try {
        expect(reopened.listNodes(task.id)).toHaveLength(NODE_COUNT)
        const listed = reopened.listRecoveryEntries()
        expect(listed).toHaveLength(NODE_COUNT)
        expect(new Set(listed.map((e) => e.node_id))).toEqual(new Set(nodes.map((n) => n.id)))
        expect(listed.every((e) => ['idle', 'starting', 'running'].includes(e.was_status))).toBe(
          true
        )
      } finally {
        reopened.close()
      }
    } finally {
      await pty.stopAll({ waitMs: 1000 })
      try {
        db.close()
      } catch {
        // already closed for reopen assertion
      }
    }
  }, 30000)
})

describe('kernel module coupling contracts', () => {
  const kernelDir = join(REPO_ROOT, 'src', 'kernel')

  const readImports = (file: string): string[] => {
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    const specs: string[] = []
    for (const m of code.matchAll(
      /(?:import|export)\s+(?:[^"'`;\n]*?\s+from\s+)?['"](\.[^'"]+)['"]/g
    )) {
      if (!m[1]) continue
      const target = resolve(dirname(file), m[1])
      if (dirname(target) !== kernelDir) continue
      specs.push(`${basename(target).replace(/\.(?:ts|js)$/, '')}.ts`)
    }
    return specs
  }

  it('keeps src/kernel internal module imports acyclic', () => {
    const files = readdirSync(kernelDir).filter((f) => f.endsWith('.ts'))
    const graph = new Map(files.map((f) => [f, readImports(join(kernelDir, f))]))
    const state = new Map<string, number>()
    const stack: string[] = []
    const cycles: string[] = []
    const visit = (node: string) => {
      state.set(node, 1)
      stack.push(node)
      for (const dep of graph.get(node) ?? []) {
        if (!graph.has(dep)) continue
        if (state.get(dep) === 1) {
          cycles.push([...stack.slice(stack.indexOf(dep)), dep].join(' -> '))
        } else if (!state.has(dep)) visit(dep)
      }
      stack.pop()
      state.set(node, 2)
    }
    for (const f of files) if (!state.has(f)) visit(f)
    expect(cycles).toEqual([])
  })

  it('keeps pty-manager.ts a composition facade with leaf collaborators independent of it', () => {
    const facadeLines = readFileSync(join(kernelDir, 'pty-manager.ts'), 'utf8').split('\n').length
    expect(facadeLines).toBeLessThanOrEqual(800)
    for (const leaf of [
      'pty-output.ts',
      'pty-input.ts',
      'pty-process.ts',
      'pty-readiness.ts',
      'headless-screen.ts',
    ]) {
      const imports = readImports(join(kernelDir, leaf))
      expect(imports).not.toContain('pty-manager.ts')
      expect(imports).not.toContain('service.ts')
      expect(imports).not.toContain('server.ts')
    }
  })
})
