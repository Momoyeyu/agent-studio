import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getHandoffLink } from '../../src/kernel/db-handoff-links.ts'
import { listSessionSegments } from '../../src/kernel/db-session-segments.ts'
import { getPendingHandoff } from '../../src/kernel/handoff-recovery.ts'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { isNodeSwitchLocked } from '../../src/kernel/node-switch-lock.ts'
import { parseHandoffReturnError } from '../../src/shared/session-history.ts'
import type {
  AgentNode,
  ChatHistoryPage,
  ChatSubscribeResult,
  ChatTimelineItem,
  HandoffNodeResult,
  HandoffReturnResult,
  SessionHistoryPage,
  SessionSources,
  Task,
} from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fakeSessionCli = resolve(import.meta.dirname, '../fixtures/fake-session-cli.mjs')
const studioCliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const execFileAsync = promisify(execFile)
const MASTER_TOKEN = 'handoff-return-e2e-token'
const TEST_TIMEOUT_MS = 90_000

const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
  intervalMs = 25
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const makeDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

// A Studio node running this suite exports its own live endpoint; never let a test reach it.
const INHERITED_NODE_ENV = [
  'AGENT_STUDIO_URL',
  'AGENT_STUDIO_TOKEN',
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'AGENT_STUDIO_PARENT_ID',
  'AGENT_STUDIO_PROJECT_ID',
  'AGENT_STUDIO_PROJECT_DIRS',
  'AGENT_STUDIO_ROLE',
  'AGENT_STUDIO_NAME',
  'AGENT_STUDIO_BRANCH',
  'AGENT_STUDIO_MASTER_TOKEN',
  'AGENT_STUDIO_DB',
]

interface Sandbox {
  home: string
  configDir: string
  dbPath: string
  wrapper: string
}

let sandbox: Sandbox

/**
 * Real presets must be returnable: interpreter commands never pin a session id, so the fake Claude
 * runs behind an executable wrapper that forwards the kernel's `--session-id`/`--resume` args.
 */
const createSandbox = (): Sandbox => {
  const home = makeDir('studio-return-home-')
  const configDir = makeDir('studio-return-claude-')
  for (const key of INHERITED_NODE_ENV) setEnv(key, undefined)
  for (const key of ['HOME', 'USERPROFILE', 'AGENT_STUDIO_HOME']) setEnv(key, home)
  setEnv('CLAUDE_CONFIG_DIR', configDir)
  const wrapper = join(home, 'fake-claude')
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${fakeSessionCli}' "$@"\n`)
  chmodSync(wrapper, 0o755)
  return { home, configDir, dbPath: join(home, 'studio.db'), wrapper }
}

const presetEnv = (extra: Record<string, string> = {}) => ({
  CLAUDE_CONFIG_DIR: sandbox.configDir,
  FAKE_RESUME_INPLACE: '1',
  FAKE_SESSION_TIMESTAMPS: '1',
  ...extra,
})

const bootKernel = async (options: { autoRestore?: boolean } = {}): Promise<Kernel> => {
  const kernel = await bootstrapKernel({
    dbPath: sandbox.dbPath,
    masterToken: MASTER_TOKEN,
    autoRestore: options.autoRestore ?? false,
    recoveryOptions: { concurrency: 2, staggerMs: 50, readyTimeoutMs: 10_000 },
  })
  kernels.push(kernel)
  kernel.service.upsertPreset({
    id: 'fake-claude',
    base_preset_id: 'claude',
    display_name: 'Fake Claude',
    command: sandbox.wrapper,
    args: [],
    env: presetEnv(),
  })
  // A successor that is still starting keeps its handoff prompt queued.
  kernel.service.upsertPreset({
    id: 'fake-claude-slow',
    base_preset_id: 'claude',
    display_name: 'Fake Claude (slow start)',
    command: sandbox.wrapper,
    args: [],
    env: presetEnv({ FAKE_SESSION_START_DELAYS: JSON.stringify({ root: 30_000 }) }),
  })
  return kernel
}

const shutdownKernel = async (kernel: Kernel) => {
  const idx = kernels.indexOf(kernel)
  if (idx >= 0) kernels.splice(idx, 1)
  await kernel.shutdown()
}

beforeEach(() => {
  sandbox = createSandbox()
})

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class RpcFailure extends Error {
  constructor(
    message: string,
    readonly code: string | undefined
  ) {
    super(message)
  }
}

