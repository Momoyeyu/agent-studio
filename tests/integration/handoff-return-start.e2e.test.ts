import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type CallerContext, dispatchRpc } from '../../src/kernel/control-rpc.ts'
import { getHandoffLink } from '../../src/kernel/db-handoff-links.ts'
import { listSessionSegments } from '../../src/kernel/db-session-segments.ts'
import { RETURN_SURVIVAL_GRACE_MS } from '../../src/kernel/handoff-return.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { parseHandoffReturnError } from '../../src/shared/session-history.ts'
import type {
  ChatHistoryPage,
  HandoffReturnResult,
  SessionHistoryPage,
} from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')
const DESKTOP: CallerContext = { isMaster: true, node: null }
const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

const waitFor = async (predicate: () => boolean, timeoutMs = 15_000, what = 'condition') => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const setEnv = (key: string, value: string) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  process.env[key] = value
}

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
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

/** Non-interpreter executables, so the launch pins the resumed session id like a real CLI. */
const writeWrapper = (path: string, body = `exec '${process.execPath}' '${fixturePath}' "$@"`) => {
  writeFileSync(path, body.startsWith('#!') ? `${body}\n` : `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

const bootWithChain = async () => {
  const home = makeDir('studio-return-e2e-home-')
  const configDir = makeDir('studio-return-e2e-claude-')
  const work = makeDir('studio-return-e2e-work-')
  for (const key of ['AGENT_STUDIO_HOME', 'HOME', 'USERPROFILE']) setEnv(key, home)
  setEnv('CLAUDE_CONFIG_DIR', configDir)
  const kernel = await bootstrapKernel({
    dbPath: join(home, 'studio.db'),
    masterToken: 'return-e2e-token',
    autoRestore: false,
  })
  kernels.push(kernel)
  const wrappers = { a: join(home, 'cli-a'), b: join(home, 'cli-b') }
  for (const [id, wrapper] of Object.entries(wrappers)) {
    writeWrapper(wrapper)
    kernel.service.upsertPreset({
      id: `fake-claude-${id}`,
      base_preset_id: 'claude',
      display_name: `Fake Claude ${id.toUpperCase()}`,
      command: wrapper,
      args: [],
      env: { CLAUDE_CONFIG_DIR: configDir, FAKE_RESUME_INPLACE: '1' },
    })
  }
  const project = kernel.service.createProject({ name: 'return', directories: [work] })
  const { task, root } = await kernel.service.createTask({
    project_id: project.id,
    name: 'return',
    preset_id: 'fake-claude-a',
    root_name: 'root',
  })
  const settledOn = (predicate: (sessionId: string) => boolean) => () => {
    const node = kernel.db.getNode(root.id)
    return node?.status === 'idle' && Boolean(node.session_id && predicate(node.session_id))
  }
  await waitFor(
    settledOn(() => true),
    15_000,
    'session A'
  )
  const sessionA = kernel.db.getNode(root.id)?.session_id ?? ''
  const handoff = await kernel.service.handoffNode({
    task_id: task.id,
    target: root.id,
    preset_id: 'fake-claude-b',
    handoff: true,
  })
  await waitFor(
    settledOn((id) => id !== sessionA),
    15_000,
    'session B'
  )
  const sessionB = kernel.db.getNode(root.id)?.session_id ?? ''
  const rpc = <T>(method: string, body: Record<string, unknown>) =>
    dispatchRpc(method, { task_id: task.id, target: root.id, ...body }, DESKTOP, {
      service: kernel.service,
      broadcast: () => {},
    }) as Promise<T>
  const destinationId = handoff.handoff_state?.segment_id ?? ''
  return { kernel, root, rpc, wrappers, sessionA, sessionB, destinationId }
}

// The wrappers are POSIX shell scripts; Windows exercises the same path through tests/unit.
describe.skipIf(process.platform === 'win32')('one-step handoff return on real PTYs', () => {
  it.each([
    ['an exec failure after spawn', '#!/nonexistent/studio-missing-interpreter'],
    ['an immediate exit', 'exit 1'],
  ])(
    'reverts %s, keeps the later session live and allows a retry',
    async (_label, broken) => {
      const { kernel, root, rpc, wrappers, sessionA, sessionB, destinationId } =
        await bootWithChain()
      const history = await rpc<SessionHistoryPage>('node.sessionHistory', {})
      expect(history.return_eligibility).toMatchObject({
        segment_id: destinationId,
        available: true,
      })

      const good = readFileSync(wrappers.a, 'utf8')
      writeWrapper(wrappers.a, broken)
      const failure = await rpc('node.returnHandoff', { segment_id: destinationId }).then(
        () => 'resolved',
        (error: { code?: string }) => parseHandoffReturnError(error.code)
      )
      expect(failure).toBe('start_failed')
      expect(getHandoffLink(kernel.db.db, destinationId)).toMatchObject({
        return_status: 'failed',
        returned_segment_id: null,
      })
      const segments = listSessionSegments(kernel.db.db, root.id)
      expect(segments.map((segment) => segment.kind)).toEqual(['launch', 'handoff'])
      expect(segments.at(-1)).toMatchObject({ id: destinationId, ended_at: null })
      await waitFor(() => kernel.pty.isLive(root.id), 15_000, 'later session restarted')
      expect(kernel.db.getNode(root.id)).toMatchObject({
        preset_id: 'fake-claude-b',
        session_id: sessionB,
        session_issue: null,
      })

      writeWrapper(wrappers.a, good.replace(/^#!\/bin\/sh\n/, '').trim())
      const retried = await rpc<HandoffReturnResult>('node.returnHandoff', {
        segment_id: destinationId,
      })
      expect(retried.segment).toMatchObject({ kind: 'return', session_id: sessionA })
      expect(kernel.pty.isLive(root.id)).toBe(true)
      expect(kernel.db.getNode(root.id)).toMatchObject({
        preset_id: 'fake-claude-a',
        session_id: sessionA,
        session_issue: null,
      })
      expect(kernel.pty.getHistory(kernel.db.getNode(root.id) ?? root)).toContain(
        `RESUME_ARG[root]=${sessionA}`
      )
      expect(getHandoffLink(kernel.db.db, destinationId)?.return_status).toBe('returned')
    },
    60_000
  )

  it('drops a reverted return segment from a subscribed chat timeline', async () => {
    const { kernel, root, rpc, wrappers, destinationId } = await bootWithChain()
    await rpc('chat.subscribe', { node_id: root.id })
    // Exits inside the survival window but outlives a timeline poll, so the return shows first.
    writeWrapper(wrappers.a, `sleep ${(RETURN_SURVIVAL_GRACE_MS * 0.8) / 1000}; exit 1`)
    const timelineSegmentIds = async () =>
      new Set(
        (await rpc<ChatHistoryPage>('chat.history', { node_id: root.id, limit: 200 })).items.map(
          (item) => item.segment_id
        )
      )
    let settled = false
    const failure = rpc('node.returnHandoff', { segment_id: destinationId })
      .then(
        () => 'resolved',
        (error: { code?: string }) => parseHandoffReturnError(error.code)
      )
      .finally(() => {
        settled = true
      })
    // While the predecessor is being confirmed, the polled timeline shows the return segment.
    let shown: string | null = null
    while (!settled && !shown) {
      const latest = listSessionSegments(kernel.db.db, root.id).at(-1)?.id
      if (latest && latest !== destinationId && (await timelineSegmentIds()).has(latest)) {
        shown = latest
      }
      await sleep(50)
    }
    expect(await failure).toBe('start_failed')
    expect(shown).not.toBeNull()
    const remaining = listSessionSegments(kernel.db.db, root.id).map((segment) => segment.id)
    expect(remaining).not.toContain(shown)
    await waitFor(() => kernel.pty.isLive(root.id), 15_000, 'later session restarted')
    await sleep(700)
    expect([...(await timelineSegmentIds())].filter((id) => !remaining.includes(id))).toEqual([])
    await rpc('chat.unsubscribe', { node_id: root.id })
    const fresh = await rpc<{ segments: Array<{ id: string }> }>('chat.subscribe', {
      node_id: root.id,
    })
    expect(fresh.segments.map((segment) => segment.id)).toEqual(remaining)

    // The banner outlives the failed return, so Retry re-sends the original prompt to the later
    // session; under the foundation it was dismissed before the predecessor even started.
    const retried = await rpc<{ node_id: string; segment_id: string | null }>(
      'node.retryHandoff',
      {}
    )
    expect(retried).toMatchObject({ node_id: root.id, segment_id: destinationId })
    const latestPromptDelivery = () =>
      (
        kernel.db.db
          .prepare(
            `SELECT delivery FROM messages WHERE to_node_id = ? AND kind = 'system'
             ORDER BY created_at DESC, rowid DESC LIMIT 1`
          )
          .get(root.id) as { delivery?: string } | undefined
      )?.delivery
    await waitFor(() => latestPromptDelivery() === 'delivered', 15_000, 'retried prompt delivery')
  }, 60_000)
})
