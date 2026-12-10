import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode } from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')

const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 50,
  describeState?: () => string
) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for condition${describeState ? `: ${describeState()}` : ''}`)
}

const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const bootKernel = async (
  dbPath: string,
  configDir: string,
  options: { autoRestore?: boolean } = {}
): Promise<Kernel> => {
  const kernel = await bootstrapKernel({
    dbPath,
    masterToken: 'session-tracking-token',
    autoRestore: options.autoRestore ?? false,
    recoveryOptions: { concurrency: 3, staggerMs: 100, readyTimeoutMs: 8000 },
  })
  kernels.push(kernel)
  kernel.service.upsertPreset({
    id: 'fake-claude',
    base_preset_id: 'claude',
    display_name: 'Fake Claude',
    command: process.execPath,
    args: [fixturePath],
    env: { CLAUDE_CONFIG_DIR: configDir },
  })
  return kernel
}

const shutdownKernel = async (kernel: Kernel) => {
  await kernel.shutdown()
  const idx = kernels.indexOf(kernel)
  if (idx >= 0) kernels.splice(idx, 1)
}

const extractSessionId = (kernel: Kernel, node: AgentNode, marker: string): string => {
  const history = kernel.pty.getHistory(node)
  const matches = [
    ...history.matchAll(new RegExp(`${marker}\\[${node.name}\\]\\s+([0-9a-f-]{36})`, 'g')),
  ]
  const last = matches.at(-1)
  if (!last?.[1]) throw new Error(`Missing ${marker} for ${node.name} in output:\n${history}`)
  return last[1]
}

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('Session lifecycle tracking + inherited env sanitization (real PTY)', () => {
  it('strips inherited CLAUDE_CODE_CHILD_SESSION / AGENT_STUDIO_* markers, follows forks + /clear in DB, and resumes the latest session after reboot', async () => {
    const home = makeDir('studio-sess-home-')
    const rootDir = makeDir('studio-sess-root-')
    const configDir = makeDir('studio-sess-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    setEnv('CLAUDE_CODE_CHILD_SESSION', '1')
    setEnv('CLAUDECODE', '1')
    setEnv('CLAUDE_CODE_ENTRYPOINT', 'cli')
    setEnv('CLAUDE_CODE_SSE_PORT', '41234')
    setEnv('NO_COLOR', '1')
    setEnv('AGENT_STUDIO_NODE_ID', 'n-boss-host')
    setEnv('AGENT_STUDIO_TASK_ID', 't-boss-host')
    setEnv('AGENT_STUDIO_MASTER_TOKEN', 'inherited-master-token')
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'sess-p', root_dir: rootDir })
    const { root } = await k1.service.createTask({
      project_id: project.id,
      name: 'sess-t',
      preset_id: 'fake-claude',
      root_name: 'worker-main',
    })

    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[worker-main]'))
    const output = k1.pty.getHistory(root)
    expect(output).not.toContain('Transcript saving is off')
    expect(output).toContain(`ENV_CHECK[worker-main]`)
    expect(output).toMatch(/CLAUDE_CODE_CHILD_SESSION=<unset>/)
    expect(output).toMatch(/CLAUDECODE=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_ENTRYPOINT=<unset>/)
    expect(output).toMatch(/CLAUDE_CODE_SSE_PORT=<unset>/)
    expect(output).toMatch(/NO_COLOR=<unset>/)
    expect(output).toMatch(/AGENT_STUDIO_MASTER_TOKEN=<unset>/)
    expect(output).toContain(`AGENT_STUDIO_NODE_ID=${root.id}`)
    expect(output).not.toContain('n-boss-host')
    expect(output).toContain('RESUME_ARG[worker-main]=<none>')

    const initialId = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === initialId)

    k1.pty.writeInput(root.id, 'FORK\r')
    await waitFor(() => k1.pty.getHistory(root).includes('FORKED[worker-main]'))
    const forkedId = extractSessionId(k1, root, 'FORKED')
    expect(forkedId).not.toBe(initialId)
    await waitFor(() => k1.db.getNode(root.id)?.session_id === forkedId)

    k1.pty.writeInput(root.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(root).includes('CLEARED[worker-main]'))
    const clearedId = extractSessionId(k1, root, 'CLEARED')
    expect(clearedId).not.toBe(forkedId)
    await waitFor(() => k1.db.getNode(root.id)?.session_id === clearedId)

    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, configDir, { autoRestore: true })
    await waitFor(() => {
      const phase = k2.recovery.getStatus().phase
      return phase === 'completed' || phase === 'cancelled'
    })
    await waitFor(() => k2.pty.getHistory(root).includes('SESSION_READY[worker-main]'))

    const restoredOutput = k2.pty.getHistory(root)
    expect(restoredOutput).toContain(`RESUME_ARG[worker-main]=${clearedId}`)
    expect(restoredOutput).not.toContain(`RESUME_ARG[worker-main]=${initialId}`)

    const postResumeForkId = extractSessionId(k2, root, 'SESSION_READY')
    expect(postResumeForkId).not.toBe(clearedId)
    await waitFor(() => k2.db.getNode(root.id)?.session_id === postResumeForkId)
  }, 25000)

  it('keeps same-cwd sibling nodes bound to their own transcripts across startup and /clear', async () => {
    const home = makeDir('studio-sib-home-')
    const rootDir = makeDir('studio-sib-root-')
    const configDir = makeDir('studio-sib-claude-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, configDir)
    const project = k1.service.createProject({ name: 'sib-p', root_dir: rootDir })
    const { task, root } = await k1.service.createTask({
      project_id: project.id,
      name: 'sib-t',
      preset_id: 'fake-claude',
      root_name: 'sib-root',
    })
    await waitFor(() => k1.pty.getHistory(root).includes('SESSION_READY[sib-root]'))
    const rootSession = extractSessionId(k1, root, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(root.id)?.session_id === rootSession)

    await sleep(300)
    const worker1 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'sib-w1',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker1).includes('SESSION_READY[sib-w1]'))
    const w1Session = extractSessionId(k1, worker1, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker1.id)?.session_id === w1Session)

    await sleep(300)
    const worker2 = await k1.service.recruit({
      task_id: task.id,
      parent_id: root.id,
      name: 'sib-w2',
      preset_id: 'fake-claude',
    })
    await waitFor(() => k1.pty.getHistory(worker2).includes('SESSION_READY[sib-w2]'))
    const w2Session = extractSessionId(k1, worker2, 'SESSION_READY')
    await waitFor(() => k1.db.getNode(worker2.id)?.session_id === w2Session)

    await sleep(800)
    expect(new Set([rootSession, w1Session, w2Session]).size).toBe(3)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootSession)
    expect(k1.db.getNode(worker1.id)?.session_id).toBe(w1Session)
    expect(k1.db.getNode(worker2.id)?.session_id).toBe(w2Session)

    // Keep a sibling actively chatting right before worker1 forks via /clear; it must not steal it.
    k1.pty.writeInput(worker2.id, 'hello\r')
    await waitFor(() => k1.pty.getHistory(worker2).includes('ACK[sib-w2] hello'))
    k1.pty.writeInput(worker1.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(worker1).includes('CLEARED[sib-w1]'))
    const w1Cleared = extractSessionId(k1, worker1, 'CLEARED')
    await waitFor(
      () => k1.db.getNode(worker1.id)?.session_id === w1Cleared,
      10000,
      50,
      () => {
        const slug = (k1.db.getNode(worker1.id)?.cwd ?? '').replace(/[^a-zA-Z0-9]/g, '-')
        const dir = join(configDir, 'projects', slug)
        const files = readdirSync(dir).map(
          (f) => `${f}@${Math.round(statSync(join(dir, f)).mtimeMs)}`
        )
        const nodes = k1.db.listNodes(task.id).map((n) => `${n.name}=${n.session_id}`)
        return `want=${w1Cleared} nodes=${nodes.join(', ')} files=${files.join(', ')}`
      }
    )

    await sleep(600)
    expect(k1.db.getNode(root.id)?.session_id).toBe(rootSession)
    expect(k1.db.getNode(worker2.id)?.session_id).toBe(w2Session)
  }, 25000)

  it.skipIf(process.platform === 'win32')(
    'discovers wrapper-isolated Claude homes when launching via a custom wrapper startup_command',
    async () => {
      const home = makeDir('studio-wrap-home-')
      const rootDir = makeDir('studio-wrap-root-')
      const binDir = makeDir('studio-wrap-bin-')
      setEnv('AGENT_STUDIO_HOME', home)
      setEnv('HOME', home)
      const dbPath = join(home, 'studio.db')

      const wrapperHome = join(home, '.recode', 'harnesses', 'claude', 'home', '.claude')
      mkdirSync(wrapperHome, { recursive: true })
      const wrapperPath = join(binDir, 'recode')
      writeFileSync(
        wrapperPath,
        `#!/bin/sh\nexport CLAUDE_CONFIG_DIR="${wrapperHome}"\nexec "${process.execPath}" "${fixturePath}" "$@"\n`
      )
      chmodSync(wrapperPath, 0o755)

      const kernel = await bootKernel(dbPath, join(home, 'unused-claude'))
      const project = kernel.service.createProject({ name: 'wrap-p', root_dir: rootDir })
      const { root } = await kernel.service.createTask({
        project_id: project.id,
        name: 'wrap-t',
        preset_id: 'claude',
        startup_command: `"${wrapperPath}" -- claude`,
        root_name: 'wrapped-claude',
      })

      await waitFor(() => kernel.pty.getHistory(root).includes('SESSION_READY[wrapped-claude]'))
      const sessionId = extractSessionId(kernel, root, 'SESSION_READY')
      await waitFor(() => kernel.db.getNode(root.id)?.session_id === sessionId)
      expect(kernel.db.getNode(root.id)?.session_id).toBe(sessionId)
    },
    20000
  )
})