/** Desktop calls go through the real control server with the master token. */
const rpc = async <T>(kernel: Kernel, method: string, body: Record<string, unknown>) => {
  const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MASTER_TOKEN}` },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string; code?: string }
  if (!payload.ok) throw new RpcFailure(payload.error ?? `HTTP ${res.status}`, payload.code)
  return payload.data as T
}

/** Resolves to the return error reason, `resolved`, or the raw message of a foreign error. */
const outcomeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise
    return 'resolved'
  } catch (error) {
    const code = error instanceof RpcFailure ? error.code : undefined
    return parseHandoffReturnError(code) ?? (error instanceof Error ? error.message : String(error))
  }
}

/** Agent-side commands run the real `studio` CLI with the node's own bearer token. */
const runStudio = async (kernel: Kernel, nodeId: string, args: string[]) => {
  const token = kernel.db.getNodeAuthToken(nodeId) ?? 'missing-token'
  return execFileAsync(process.execPath, [studioCliPath, ...args], {
    env: {
      ...process.env,
      AGENT_STUDIO_URL: kernel.server.url,
      AGENT_STUDIO_TOKEN: token,
      AGENT_STUDIO_NODE_ID: nodeId,
    },
    timeout: 20_000,
  })
}

const transcriptOf = (sessionId: string): string | null => {
  const projects = join(sandbox.configDir, 'projects')
  if (!existsSync(projects)) return null
  for (const slug of readdirSync(projects)) {
    const file = join(projects, slug, `${sessionId}.jsonl`)
    if (existsSync(file)) return file
  }
  return null
}

const transcriptRecords = (sessionId: string): Array<Record<string, unknown>> => {
  const file = transcriptOf(sessionId)
  if (!file) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

const segmentsOf = (kernel: Kernel, nodeId: string) => listSessionSegments(kernel.db.db, nodeId)
const nodeOf = (kernel: Kernel, nodeId: string) => kernel.db.getNode(nodeId) as AgentNode

const waitIdle = (kernel: Kernel, nodeId: string, label: string) =>
  waitFor(() => {
    const node = kernel.db.getNode(nodeId)
    return node?.status === 'idle' && kernel.pty.isLive(nodeId)
  }, `${label} idle`)

/** Waits until the live CLI reports a session and the kernel bound the same id. */
const waitSession = async (kernel: Kernel, node: AgentNode, label: string): Promise<string> => {
  let session = ''
  await waitFor(() => {
    const history = kernel.pty.getHistory(node)
    const matches = [
      ...history.matchAll(new RegExp(`SESSION_READY\\[${node.name}\\] ([0-9a-f-]{36})`, 'g')),
    ]
    session = matches.at(-1)?.[1] ?? ''
    return Boolean(session) && kernel.db.getNode(node.id)?.session_id === session
  }, `${label} session`)
  await waitIdle(kernel, node.id, label)
  return session
}

const say = async (kernel: Kernel, node: AgentNode, text: string) => {
  kernel.pty.writeInput(node.id, `${text}\r`)
  await waitFor(
    () => kernel.pty.getHistory(node).includes(`ACK[${node.name}] ${text}`),
    `ACK ${text}`
  )
  await waitIdle(kernel, node.id, `after ${text}`)
}

interface Team {
  task: Task
  root: AgentNode
}

const createTeam = async (kernel: Kernel, name = 'return-e2e'): Promise<Team> => {
  const projectDir = makeDir('studio-return-project-')
  const project = kernel.service.createProject({ name, root_dir: projectDir })
  const { task, root } = await kernel.service.createTask({
    project_id: project.id,
    name,
    root_name: 'root',
    preset_id: 'fake-claude',
    model: 'model-a',
  })
  return { task, root }
}

/** Desktop "switch with handoff" to a new model: a linked destination with a fresh session. */
const desktopHandoff = async (
  kernel: Kernel,
  team: Team,
  model: string,
  extra: Record<string, unknown> = {}
): Promise<HandoffNodeResult> =>
  rpc<HandoffNodeResult>(kernel, 'node.handoff', {
    task_id: team.task.id,
    target: team.root.id,
    handoff: true,
    model,
    handoff_note: `continue on ${model}`,
    ...extra,
  })

interface Chain {
  team: Team
  /** Session ids by step, oldest first. */
  sessions: string[]
  /** Segment ids by step, oldest first. */
  segmentIds: string[]
}

/** Launch on model-a, then hand off once per extra model; every step binds its own session. */
const seedChain = async (kernel: Kernel, models: string[]): Promise<Chain> => {
  const team = await createTeam(kernel)
  const sessions = [await waitSession(kernel, team.root, 'launch')]
  for (const model of models) {
    await desktopHandoff(kernel, team, model)
    await waitFor(
      () => (kernel.db.getNode(team.root.id)?.session_id ?? '') !== sessions.at(-1),
      `${model} rebind`
    )
    sessions.push(await waitSession(kernel, nodeOf(kernel, team.root.id), model))
  }
  const segmentIds = segmentsOf(kernel, team.root.id).map((segment) => segment.id)
  expect(segmentIds).toHaveLength(models.length + 1)
  return { team, sessions, segmentIds }
}

const returnHandoff = (kernel: Kernel, team: Team, segmentId: string) =>
  rpc<HandoffReturnResult>(kernel, 'node.returnHandoff', {
    task_id: team.task.id,
    target: team.root.id,
    segment_id: segmentId,
  })

const history = (kernel: Kernel, team: Team, body: Record<string, unknown> = {}) =>
  rpc<SessionHistoryPage>(kernel, 'node.sessionHistory', {
    task_id: team.task.id,
    target: team.root.id,
    ...body,
  })

/** Snapshot of everything a failed or rejected return must leave untouched. */
const stateOf = (kernel: Kernel, nodeId: string) => {
  const node = nodeOf(kernel, nodeId)
  const segments = segmentsOf(kernel, nodeId)
  return {
    session_id: node.session_id,
    model: node.model,
    segments: segments.map(({ id, kind, session_id, ended_at }) => ({
      id,
      kind,
      session_id,
      open: ended_at === null,
    })),
    links: segments.map((segment) => {
      const link = getHandoffLink(kernel.db.db, segment.id)
      return link ? { outcome: link.outcome, return_status: link.return_status } : null
    }),
  }
}

const livePid = (kernel: Kernel, nodeId: string) =>
  kernel.pty.liveNodes.get(nodeId)?.proc.pid ?? null

const isPidAlive = (pid: number | null) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const countOf = (text: string, needle: string) => text.split(needle).length - 1

const messageDelivery = (kernel: Kernel, messageId: string) =>
  (
    kernel.db.db.prepare('SELECT delivery FROM messages WHERE id = ?').get(messageId) as
      | { delivery: string }
      | undefined
  )?.delivery

const anyTranscriptMentions = (needle: string) => {
  const projects = join(sandbox.configDir, 'projects')
  if (!existsSync(projects)) return false
  return readdirSync(projects).some((slug) =>
    readdirSync(join(projects, slug)).some((file) =>
      readFileSync(join(projects, slug, file), 'utf8').includes(needle)
    )
  )
}

/** Absence needs a window: polls for `ms` and fails as soon as the condition shows up. */
const expectNeverDuring = async (predicate: () => boolean, ms: number, label: string) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) throw new Error(`Unexpected ${label}`)
    await sleep(50)
  }
}

/** Agent-side RPC with the node's own bearer token (the `studio` CLI transport). */
const agentRpc = async <T>(
  kernel: Kernel,
  nodeId: string,
  method: string,
  body: Record<string, unknown>
) => {
  const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${kernel.db.getNodeAuthToken(nodeId) ?? ''}`,
    },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string; code?: string }
  if (!payload.ok) throw new RpcFailure(payload.error ?? `HTTP ${res.status}`, payload.code)
  return payload.data as T
}

