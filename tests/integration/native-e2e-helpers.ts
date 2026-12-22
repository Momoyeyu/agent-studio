import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { CommandPresetInput, NativeCommandResult, Task } from '../../src/shared/types.ts'

export type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const FIXTURE = resolve(import.meta.dirname, '../fixtures/fake-native-cli.mjs')
const STUDIO_CLI = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const MASTER_TOKEN = 'native-e2e-master-token'
const execFileAsync = promisify(execFile)

const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

// A Studio node or CLI session running this suite exports its own endpoints and homes; none of
// them may reach the kernel under test or the fake CLIs it launches.
const SCRUBBED_ENV = [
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
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'KIMI_HOME',
  'KIMI_CODE_HOME',
  'KIMI_CODE_SWARM',
  'CLAUDE_CODE_EFFORT_LEVEL',
]

export const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000
): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const makeDir = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

/** Registers the per-test teardown: kernels, environment, then every temp directory. */
export const installNativeE2eHooks = () => {
  afterEach(async () => {
    for (const kernel of kernels.splice(0)) await kernel.shutdown().catch(() => undefined)
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    savedEnv.clear()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
}

export interface Sandbox {
  /** Studio's own home (database, logs, shims); never a CLI or user home. */
  studioHome: string
  /** The temp HOME/USERPROFILE every process sees. */
  home: string
  claudeDir: string
  codexDir: string
  kimiDir: string
  project: string
  /** Fixture events, including one `exec` record (argv + selected env) per wrapper launch. */
  logFile: string
  wrapper: string
  dbPath: string
}

/**
 * Isolated homes plus one executable wrapper. Interpreter commands never pin sessions, so presets
 * point at this `#!/bin/sh` script; it records its exact argv and env before exec'ing the fixture.
 */
export const createSandbox = (env: Record<string, string> = {}): Sandbox => {
  const root = makeDir('studio-native-e2e-')
  const dir = (name: string) => {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    return path
  }
  const sandbox: Sandbox = {
    studioHome: dir('studio'),
    home: dir('home'),
    claudeDir: dir('cli-claude'),
    codexDir: dir('cli-codex'),
    kimiDir: dir('cli-kimi'),
    project: dir('project'),
    logFile: join(dir('logs'), 'events.jsonl'),
    wrapper: join(dir('bin'), 'native-cli'),
    dbPath: '',
  }
  sandbox.dbPath = join(sandbox.studioHome, 'studio.db')
  for (const key of SCRUBBED_ENV) setEnv(key, undefined)
  for (const key of ['HOME', 'USERPROFILE']) setEnv(key, sandbox.home)
  setEnv('AGENT_STUDIO_HOME', sandbox.studioHome)
  for (const [key, value] of Object.entries(env)) setEnv(key, value)
  const logger = join(root, 'bin', 'log-exec.mjs')
  writeFileSync(
    logger,
    [
      "import { appendFileSync } from 'node:fs'",
      "const keys = ['KIMI_CODE_SWARM', 'CLAUDE_CODE_EFFORT_LEVEL', 'CODEX_HOME', 'HOME', 'CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME']",
      'const env = Object.fromEntries(keys.filter((k) => k in process.env).map((k) => [k, process.env[k]]))',
      'const entry = { t: Date.now(), event: "exec", pid: process.ppid, node: process.env.AGENT_STUDIO_NODE_ID ?? null, name: process.env.AGENT_STUDIO_NAME ?? null, argv: process.argv.slice(2), env }',
      'if (process.env.FAKE_NATIVE_LOG) appendFileSync(process.env.FAKE_NATIVE_LOG, JSON.stringify(entry) + "\\n")',
      '',
    ].join('\n')
  )
  writeFileSync(
    sandbox.wrapper,
    `#!/bin/sh\n'${process.execPath}' '${logger}' "$@"\nexec '${process.execPath}' '${FIXTURE}' "$@"\n`
  )
  chmodSync(sandbox.wrapper, 0o755)
  return sandbox
}

/** Wrapper presets resolving to the public CLI brands (`base_preset_id`), plus any variants. */
export const nativePresets = (
  sandbox: Sandbox,
  variants: Array<Partial<CommandPresetInput> & { id: string; brand: string }> = []
): CommandPresetInput[] => {
  const home = { claude: sandbox.claudeDir, codex: sandbox.codexDir, kimi: sandbox.kimiDir }
  const homeKey = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', kimi: 'KIMI_CODE_HOME' }
  const preset = ({
    id,
    brand,
    args = [],
    env = {},
  }: Partial<CommandPresetInput> & { id: string; brand: string }): CommandPresetInput => ({
    id,
    base_preset_id: brand,
    display_name: `Native ${id}`,
    command: sandbox.wrapper,
    args,
    env: {
      FAKE_NATIVE_BRAND: brand,
      FAKE_NATIVE_LOG: sandbox.logFile,
      [homeKey[brand as keyof typeof homeKey]]: home[brand as keyof typeof home],
      ...env,
    },
  })
  return [
    preset({ id: 'nat-claude', brand: 'claude' }),
    preset({ id: 'nat-codex', brand: 'codex' }),
    preset({ id: 'nat-kimi', brand: 'kimi' }),
    ...variants.map(preset),
  ]
}

export const bootKernel = async (sandbox: Sandbox, presets = nativePresets(sandbox)) => {
  const kernel = await bootstrapKernel({
    dbPath: sandbox.dbPath,
    masterToken: MASTER_TOKEN,
    autoRestore: false,
  })
  kernels.push(kernel)
  for (const preset of presets) kernel.service.upsertPreset(preset)
  return kernel
}

export const shutdownKernel = async (kernel: Kernel) => {
  const index = kernels.indexOf(kernel)
  if (index >= 0) kernels.splice(index, 1)
  await kernel.shutdown()
}

export class RpcFailure extends Error {
  constructor(
    message: string,
    readonly code: string | undefined
  ) {
    super(message)
  }
}

/** One HTTP RPC through the real control server: desktop (master) or agent (node) token. */
export const rpc = async <T>(
  kernel: Kernel,
  method: string,
  body: Record<string, unknown>,
  asNodeId?: string
): Promise<T> => {
  const token = asNodeId ? (kernel.db.getNodeAuthToken(asNodeId) ?? 'missing') : MASTER_TOKEN
  const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  const payload = (await res.json()) as { ok: boolean; data?: T; error?: string; code?: string }
  if (!payload.ok) throw new RpcFailure(payload.error ?? `HTTP ${res.status}`, payload.code)
  return payload.data as T
}

export const codeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => 'resolved',
    (error: { code?: string; message?: string }) => error.code ?? `uncoded: ${error.message}`
  )

/** The real `studio` CLI, run with a node's own token like an agent inside its PTY. */
export const runStudio = (kernel: Kernel, nodeId: string, args: string[]) =>
  execFileAsync(process.execPath, [STUDIO_CLI, ...args], {
    env: {
      ...process.env,
      AGENT_STUDIO_URL: kernel.server.url,
      AGENT_STUDIO_TOKEN: kernel.db.getNodeAuthToken(nodeId) ?? 'missing',
      AGENT_STUDIO_NODE_ID: nodeId,
    },
    timeout: 20_000,
  })

export interface FixtureEvent {
  t: number
  event: string
  pid: number
  node: string | null
  name: string | null
  argv?: string[]
  env?: Record<string, string>
  text?: string
  data?: string
  token?: string
  via?: string
  choice?: string
  session?: string
  lines?: string[]
  [key: string]: unknown
}

export const readEvents = (sandbox: Sandbox): FixtureEvent[] =>
  existsSync(sandbox.logFile)
    ? readFileSync(sandbox.logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FixtureEvent)
    : []

export const eventsOf = (sandbox: Sandbox, nodeId: string, event?: string) =>
  readEvents(sandbox).filter((e) => e.node === nodeId && (!event || e.event === event))

/** Lines the fixture received and submitted, oldest first. */
export const linesOf = (sandbox: Sandbox, nodeId: string) =>
  eventsOf(sandbox, nodeId, 'line').map((e) => e.text ?? '')

/** Wrapper launches of a node (argv + selected env), oldest first. */
export const launchesOf = (sandbox: Sandbox, nodeId: string) => eventsOf(sandbox, nodeId, 'exec')

export const lastLaunch = (sandbox: Sandbox, nodeId: string) => {
  const launch = launchesOf(sandbox, nodeId).at(-1)
  if (!launch) throw new Error(`No launch recorded for ${nodeId}`)
  return { argv: launch.argv ?? [], env: launch.env ?? {} }
}

/** Live, idle, ready on screen, with no queued writer work. */
export const isIdle = (kernel: Kernel, nodeId: string) => {
  const live = kernel.pty.liveNodes.get(nodeId)
  return Boolean(
    live &&
      !live.userStopped &&
      live.status === 'idle' &&
      !live.claudeWaiting &&
      !live.writer.hasQueuedWork &&
      kernel.db.getNode(nodeId)?.status === 'idle'
  )
}

export const waitIdle = (kernel: Kernel, nodeId: string, label = nodeId, timeoutMs = 20_000) =>
  waitFor(() => isIdle(kernel, nodeId), `${label} idle`, timeoutMs)

/** The next launch of a node after `count` launches, once the CLI is idle. */
export const nextLaunch = async (
  kernel: Kernel,
  sandbox: Sandbox,
  nodeId: string,
  count: number
) => {
  await waitFor(() => launchesOf(sandbox, nodeId).length > count, `launch ${count + 1}`)
  await waitIdle(kernel, nodeId)
  return lastLaunch(sandbox, nodeId)
}

/** Waits until the kernel bound the session the fixture reported for its latest process. */
export const boundSession = async (kernel: Kernel, sandbox: Sandbox, nodeId: string) => {
  let session = ''
  await waitFor(() => {
    session = String(eventsOf(sandbox, nodeId, 'start').at(-1)?.session ?? '')
    return Boolean(session) && kernel.db.getNode(nodeId)?.session_id === session
  }, 'bound session')
  return session
}

export const livePid = (kernel: Kernel, nodeId: string) =>
  kernel.pty.liveNodes.get(nodeId)?.proc.pid ?? null

export interface Team {
  task: Task
  rootId: string
  /** Desktop `node.nativeCommand` on a target (desktop may command any node in the task). */
  command: (
    target: string,
    line: string,
    extra?: Record<string, unknown>,
    asNodeId?: string
  ) => Promise<NativeCommandResult>
  recruit: (body: Record<string, unknown>) => Promise<{ id: string; name: string }>
}

export const createTeam = async (
  kernel: Kernel,
  sandbox: Sandbox,
  body: Record<string, unknown> = {}
): Promise<Team> => {
  const project = kernel.service.createProject({
    name: 'native-e2e',
    directories: [sandbox.project],
  })
  const { task, root } = await kernel.service.createTask({
    project_id: project.id,
    name: 'native-e2e',
    root_name: 'root',
    preset_id: 'nat-claude',
    ...body,
  })
  return {
    task,
    rootId: root.id,
    command: (target, line, extra = {}, asNodeId) =>
      rpc<NativeCommandResult>(
        kernel,
        'node.nativeCommand',
        { task_id: task.id, target, line, ...extra },
        asNodeId
      ),
    recruit: (input) =>
      rpc<{ id: string; name: string }>(kernel, 'node.recruit', { task_id: task.id, ...input }),
  }
}

/** Desktop send without an envelope (plain body), e.g. `BUSY 3000` for the fixture. */
export const desktopSend = (kernel: Kernel, team: Team, target: string, body: string) =>
  rpc(kernel, 'message.send', { task_id: team.task.id, targets: [target], body })

/** Absence needs a window: polls for `ms` and fails as soon as the condition shows up. */
export const expectNeverDuring = async (predicate: () => boolean, ms: number, label: string) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) throw new Error(`Unexpected ${label}`)
    await sleep(50)
  }
}