/** Follows `chat.history` cursors from a first page back to the start of the timeline. */
const pageBack = async (kernel: Kernel, nodeId: string, first: ChatHistoryPage) => {
  const items = [...first.items]
  let { oldest_seq: oldest, has_more: more } = first
  for (let pages = 0; more && oldest !== null && pages < 20; pages += 1) {
    const page = await rpc<ChatHistoryPage>(kernel, 'chat.history', {
      node_id: nodeId,
      before_seq: oldest,
      limit: 200,
    })
    items.unshift(...page.items)
    if (page.oldest_seq === null) break
    oldest = page.oldest_seq
    more = page.has_more
  }
  return items
}

const subscribedTimeline = async (kernel: Kernel, nodeId: string) => {
  const result = await rpc<ChatSubscribeResult>(kernel, 'chat.subscribe', { node_id: nodeId })
  return { segments: result.segments, items: await pageBack(kernel, nodeId, result.page) }
}

/** The subscribed (in-memory) timeline, newest page first, without re-subscribing. */
const liveTimeline = async (kernel: Kernel, nodeId: string) =>
  pageBack(
    kernel,
    nodeId,
    await rpc<ChatHistoryPage>(kernel, 'chat.history', { node_id: nodeId, limit: 200 })
  )

// The fake CLI wrapper is a POSIX shell script; Windows covers these paths through tests/unit.
describe.skipIf(process.platform === 'win32')(
  'handoff history and one-step return on real SQLite, PTYs and the studio CLI',
  () => {
    it(
      'pages a linked A→B→C→D history across a kernel restart and still returns one step',
      async () => {
        let kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, [
          'model-b',
          'model-c',
          'model-d',
        ])
        const [a, b, c, d] = segmentIds as [string, string, string, string]
        await shutdownKernel(kernel)
        kernel = await bootKernel()
        expect(kernel.pty.isLive(team.root.id)).toBe(false)

        const first = await history(kernel, team, { limit: 2 })
        expect(first.entries.map((entry) => [entry.seq, entry.kind, entry.session_id])).toEqual([
          [4, 'handoff', sessions[3]],
          [3, 'handoff', sessions[2]],
        ])
        expect(first.next_before_seq).toBe(3)
        expect(first.entries[0]?.handoff).toEqual({
          previous_segment_id: c,
          previous_seq: 3,
          previous_session_id: sessions[2],
          outcome: 'switched',
          return_status: null,
          returned_segment_id: null,
          has_brief: true,
          source: {
            preset_id: 'fake-claude',
            model: 'model-c',
            mode: expect.any(String),
            cwd: nodeOf(kernel, team.root.id).cwd,
            custom_command: false,
          },
        })
        expect(first.return_eligibility).toMatchObject({
          segment_id: d,
          available: true,
          reason: null,
          target: { segment_id: c, seq: 3, session_id: sessions[2], preset_id: 'fake-claude' },
        })

        const second = await history(kernel, team, { limit: 2, before_seq: first.next_before_seq })
        expect(second.entries.map((entry) => entry.segment_id)).toEqual([b, a])
        expect(second.entries[0]?.handoff).toMatchObject({
          previous_segment_id: a,
          previous_seq: 1,
          previous_session_id: sessions[0],
          outcome: 'switched',
        })
        expect(second.entries[1]).toMatchObject({
          kind: 'launch',
          handoff: null,
          returned_from: null,
        })
        expect(second.next_before_seq).toBeNull()
        expect(second).not.toHaveProperty('return_eligibility')

        // Agents page their own history with their own token and can never return.
        const own = await agentRpc<SessionHistoryPage>(
          kernel,
          team.root.id,
          'node.sessionHistory',
          { limit: 50 }
        )
        expect(own.entries.map((entry) => entry.segment_id)).toEqual([d, c, b, a])
        expect(own).not.toHaveProperty('return_eligibility')
        expect(
          await outcomeOf(agentRpc(kernel, team.root.id, 'node.returnHandoff', { segment_id: d }))
        ).toContain('desktop/master permissions')

        // The node is stopped after the restart; the return still resumes C for real.
        const result = await returnHandoff(kernel, team, d)
        expect(result.node.session_id).toBe(sessions[2])
        await waitFor(
          () =>
            kernel.pty
              .getHistory(nodeOf(kernel, team.root.id))
              .includes(`RESUME_ARG[root]=${sessions[2]}`),
          'resume of C after the restart'
        )
        expect(kernel.pty.isLive(team.root.id)).toBe(true)
      },
      TEST_TIMEOUT_MS
    )

    it(
      'returns D→C with a real resume of C and rejects a second attempt without changing state',
      async () => {
        const kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, ['model-c', 'model-d'])
        const [, cSession, dSession] = sessions
        const [, cSegment, dSegment] = segmentIds as [string, string, string]
        await say(kernel, nodeOf(kernel, team.root.id), 'd-before-return')
        const dPid = livePid(kernel, team.root.id)

        const result = await returnHandoff(kernel, team, dSegment)
        expect(result.previous_segment_id).toBe(cSegment)
        expect(result.segment).toMatchObject({
          kind: 'return',
          session_id: cSession,
          ended_at: null,
        })
        expect(result.node).toMatchObject({ session_id: cSession, model: 'model-c' })
        const root = nodeOf(kernel, team.root.id)
        await waitFor(
          () => kernel.pty.getHistory(root).includes(`RESUME_ARG[root]=${cSession}`),
          'resume of C'
        )
        await waitIdle(kernel, root.id, 'restored C')
        expect(isPidAlive(dPid)).toBe(false)
        expect(root.session_id).toBe(cSession)
        const segments = segmentsOf(kernel, root.id)
        expect(segments.map((segment) => segment.kind)).toEqual([
          'launch',
          'handoff',
          'handoff',
          'return',
        ])
        expect(segments.filter((segment) => segment.ended_at === null).map((s) => s.id)).toEqual([
          result.segment.id,
        ])
        expect(getHandoffLink(kernel.db.db, dSegment)).toMatchObject({
          return_status: 'returned',
          returned_segment_id: result.segment.id,
        })
        // The resumed session keeps writing to C's own transcript; D's stays as it was.
        await say(kernel, root, 'c-after-return')
        expect(transcriptRecords(cSession ?? '').some((r) => r.event === 'resumed-in-place')).toBe(
          true
        )
        expect(
          transcriptRecords(dSession ?? '').some(
            (r) => (r.message as { content?: string } | undefined)?.content === 'c-after-return'
          )
        ).toBe(false)

        const page = await history(kernel, team)
        expect(page.entries[0]).toMatchObject({
          segment_id: result.segment.id,
          kind: 'return',
          returned_from: { segment_id: dSegment, seq: 3 },
          handoff: null,
        })
        expect(page.return_eligibility).toBeNull()

        const before = stateOf(kernel, root.id)
        const pid = livePid(kernel, root.id)
        expect(await outcomeOf(returnHandoff(kernel, team, dSegment))).toBe('already_returned')
        expect(await outcomeOf(returnHandoff(kernel, team, result.segment.id))).toBe('not_linked')
        expect(stateOf(kernel, root.id)).toEqual(before)
        expect(livePid(kernel, root.id)).toBe(pid)
      },
      TEST_TIMEOUT_MS
    )

    it(
      'rejects a stale click and admits exactly one of two concurrent submissions',
      async () => {
        const kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, ['model-b', 'model-c'])
        const [, b, c] = segmentIds as [string, string, string]
        const rootId = team.root.id
        const unchanged = stateOf(kernel, rootId)
        expect(await outcomeOf(returnHandoff(kernel, team, b))).toBe('not_latest')
        expect(stateOf(kernel, rootId)).toEqual(unchanged)
        const cPid = livePid(kernel, rootId)

        const outcomes = await Promise.all([
          outcomeOf(returnHandoff(kernel, team, c)),
          outcomeOf(returnHandoff(kernel, team, c)),
        ])
        expect(outcomes.filter((outcome) => outcome === 'resolved')).toHaveLength(1)
        expect(outcomes.find((outcome) => outcome !== 'resolved')).toMatch(
          /^(in_progress|already_returned|not_latest)$/
        )
        const segments = segmentsOf(kernel, rootId)
        expect(segments.filter((segment) => segment.kind === 'return')).toHaveLength(1)
        expect(segments.filter((segment) => segment.ended_at === null)).toHaveLength(1)
        expect(segments.at(-1)).toMatchObject({
          kind: 'return',
          session_id: sessions[1],
          ended_at: null,
        })
        expect(getHandoffLink(kernel.db.db, c)).toMatchObject({
          return_status: 'returned',
          returned_segment_id: segments.at(-1)?.id,
        })
        await waitIdle(kernel, rootId, 'restored B')
        expect([...kernel.pty.liveNodes.keys()]).toEqual([rootId])
        expect(isPidAlive(cPid)).toBe(false)
        const output = kernel.pty.getHistory(nodeOf(kernel, rootId))
        expect(countOf(output, `RESUME_ARG[root]=${sessions[1]}`)).toBe(1)
        // Neither the older destination nor the return segment can be returned from.
        expect(await outcomeOf(returnHandoff(kernel, team, b))).toBe('not_latest')
        expect(await outcomeOf(returnHandoff(kernel, team, c))).toBe('already_returned')
      },
      TEST_TIMEOUT_MS
    )

    it(
      'blocks on a missing transcript, a claimed session and unsent input while D keeps running',
      async () => {
        const kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, ['model-d'])
        const [pSession] = sessions as [string, string]
        const [, dSegment] = segmentIds as [string, string]
        const rootId = team.root.id
        const unchanged = stateOf(kernel, rootId)
        const dPid = livePid(kernel, rootId)
        const expectBlocked = async (reason: string) => {
          expect((await history(kernel, team)).return_eligibility).toMatchObject({
            segment_id: dSegment,
            available: false,
            reason,
          })
          expect(await outcomeOf(returnHandoff(kernel, team, dSegment))).toBe(reason)
          expect(stateOf(kernel, rootId)).toEqual(unchanged)
          expect(livePid(kernel, rootId)).toBe(dPid)
          expect(isPidAlive(dPid)).toBe(true)
        }

        const transcript = transcriptOf(pSession) as string
        renameSync(transcript, `${transcript}.parked`)
        await expectBlocked('transcript_missing')
        renameSync(`${transcript}.parked`, transcript)

        await rpc(kernel, 'chat.draftSync', { node_id: rootId, has_draft: true })
        await expectBlocked('draft_pending')
        await rpc(kernel, 'chat.draftSync', { node_id: rootId, has_draft: false })

        const peer = await kernel.service.recruit({
          task_id: team.task.id,
          parent_id: rootId,
          name: 'peer',
          preset_id: 'fake-claude',
          start: false,
        })
        await rpc(kernel, 'node.setSession', {
          task_id: team.task.id,
          target: peer.id,
          session_id: pSession,
          restart: false,
        })
        expect(nodeOf(kernel, peer.id).session_id).toBe(pSession)
        await expectBlocked('session_claimed')
        await rpc(kernel, 'node.setSession', {
          task_id: team.task.id,
          target: peer.id,
          session_id: null,
          restart: false,
        })

        // With every blocker cleared, the same click returns.
        const result = await returnHandoff(kernel, team, dSegment)
        expect(result.node.session_id).toBe(pSession)
        expect(kernel.pty.isLive(peer.id)).toBe(false)
      },
      TEST_TIMEOUT_MS
    )

    it(
      'serves 0.8.12-shaped legacy rows without guessing links and links the next handoff',
      async () => {
        let kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, ['model-b', 'model-c'])
        const [a, b, c] = segmentIds as [string, string, string]
        await shutdownKernel(kernel)
        // 0.8.12 wrote the same segment rows without a link table.
        const legacy = new DatabaseSync(sandbox.dbPath)
        legacy.exec('DROP TABLE node_handoff_links')
        legacy.close()

        kernel = await bootKernel()
        const linkCount = () =>
          (
            kernel.db.db.prepare('SELECT COUNT(*) AS n FROM node_handoff_links').get() as {
              n: number
            }
          ).n
        expect(linkCount()).toBe(0)
        const page = await history(kernel, team)
        expect(
          page.entries.map((entry) => [
            entry.segment_id,
            entry.kind,
            entry.session_id,
            entry.handoff,
          ])
        ).toEqual([
          [c, 'handoff', sessions[2], null],
          [b, 'handoff', sessions[1], null],
          [a, 'launch', sessions[0], null],
        ])
        expect(page.entries[0]).toMatchObject({
          from_preset_id: 'fake-claude',
          returned_from: null,
        })
        expect(page.return_eligibility).toBeNull()
        expect(await outcomeOf(returnHandoff(kernel, team, c))).toBe('not_linked')
        const sources = await rpc<SessionSources>(kernel, 'node.sessionSources', {
          task_id: team.task.id,
          target: team.root.id,
          segment_id: c,
        })
        expect(sources).toMatchObject({
          segment_id: c,
          handoff_file: null,
          note_file: null,
          terminal_file: null,
          previous: null,
        })
        expect(sources.transcripts).toEqual([realpathSync(transcriptOf(sessions[2] ?? '') ?? '')])
        expect(linkCount()).toBe(0)

        // The first handoff after the upgrade links to the legacy predecessor and can return.
        await desktopHandoff(kernel, team, 'model-d')
        await waitFor(
          () => (kernel.db.getNode(team.root.id)?.session_id ?? '') !== sessions[2],
          'post-upgrade rebind'
        )
        await waitSession(kernel, nodeOf(kernel, team.root.id), 'post-upgrade')
        const d = segmentsOf(kernel, team.root.id).at(-1)?.id ?? ''
        expect(getHandoffLink(kernel.db.db, d)).toMatchObject({
          previous_segment_id: c,
          previous_session_id: sessions[2],
          outcome: 'switched',
        })
        expect(linkCount()).toBe(1)
        const result = await returnHandoff(kernel, team, d)
        expect(result).toMatchObject({ previous_segment_id: c, node: { session_id: sessions[2] } })
      },
      TEST_TIMEOUT_MS
    )

    it(
      'never resurrects the dropped handoff prompt after the return or a kernel restart',
      async () => {
        let kernel = await bootKernel()
        const team = await createTeam(kernel)
        const rootId = team.root.id
        const pSession = await waitSession(kernel, team.root, 'launch')
        // The successor keeps starting, so its handoff prompt is still queued at the return.
        const handoff = await desktopHandoff(kernel, team, 'model-d', {
          preset_id: 'fake-claude-slow',
        })
        const segmentId = handoff.handoff_state?.segment_id ?? ''
        const marker = 'continue on model-d'
        const pending = getPendingHandoff(kernel.db, rootId)
        expect(pending?.prompt).toContain(marker)
        const messageId = pending?.message_id ?? ''
        expect(messageDelivery(kernel, messageId)).toBe('pending')

        const result = await returnHandoff(kernel, team, segmentId)
        expect(result.node.session_id).toBe(pSession)
        expect(getPendingHandoff(kernel.db, rootId)).toBeNull()
        expect(messageDelivery(kernel, messageId)).toBe('failed')
        await waitIdle(kernel, rootId, 'restored predecessor')
        const prompted = () =>
          kernel.pty.getHistory(nodeOf(kernel, rootId)).includes(marker) ||
          anyTranscriptMentions(marker)
        await say(kernel, nodeOf(kernel, rootId), 'typed-after-return')
        await expectNeverDuring(prompted, 2500, 'handoff prompt after the return')

        await shutdownKernel(kernel)
        kernel = await bootKernel({ autoRestore: true })
        // A queued prompt would force a restore and redelivery; without one the idle node sleeps.
        await waitFor(
          () => kernel.db.getRecoveryEntry(rootId)?.state === 'dormant',
          'dormant recovery',
          20_000
        )
        expect(getPendingHandoff(kernel.db, rootId)).toBeNull()
        await rpc(kernel, 'node.start', { task_id: team.task.id, target: rootId })
        await waitFor(
          () =>
            kernel.pty.isLive(rootId) &&
            kernel.pty.getHistory(nodeOf(kernel, rootId)).includes(`RESUME_ARG[root]=${pSession}`),
          'woken predecessor'
        )
        await waitIdle(kernel, rootId, 'woken predecessor')
        expect(nodeOf(kernel, rootId).session_id).toBe(pSession)
        await expectNeverDuring(prompted, 2500, 'handoff prompt after the restart')
        expect(messageDelivery(kernel, messageId)).toBe('failed')
      },
      TEST_TIMEOUT_MS
    )

    it(
      'serializes a return with an agent `studio handoff` of the same node',
      async () => {
        const kernel = await bootKernel()
        const { team, sessions, segmentIds } = await seedChain(kernel, ['model-d'])
        const [, dSession] = sessions as [string, string]
        const [, dSegment] = segmentIds as [string, string]
        const rootId = team.root.id

        // Make D take about a second to stop, so the agent's handoff deterministically holds the
        // switch lock while the desktop return arrives (an instant exit lets either one finish first).
        const slowStop = join(sandbox.home, 'slow-stop.cjs')
        writeFileSync(
          slowStop,
          "process.on('SIGHUP', () => setTimeout(() => process.exit(129), 1000))\n"
        )
        const slowWrapper = join(sandbox.home, 'fake-claude-slow-stop')
        writeFileSync(
          slowWrapper,
          `#!/bin/sh\nexec '${process.execPath}' -r '${slowStop}' '${fakeSessionCli}' "$@"\n`
        )
        chmodSync(slowWrapper, 0o755)
        kernel.service.upsertPreset({
          id: 'fake-claude',
          base_preset_id: 'claude',
          display_name: 'Fake Claude',
          command: slowWrapper,
          args: [],
          env: presetEnv(),
        })
        await kernel.service.restartNode(team.task.id, rootId)
        await waitIdle(kernel, rootId, 'D under a slow stop')
        expect(nodeOf(kernel, rootId).session_id).toBe(dSession)
        expect(segmentsOf(kernel, rootId).at(-1)?.id).toBe(dSegment)

        // The agent's handoff holds the switch lock: the desktop return is refused untouched.
        const agentHandoff = runStudio(kernel, rootId, [
          'handoff',
          '--model',
          'model-e',
          '--note',
          'agent handoff while the desktop returns',
          '--json',
        ])
        await waitFor(() => isNodeSwitchLocked(kernel.db, rootId), 'agent handoff lock', 15_000, 2)
        expect(await outcomeOf(returnHandoff(kernel, team, dSegment))).toBe('in_progress')
        const handed = JSON.parse((await agentHandoff).stdout) as HandoffNodeResult
        const eSegment = handed.handoff_state?.segment_id ?? ''
        await waitFor(
          () => (kernel.db.getNode(rootId)?.session_id ?? '') !== dSession,
          'agent handoff rebind'
        )
        const eSession = await waitSession(kernel, nodeOf(kernel, rootId), 'agent successor')
        expect(segmentsOf(kernel, rootId).map((segment) => segment.kind)).toEqual([
          'launch',
          'handoff',
          'handoff',
        ])
        expect(getHandoffLink(kernel.db.db, dSegment)?.return_status).toBeNull()
        expect(getHandoffLink(kernel.db.db, eSegment)).toMatchObject({
          previous_segment_id: dSegment,
          previous_session_id: dSession,
          outcome: 'switched',
          return_status: null,
        })

        // The desktop return holds the lock: the agent's next handoff is refused cleanly.
        const resumesBefore = countOf(
          kernel.pty.getHistory(nodeOf(kernel, rootId)),
          `RESUME_ARG[root]=${dSession}`
        )
        const returning = returnHandoff(kernel, team, eSegment)
        await waitFor(() => isNodeSwitchLocked(kernel.db, rootId), 'return lock', 15_000, 2)
        const refused = await runStudio(kernel, rootId, [
          'handoff',
          '--model',
          'model-f',
          '--note',
          'second agent handoff',
        ]).then(
          () => 'accepted',
          (error: { stderr?: string; message?: string }) => `${error.stderr ?? ''}${error.message}`
        )
        expect(refused).toContain('Another session switch is running for @root')
        const result = await returning
        expect(result.node.session_id).toBe(dSession)
        const segments = segmentsOf(kernel, rootId)
        expect(segments.map((segment) => segment.kind)).toEqual([
          'launch',
          'handoff',
          'handoff',
          'return',
        ])
        expect(segments.filter((segment) => segment.ended_at === null).map((s) => s.id)).toEqual([
          result.segment.id,
        ])
        expect(getHandoffLink(kernel.db.db, eSegment)).toMatchObject({
          return_status: 'returned',
          returned_segment_id: result.segment.id,
        })
        expect(getHandoffLink(kernel.db.db, result.segment.id)).toBeNull()
        await waitIdle(kernel, rootId, 'restored D')
        expect([...kernel.pty.liveNodes.keys()]).toEqual([rootId])
        const output = kernel.pty.getHistory(nodeOf(kernel, rootId))
        expect(countOf(output, `RESUME_ARG[root]=${dSession}`)).toBe(resumesBefore + 1)
        expect(output).not.toContain(`SESSION_ID_ARG[root]=${eSession}\r\nSESSION_ID_ARG`)
      },
      TEST_TIMEOUT_MS
    )

    it(
      'renders every entry of the shared C session once across the return, a refresh and a restart',
      async () => {
        let kernel = await bootKernel()
        const team = await createTeam(kernel)
        const rootId = team.root.id
        const cSession = await waitSession(kernel, team.root, 'launch')
        await say(kernel, nodeOf(kernel, rootId), 'c-before-1')
        await say(kernel, nodeOf(kernel, rootId), 'c-before-2')
        const handoff = await desktopHandoff(kernel, team, 'model-d')
        const cSegment = segmentsOf(kernel, rootId)[0]?.id ?? ''
        const dSegment = handoff.handoff_state?.segment_id ?? ''
        await waitFor(() => (kernel.db.getNode(rootId)?.session_id ?? '') !== cSession, 'D rebind')
        await waitSession(kernel, nodeOf(kernel, rootId), 'D')
        await say(kernel, nodeOf(kernel, rootId), 'd-1')
        await rpc<ChatSubscribeResult>(kernel, 'chat.subscribe', { node_id: rootId })

        const result = await returnHandoff(kernel, team, dSegment)
        const returnSegment = result.segment.id
        await waitIdle(kernel, rootId, 'restored C')
        await say(kernel, nodeOf(kernel, rootId), 'c-after-1')

        const expectOnce = (items: ChatTimelineItem[], label: string) => {
          const user = items.filter((item) => item.kind === 'user')
          const owner = (text: string) => user.filter((item) => item.text === text)
          for (const [text, segment] of [
            ['c-before-1', cSegment],
            ['c-before-2', cSegment],
            ['d-1', dSegment],
            ['c-after-1', returnSegment],
          ] as const) {
            expect(
              owner(text).map((item) => item.segment_id),
              `${label}: ${text}`
            ).toEqual([segment])
          }
          expect(
            user.filter((item) => item.segment_id === returnSegment).map((item) => item.text),
            `${label}: return segment`
          ).toEqual(['c-after-1'])
          expect(new Set(items.map((item) => item.id)).size, `${label}: ids`).toBe(items.length)
        }

        let live: ChatTimelineItem[] = []
        await waitFor(async () => {
          live = await liveTimeline(kernel, rootId)
          return live.some((item) => item.text === 'c-after-1')
        }, 'live timeline after the return')
        expectOnce(live, 'live')

        await rpc(kernel, 'chat.unsubscribe', { node_id: rootId })
        const refreshed = await subscribedTimeline(kernel, rootId)
        expect(refreshed.segments.map((segment) => segment.kind)).toEqual([
          'launch',
          'handoff',
          'return',
        ])
        expectOnce(refreshed.items, 'refresh')

        await shutdownKernel(kernel)
        kernel = await bootKernel()
        expectOnce((await subscribedTimeline(kernel, rootId)).items, 'restart')
        expect(transcriptOf(cSession)).toBeTruthy()
      },
      TEST_TIMEOUT_MS
    )
  }
)
