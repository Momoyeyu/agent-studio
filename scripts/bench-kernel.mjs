#!/usr/bin/env node
/**
 * Agent Studio Kernel Performance Benchmark (v0.6.1 frozen ruler)
 *
 * Run:
 *   node scripts/bench-kernel.mjs --out baseline.json
 *   node scripts/bench-kernel.mjs --baseline baseline.json --out current.json
 *
 * Metric (frozen before Round 1; higher is faster):
 *   For each of the N=12 kernel paths below, take the median wall time (performance.now())
 *   across `--iters` measured iterations after `--warmup` warmup iterations.
 *     speedup_i = baseline_median_i / current_median_i
 *     score     = (1 / N) * sum_i(speedup_i)        [10.0 == 10x average speedup]
 *   A candidate is kept only when score > best_score * (1 + delta), delta = 0.06
 *   (7 identical-baseline passes on build-host had composite score spread 4.02%), and all gates pass.
 *
 * Frozen baseline medians (ms) — build-host arm64, Node v24.15.0, `--warmup 3 --iters 15`,
 * median of 7 passes of commit 3489b7f (workload SHA256 eb23edec1cbe2d991e7ade247bf8b7e690dabd5842f2ce9e0a2c281182754fdf):
 *   db.crud=6.037  service.snapshot=6.568  service.lifecycle=6.903  service.status=10.670
 *   server.control=33.567  pty.output=2.274  pty.screen=30.063  input.writer=2.157
 *   ansi.text=3.835  session.capture=3.224  model.discovery=1.407  handoff.recovery=9.026
 *
 * Covered kernel paths (equal weight 1/12):
 *   1. db.crud            File-backed SQLite WAL CRUD: getNode, listNodes, getNodeByName,
 *                         updateNode, insertMessage, listMessages, getRecoverySettings.
 *   2. service.snapshot   StudioService.snapshot() full hydration over 240 nodes / 12 tasks /
 *                         8 projects / presets in steady state.
 *   3. service.lifecycle  createTask -> recruit x6 -> renameNode -> moveNode x3 -> status ->
 *                         deleteNode(recursive) -> deleteTask (pty.start/stop stubbed; measures
 *                         kernel DB transactions, static model lookup, manifest & workspace IO).
 *   4. service.status     status() + resolveTargets() + peek() on a 75-node task with real
 *                         on-disk terminal logs.
 *   5. server.control     Real loopback HTTP RPCs (master + node bearer tokens) + WS broadcast
 *                         fan-out (terminal + nodes events) to master and scoped node clients.
 *   6. pty.output         PtyManager output pipeline on a live headless terminal: queueHeadlessWrite,
 *                         appendBufferChunk (256KB ring trimming), offsets, queueTerminalEmit,
 *                         queueLogWrite + flushPendingLogs, getHistory / getBufferTail.
 *   7. pty.screen         PtyManager.evaluateScreenStatus (active + quiet) across busy / idle /
 *                         permission / trust TUI viewports, plus getSnapshotAsync (xterm serialize).
 *   8. input.writer       input-writer + shared/terminal: detectInteractivePrompt, isAgentBusyScreen,
 *                         isPromptReady, encodeTerminalKeySteps, stripTerminalInputControls, key seqs.
 *   9. ansi.text          stripAnsi, stripTerminalQueries, renderCarriageReturns,
 *                         summarizeTerminalTail, sliceSafeUtf8Tail, trimRingBuffer on ~160KB ANSI logs.
 *  10. session.capture    startSessionCapture initial snapshot + flushNow probes (stdout scan,
 *                         glob discovery, transcript tail model extraction) for Claude & Codex,
 *                         plus locateSessionTranscripts.
 *  11. model.discovery    detectStaticNodeModel + discoverPresetModels across all 7 built-in CLIs
 *                         against an isolated fixture HOME with real JSON/TOML config files.
 *  12. handoff.recovery   validateHandoffRequest, extractTranscriptDigest (~1.2MB JSONL),
 *                         createHandoffArtifact, buildHandoffPrompt, and RecoveryManager.getStatus()
 *                         + recovery entry updates over 120 entries.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

if (process.features?.typescript !== 'transform') {
  const self = fileURLToPath(import.meta.url)
  const child = spawnSync(
    process.execPath,
    ['--no-warnings', '--experimental-transform-types', self, ...process.argv.slice(2)],
    { stdio: 'inherit' }
  )
  process.exit(child.status ?? 1)
}

const require = createRequire(import.meta.url)
const { WebSocket } = require('ws')
const { Terminal: HeadlessTerminal } = require('@xterm/headless')
const { SerializeAddon } = require('@xterm/addon-serialize')

const parseArgs = (argv) => {
  const out = { warmup: 3, iters: 11, out: '', baseline: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const val = argv[i + 1]
    if (key === '--warmup') {
      out.warmup = Math.max(1, Number(val))
      i += 1
    } else if (key === '--iters') {
      out.iters = Math.max(3, Number(val))
      i += 1
    } else if (key === '--out') {
      out.out = val
      i += 1
    } else if (key === '--baseline') {
      out.baseline = val
      i += 1
    }
  }
  return out
}

const args = parseArgs(process.argv.slice(2))

const tmpRoot = mkdtempSync(join(tmpdir(), 'as-kernel-bench-'))
const fixtureHome = join(tmpRoot, 'home')
const workspaceRoot = join(tmpRoot, 'workspace')
mkdirSync(fixtureHome, { recursive: true })
mkdirSync(workspaceRoot, { recursive: true })

process.env.HOME = fixtureHome
process.env.USERPROFILE = fixtureHome
process.env.AGENT_STUDIO_HOME = join(fixtureHome, '.agent-studio')
for (const key of [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_MODEL',
  'CODEX_MODEL',
  'OPENAI_MODEL',
  'GEMINI_MODEL',
  'QWEN_MODEL',
  'KIMI_MODEL',
  'OPENCODE_MODEL',
  'OPENCODE_CONFIG',
  'ANTIGRAVITY_MODEL',
]) {
  delete process.env[key]
}

const { StudioDb, shortNodeId } = await import('../src/kernel/db.ts')
const { PtyManager } = await import('../src/kernel/pty-manager.ts')
const { StudioService } = await import('../src/kernel/service.ts')
const { startControlServer } = await import('../src/kernel/server.ts')
const { RecoveryManager } = await import('../src/kernel/recovery.ts')
const { detectInteractivePrompt, encodeTerminalKeySteps, isAgentBusyScreen, isPromptReady } =
  await import('../src/kernel/input-writer.ts')
const {
  isCtrlXSeq,
  isKernelAnsweredTerminalReply,
  isKittyKeyReleaseSeq,
  isSubmitEnterSeq,
  stripTerminalInputControls,
} = await import('../src/shared/terminal.ts')
const { PUBLIC_CLI_CAPABILITIES } = await import('../src/shared/presets.ts')
const {
  renderCarriageReturns,
  sliceSafeUtf8Tail,
  stripAnsi,
  stripTerminalQueries,
  summarizeTerminalTail,
  trimRingBuffer,
} = await import('../src/kernel/ansi.ts')
const { extractTranscriptModel, locateSessionTranscripts, startSessionCapture } = await import(
  '../src/kernel/session-capture.ts'
)
const { detectStaticNodeModel, discoverPresetModels } = await import(
  '../src/kernel/model-discovery.ts'
)
const {
  buildHandoffPrompt,
  createHandoffArtifact,
  extractTranscriptDigest,
  validateHandoffRequest,
} = await import('../src/kernel/handoff.ts')

const assertBench = (cond, msg) => {
  if (!cond) throw new Error(`Benchmark sanity check failed: ${msg}`)
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

// ---------------------------------------------------------------------------
// Deterministic fixtures (terminal output, TUI screens, CLI homes, transcripts)
// ---------------------------------------------------------------------------

const makeAnsiChunk = (index) => {
  const n = String(index).padStart(5, '0')
  return [
    `\x1b[2K\r\x1b[38;5;245m[${n}]\x1b[0m \x1b[1;32m✓\x1b[0m Compiled module src/kernel/chunk-${index % 40}.ts (${120 + (index % 80)}ms)`,
    `\x1b[36m│\x1b[0m Processing batch ${index} / 500 — 内核性能基准测试输出样例 with unicode ✓ ⠋`,
    `\rProgress ${index % 100}% [${'#'.repeat(index % 20).padEnd(20, ' ')}] ${index * 37} bytes/s`,
    `\x1b[33mwarning:\x1b[0m deprecated option --old-flag=${index} at line ${index * 3}\r\n`,
  ].join('\r\n')
}

const streamChunks = Array.from({ length: 420 }, (_, i) => makeAnsiChunk(i))
const ansiLog = Array.from({ length: 650 }, (_, i) => makeAnsiChunk(i)).join('')
const ansiLogBuffer = Buffer.from(ansiLog, 'utf8')

const SCREENS = {
  claudeIdle: [
    '\x1b[2m────────────────────────────────────────────────────────────────────────\x1b[0m',
    '✻ Churned for 42s (thought for 8s)',
    '',
    '  Implemented the parser and ran the test suite; all 25 files passed.',
    '',
    '╭────────────────────────────────────────────────────────────────────────╮',
    '│ ❯                                                                    │',
    '╰────────────────────────────────────────────────────────────────────────╯',
    '  ⏵⏵ accept edits on (shift+tab to cycle)',
  ].join('\r\n'),
  busy: [
    '✻ Thinking… (12s · ↓ 2.4k tokens · thought for 3s)',
    '⠋ Compiling workspace crates (142/580)',
    'esc to interrupt',
  ].join('\r\n'),
  permission: [
    '╭────────────────────────────────────────────────────────────────────────╮',
    '│ Bash command                                                         │',
    '│   pnpm test                                                          │',
    '│ Do you want to proceed?                                              │',
    '│ ❯ 1. Yes                                                             │',
    "│   2. Yes, and don't ask again for pnpm test commands                 │",
    '│   3. No, and tell Claude what to do differently (esc)                │',
    '╰────────────────────────────────────────────────────────────────────────╯',
  ].join('\r\n'),
  trust: [
    'Do you trust the files in this folder?',
    '/workspace/demo',
    '❯ 1. Yes, proceed',
    '  2. No, exit',
    'Enter to confirm · Esc to cancel',
  ].join('\r\n'),
  codexIdle: [
    '• Ran pnpm test:ci',
    '└ 25 test files passed',
    '',
    '› Write tests for @filename',
    '  gpt-5-codex · 100% context left · ? for shortcuts',
  ].join('\r\n'),
  plainShell: Array.from(
    { length: 28 },
    (_, i) => `line ${i}: build output compiling target release --verbose --all-features ${i * 7}`
  ).join('\r\n'),
}

const makeClaudeLine = (sessionId, idx, kind) => {
  const base = {
    cwd: workspaceRoot,
    sessionId,
    version: '2.1.0',
    uuid: `${String(idx).padStart(8, '0')}-1111-4222-8333-444444444444`,
    parentUuid: idx > 0 ? `${String(idx - 1).padStart(8, '0')}-1111-4222-8333-444444444444` : null,
    timestamp: new Date(1765000000000 + idx * 1000).toISOString(),
  }
  if (kind === 'user') {
    return JSON.stringify({
      ...base,
      type: 'user',
      message: {
        role: 'user',
        content: `Please inspect module ${idx} and summarize the hot path.`,
      },
    })
  }
  return JSON.stringify({
    ...base,
    type: 'assistant',
    message: {
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [
        {
          type: 'text',
          text: `Inspected module ${idx}: the main cost is repeated statement preparation and ANSI normalization across ${idx * 13} rows.`,
        },
      ],
    },
  })
}

const claudeSlug = workspaceRoot.replace(/[^a-zA-Z0-9]/g, '-')
const claudeDir = join(fixtureHome, '.claude', 'projects', claudeSlug)
const codexDir = join(fixtureHome, '.codex', 'sessions', '2026', '12', '11')
mkdirSync(claudeDir, { recursive: true })
mkdirSync(codexDir, { recursive: true })
mkdirSync(join(fixtureHome, '.gemini'), { recursive: true })
mkdirSync(join(fixtureHome, '.config', 'opencode'), { recursive: true })
mkdirSync(join(fixtureHome, '.kimi-code'), { recursive: true })
mkdirSync(join(fixtureHome, '.qwen'), { recursive: true })

writeFileSync(
  join(fixtureHome, '.claude', 'settings.json'),
  JSON.stringify({ model: 'claude-sonnet-4-5', env: { ANTHROPIC_MODEL: 'claude-sonnet-4-5' } })
)
writeFileSync(
  join(fixtureHome, '.codex', 'config.toml'),
  'model = "gpt-5-codex"\nmodel_reasoning_effort = "medium"\n'
)
writeFileSync(
  join(fixtureHome, '.gemini', 'settings.json'),
  JSON.stringify({ model: { name: 'gemini-2.5-pro' } })
)
writeFileSync(
  join(fixtureHome, '.config', 'opencode', 'opencode.json'),
  JSON.stringify({ model: 'anthropic/claude-sonnet-4-5' })
)

const claudeSessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
for (let i = 0; i < 36; i += 1) {
  const sid = i === 0 ? claudeSessionId : randomUUID()
  const lines = []
  for (let j = 0; j < 30; j += 1)
    lines.push(makeClaudeLine(sid, j, j % 2 === 0 ? 'user' : 'assistant'))
  const file = join(claudeDir, `${sid}.jsonl`)
  writeFileSync(file, `${lines.join('\n')}\n`)
}
const boundClaudeFile = join(claudeDir, `${claudeSessionId}.jsonl`)

const codexSessionId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff'
for (let i = 0; i < 24; i += 1) {
  const sid = i === 0 ? codexSessionId : randomUUID()
  const lines = [
    JSON.stringify({
      timestamp: new Date(1765000000000 + i * 5000).toISOString(),
      type: 'session_meta',
      payload: {
        id: sid,
        timestamp: new Date(1765000000000 + i * 5000).toISOString(),
        cwd: workspaceRoot,
        originator: 'codex_cli_rs',
      },
    }),
    ...Array.from({ length: 20 }, (_, j) =>
      JSON.stringify({
        timestamp: new Date(1765000001000 + i * 5000 + j * 100).toISOString(),
        type: 'response_item',
        payload: {
          type: 'message',
          role: j % 2 === 0 ? 'user' : 'assistant',
          content: [{ type: 'text', text: `codex turn ${j} for session ${i}` }],
        },
      })
    ),
    JSON.stringify({
      timestamp: new Date(1765000004000 + i * 5000).toISOString(),
      type: 'turn_context',
      payload: { cwd: workspaceRoot, model: 'gpt-5-codex' },
    }),
  ]
  writeFileSync(
    join(codexDir, `rollout-2026-12-11T10-00-${String(i).padStart(2, '0')}-${sid}.jsonl`),
    `${lines.join('\n')}\n`
  )
}

const handoffTranscript = join(tmpRoot, 'handoff-source.jsonl')
writeFileSync(
  handoffTranscript,
  `${Array.from({ length: 400 }, (_, j) =>
    makeClaudeLine('cccccccc-dddd-4eee-8fff-000000000000', j, j % 2 === 0 ? 'user' : 'assistant')
  ).join('\n')}\n`
)
const handoffTerminal = Array.from({ length: 350 }, (_, i) => makeAnsiChunk(i)).join('')

// ---------------------------------------------------------------------------
// Seed SQLite database, service, recovery, control server, and live PTY entry
// ---------------------------------------------------------------------------

const db = new StudioDb(join(tmpRoot, 'db', 'studio.sqlite'))
for (let i = 0; i < 5; i += 1) {
  db.upsertPreset({
    id: `custom-${i}`,
    base_preset_id: i % 2 === 0 ? 'claude' : 'codex',
    display_name: `Custom ${i}`,
    command: i % 2 === 0 ? 'claude' : 'codex',
    args: [`--profile-${i}`],
    env: { BENCH_PROFILE: String(i) },
  })
}

const projects = []
const tasks = []
const allNodes = []
const brands = ['claude', 'codex', 'gemini', 'kimi', 'agy', 'opencode', 'qwen']
for (let p = 0; p < 8; p += 1) {
  const pRoot = join(workspaceRoot, `proj-${p}`)
  mkdirSync(pRoot, { recursive: true })
  projects.push(db.createProject({ name: `Project ${p}`, root_dir: pRoot }))
}

for (let t = 0; t < 12; t += 1) {
  const project = projects[t % projects.length]
  const taskId = randomUUID()
  const rootId = shortNodeId()
  const now = Date.now()
  const presetId = brands[t % brands.length]
  const rootNode = {
    id: rootId,
    task_id: taskId,
    parent_id: null,
    name: 'boss',
    role: 'leader',
    emoji: null,
    preset_id: presetId,
    model: null,
    detected_model: null,
    detected_model_source: null,
    mode: 'auto',
    startup_command: null,
    cwd: project.root_dir,
    status: 'stopped',
    session_id: randomUUID(),
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  }
  const task = {
    id: taskId,
    project_id: project.id,
    name: `task-${t}`,
    root_node_id: rootId,
    created_at: now,
    updated_at: now,
  }
  db.insertTaskWithRoot(task, rootNode, randomUUID())
  tasks.push(task)
  allNodes.push(rootNode)

  // 10 tasks x 15 nodes + 2 tasks x 75 nodes = 240 nodes total.
  const extra = t < 2 ? 74 : 14
  const parents = [rootNode]
  for (let k = 0; k < extra; k += 1) {
    const parent = k < 4 ? rootNode : parents[1 + (k % Math.min(8, parents.length - 1))]
    const created = db.createNode({
      task_id: taskId,
      parent_id: parent.id,
      name: `worker-${t}-${k}`,
      role: 'worker',
      emoji: null,
      preset_id: brands[(t + k) % brands.length],
      model: k % 3 === 0 ? 'explicit-model' : null,
      detected_model: null,
      detected_model_source: null,
      mode: 'auto',
      startup_command: null,
      cwd: project.root_dir,
      status: 'stopped',
      session_id: randomUUID(),
      last_active_at: now,
      exit_code: null,
    })
    parents.push(created.node)
    allNodes.push(created.node)
  }
}

const nodeTokens = new Map()
for (const n of allNodes) nodeTokens.set(n.id, db.getNodeAuthToken(n.id))

const bigTask = tasks[0]
const bigTaskNodes = db.listNodes(bigTask.id)
const bigLogDir = join(projects[0].root_dir, '.agent-studio', 'tasks', bigTask.id, 'logs')
mkdirSync(bigLogDir, { recursive: true })
for (const n of bigTaskNodes) {
  writeFileSync(join(bigLogDir, `${n.id}.log`), ansiLog.slice(-48000))
}

const recoveryEntries = allNodes.slice(0, 120).map((n, idx) => ({
  node_id: n.id,
  task_id: n.task_id,
  project_id: tasks.find((t) => t.id === n.task_id).project_id,
  node_name: n.name,
  source: idx % 2 === 0 ? 'shutdown' : 'crash',
  was_status: idx % 3 === 0 ? 'running' : 'idle',
  needs_continue: idx % 3 === 0,
  had_interaction: false,
  session_id: n.session_id,
  priority: n.role === 'leader' ? 2 : 1,
  state: ['restored', 'pending', 'failed', 'continued', 'skipped'][idx % 5],
  error: null,
  captured_at: Date.now() - idx * 100,
  continued_at: null,
  updated_at: Date.now(),
}))
db.replaceRecoveryEntries(recoveryEntries)

const noop = () => {}
const benchPty = new PtyManager(db, { onTerminal: noop, onNodesChanged: noop }, () => ({}))
const servicePty = new PtyManager(db, { onTerminal: noop, onNodesChanged: noop }, () => ({}))
servicePty.start = async () => {}
servicePty.stop = async () => {}
servicePty.isLive = () => false

const service = new StudioService(db, servicePty, {
  projects: noop,
  tasks: noop,
  nodes: noop,
  presets: noop,
})
const recovery = new RecoveryManager(db, servicePty, noop)
// Warm staticModelProbed once so snapshot() measures steady-state hydration.
service.snapshot()

const masterToken = 'bench-master-token-not-a-secret'
const server = await startControlServer({ service, masterToken, port: 0 })

const openWs = (token, subscribe) =>
  new Promise((resolveWs, rejectWs) => {
    const url = `${server.url.replace('http://', 'ws://')}/ws?token=${encodeURIComponent(token)}${subscribe ? `&subscribe=${encodeURIComponent(subscribe)}` : ''}`
    const ws = new WebSocket(url)
    ws.received = 0
    ws.on('message', () => {
      ws.received += 1
    })
    ws.once('open', () => resolveWs(ws))
    ws.once('error', rejectWs)
  })

const wsClients = [await openWs(masterToken, '')]
for (const n of bigTaskNodes.slice(0, 8)) wsClients.push(await openWs(nodeTokens.get(n.id), ''))

const rpc = async (method, body, token) => {
  const res = await fetch(`${server.url}/rpc/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  assertBench(res.status === 200 && json.ok, `RPC ${method} failed: ${json.error ?? res.status}`)
  return json.data
}

// Build a real LiveNode entry backed by @xterm/headless for PtyManager hot paths.
const liveNode = bigTaskNodes[1]
const liveNodeCaps = PUBLIC_CLI_CAPABILITIES.claude
const headless = new HeadlessTerminal({
  cols: 120,
  rows: 32,
  scrollback: 5000,
  allowProposedApi: true,
})
const serialize = new SerializeAddon()
headless.loadAddon(serialize)
const liveEntry = {
  nodeId: liveNode.id,
  taskId: liveNode.task_id,
  proc: { pid: process.pid, write: noop, resize: noop, kill: noop },
  writer: null,
  capabilities: liveNodeCaps,
  cols: 120,
  rows: 32,
  headless,
  serialize,
  sgrMouse: false,
  sgrPixelsMouse: false,
  cursorVisible: true,
  kittyFlags: 0,
  kittyMainFlags: 0,
  kittyAltFlags: 0,
  kittyStackMain: [],
  kittyStackAlt: [],
  emittedReset: true,
  pendingSnapshots: new Set(),
  status: 'running',
  bufferChunks: [],
  bufferChars: 0,
  totalChars: 0,
  terminalChunks: [],
  terminalChars: 0,
  terminalFlushTimer: null,
  headlessChunks: [],
  headlessChars: 0,
  headlessTimer: null,
  logPath: join(bigLogDir, `${liveNode.id}.log`),
  logChunks: [],
  logBytes: 0,
  logTimer: null,
  logWriting: false,
  logDirty: false,
  userStopped: false,
  disposed: false,
  exitCode: null,
  exitPromise: Promise.resolve(),
  resolveExit: noop,
  stopPromise: null,
  quietTimer: null,
  activeCheckTimer: null,
  activeOutputChars: 0,
  lastResizeAt: 0,
  lastSubmitAt: 0,
  abortCapture: new AbortController(),
  sessionCapture: null,
  startedAt: Date.now(),
  boundSessionId: null,
  boundAt: 0,
  hasCapturedSessionSinceStart: true,
  lastSessionSignalAt: 0,
  pendingSwitchAt: 0,
  lastPromptSubmitAt: 0,
  expectedInitialSessionId: null,
  recentPrompts: [],
  promptDraft: '',
  sessionFlushTimer: null,
  promptProbeTimer: null,
  draftSlashCommand: false,
  lastStatusWrite: Date.now(),
  userDraftChars: 0,
  userTyping: false,
  userComposing: false,
  lastUserKeyAt: 0,
  pendingCtrlXAt: 0,
  userInputSeq: 0,
  userIdleTimer: null,
  flushTimer: null,
  flushingDeferred: false,
  deferredPrompts: [],
  lastInteractionKey: null,
  activeInteraction: null,
}
benchPty.liveNodes.set(liveNode.id, liveEntry)

const resetLiveEntry = () => {
  liveEntry.bufferChunks = []
  liveEntry.bufferChars = 0
  liveEntry.totalCharOffset = 0
  liveEntry.terminalChunks = []
  liveEntry.terminalChars = 0
  liveEntry.headlessChunks = []
  liveEntry.headlessChars = 0
  liveEntry.logChunks = []
  liveEntry.logBytes = 0
  liveEntry.activeOutputChars = 0
  liveEntry.lastStatusWrite = Date.now()
}

const evalScreen = (screenText, mode) =>
  new Promise((resolveEval) => {
    headless.write(`\x1b[2J\x1b[H${screenText}`, () => {
      benchPty.readiness.evaluateScreenStatus(liveNode.id, liveEntry, mode)
      headless.write('', () => resolveEval())
    })
  })

const stdoutFeed = Array.from({ length: 160 }, (_, i) => `${makeAnsiChunk(i)}\n`).join('')

const keyChords = [
  'enter',
  'escape',
  'tab',
  'shift+tab',
  'up',
  'down',
  'left',
  'right',
  'ctrl+c',
  'ctrl+d',
  'ctrl+u',
  'ctrl+x',
  'alt+enter',
  'ctrl+enter',
  'backspace',
  'delete',
  'pageup',
  'pagedown',
  'home',
  'end',
]
const keySeqSamples = [
  '\r',
  '\x1b[13;1u',
  '\x1b[27;5;13~',
  '\x18',
  '\x1b[120;5u',
  '\x1b[97;5:3u',
  '\x1b[?1;2c',
  '\x1b[12;4R',
  'plain typed text with \x1b[31mcolor\x1b[0m and \u0007 bell\r\n',
]

// ---------------------------------------------------------------------------
// Benchmark definitions
// ---------------------------------------------------------------------------

const benches = [
  {
    id: 'db.crud',
    run: () => {
      let acc = 0
      for (let i = 0; i < 120; i += 1) {
        const n = db.getNode(allNodes[(i * 2) % allNodes.length].id)
        acc += n.name.length
      }
      for (const t of tasks) acc += db.listNodes(t.id).length
      for (let i = 0; i < 60; i += 1) {
        const n = bigTaskNodes[i % bigTaskNodes.length]
        acc += db.getNodeByName(bigTask.id, n.name).id.length
      }
      for (let i = 0; i < 40; i += 1) {
        const n = bigTaskNodes[i % bigTaskNodes.length]
        db.updateNode(n.id, { status: i % 2 === 0 ? 'idle' : 'running', unread_count: undefined })
        acc += 1
      }
      const ids = []
      for (let i = 0; i < 20; i += 1) {
        const msg = db.insertMessage({
          task_id: bigTask.id,
          from_node_id: bigTask.root_node_id,
          to_node_id: bigTaskNodes[i].id,
          kind: 'send',
          body: `Benchmark message ${i}: please review the latest changes.`,
        })
        ids.push(msg.id)
      }
      for (let i = 0; i < 10; i += 1) acc += db.listMessages(bigTask.id, bigTaskNodes[i].id).length
      for (let i = 0; i < 10; i += 1)
        acc += db.getRecoverySettings().auto_restore_on_startup ? 1 : 0
      if (ids.length > 0) {
        db.db
          .prepare(`DELETE FROM messages WHERE id IN (${ids.map(() => '?').join(',')})`)
          .run(...ids)
      }
      assertBench(acc > 200, 'db.crud accumulator')
    },
  },
  {
    id: 'service.snapshot',
    run: () => {
      let count = 0
      for (let i = 0; i < 8; i += 1) {
        const snap = service.snapshot()
        count += snap.nodes.length + snap.tasks.length + snap.projects.length + snap.presets.length
      }
      assertBench(count >= 8 * 240, 'service.snapshot node count')
    },
  },
  {
    id: 'service.lifecycle',
    run: async () => {
      const project = projects[3]
      const { task, root } = await service.createTask({
        project_id: project.id,
        name: 'bench-lifecycle',
        preset_id: 'claude',
      })
      const workers = []
      for (let i = 0; i < 6; i += 1) {
        workers.push(
          await service.recruit({
            task_id: task.id,
            parent_id: i < 2 ? root.id : workers[i - 2].id,
            name: `w-${i}`,
            preset_id: brands[i % brands.length],
            start: false,
          })
        )
      }
      service.renameNode(task.id, workers[0].id, 'lead-worker')
      service.moveNode(task.id, workers[5].id, workers[1].id)
      service.moveNode(task.id, workers[4].id, workers[2].id)
      service.moveNode(task.id, workers[3].id, root.id)
      const st = service.status(task.id)
      assertBench(st.length === 7, 'service.lifecycle status count')
      const del = await service.deleteNode(task.id, workers[1].id, { recursive: true })
      assertBench(del.deleted_ids.length >= 2, 'service.lifecycle recursive delete')
      await service.deleteTask(task.id)
    },
  },
  {
    id: 'service.status',
    run: () => {
      let chars = 0
      for (let i = 0; i < 6; i += 1) {
        const list = service.status(bigTask.id)
        chars += list.reduce((sum, item) => sum + item.children_count, 0)
      }
      for (let i = 0; i < 12; i += 1) {
        const target = bigTaskNodes[(i * 5) % bigTaskNodes.length]
        const resolved = service.resolveTargets(bigTask.id, target.name)
        chars += resolved.length
        const peeked = service.peek(bigTask.id, target.name, 40)
        chars += peeked[0].output.length
      }
      assertBench(chars > 1000, 'service.status output')
    },
  },
  {
    id: 'server.control',
    run: async () => {
      const caller = bigTaskNodes[0]
      const callerToken = nodeTokens.get(caller.id)
      for (let i = 0; i < 6; i += 1) {
        await rpc('snapshot', {}, masterToken)
      }
      for (let i = 0; i < 16; i += 1) {
        await rpc(
          'node.status',
          { target: bigTaskNodes[i % bigTaskNodes.length].name },
          callerToken
        )
      }
      for (let i = 0; i < 8; i += 1) {
        await rpc('recovery.status', {}, masterToken)
      }
      const beforeCounts = wsClients.map((ws) => ws.received)
      const taskNodes = db.listNodes(bigTask.id)
      for (let i = 0; i < 40; i += 1) {
        server.broadcast({
          type: 'terminal',
          node_id: bigTaskNodes[i % bigTaskNodes.length].id,
          data: streamChunks[i],
          end_offset: i * 512,
        })
      }
      for (let i = 0; i < 4; i += 1) {
        server.broadcast({ type: 'nodes', task_id: bigTask.id, nodes: taskNodes })
      }
      const deadline = performance.now() + 2000
      while (
        (wsClients[0].received < beforeCounts[0] + 44 ||
          wsClients[1].received <= beforeCounts[1]) &&
        performance.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 1))
      }
      assertBench(wsClients[0].received >= beforeCounts[0] + 44, 'server.control ws delivery')
    },
  },
  {
    id: 'pty.output',
    run: async () => {
      resetLiveEntry()
      for (const chunk of streamChunks) {
        benchPty.screen.queueWrite(liveEntry, chunk)
        benchPty.output.appendBuffer(liveEntry, chunk)
        liveEntry.totalCharOffset += chunk.length
        benchPty.output.offsets.set(liveNode.id, liveEntry.totalCharOffset)
        benchPty.output.queueLogWrite(liveEntry, chunk)
        benchPty.output.queueTerminalEmit(liveEntry, chunk)
      }
      benchPty.screen.flushWrite(liveEntry)
      benchPty.output.flushTerminalEmit(liveEntry)
      await benchPty.flushPendingLogs(liveNode.id)
      const hist = benchPty.getHistory(liveNode)
      const tail = benchPty.output.bufferTail(liveEntry, 16384)
      assertBench(hist.length > 100000 && hist.length <= 262144, 'pty.output ring buffer bound')
      assertBench(tail.length === 16384, 'pty.output tail length')
    },
  },
  {
    id: 'pty.screen',
    run: async () => {
      for (let round = 0; round < 3; round += 1) {
        await evalScreen(SCREENS.busy, 'active')
        await evalScreen(SCREENS.claudeIdle, 'quiet')
        await evalScreen(SCREENS.permission, 'quiet')
        await evalScreen(SCREENS.codexIdle, 'quiet')
      }
      const snap = await benchPty.getSnapshotAsync(liveNode)
      assertBench(snap.serialized && snap.data.length > 0, 'pty.screen snapshot')
    },
  },
  {
    id: 'input.writer',
    run: () => {
      let hits = 0
      const screens = Object.values(SCREENS)
      for (let round = 0; round < 20; round += 1) {
        for (const screen of screens) {
          if (detectInteractivePrompt(screen, { preRendered: true })) hits += 1
          if (isAgentBusyScreen(screen, { preRendered: true })) hits += 1
          if (isPromptReady(screen, liveNodeCaps, { preRendered: true })) hits += 1
        }
      }
      for (let round = 0; round < 4; round += 1) {
        for (const kitty of [0, 1, 15]) {
          hits += encodeTerminalKeySteps(keyChords, kitty === 0, kitty).length
        }
        for (const seq of keySeqSamples) {
          if (isSubmitEnterSeq(seq)) hits += 1
          if (isCtrlXSeq(seq)) hits += 1
          if (isKittyKeyReleaseSeq(seq)) hits += 1
          if (isKernelAnsweredTerminalReply(seq)) hits += 1
          hits += stripTerminalInputControls(seq).length
        }
      }
      assertBench(hits > 100, 'input.writer hits')
    },
  },
  {
    id: 'ansi.text',
    run: () => {
      let len = 0
      len += stripAnsi(ansiLog).length
      len += stripTerminalQueries(ansiLog).length
      len += renderCarriageReturns(ansiLog.slice(-48000)).length
      len += summarizeTerminalTail(ansiLog, { lines: 60, maxBytes: 4096 }).length
      len += summarizeTerminalTail(ansiLog, { lines: 300, maxBytes: 48 * 1024 }).length
      len += sliceSafeUtf8Tail(ansiLogBuffer.subarray(ansiLogBuffer.length - 96000), true).length
      len += trimRingBuffer(ansiLog, 131072).length
      assertBench(len > 200000, 'ansi.text length')
    },
  },
  {
    id: 'session.capture',
    run: () => {
      let detected = 0
      const claudeCap = PUBLIC_CLI_CAPABILITIES.claude
      const h1 = startSessionCapture({
        spec: claudeCap.session_capture,
        brand: 'claude',
        preset: db.getPreset('claude'),
        cwd: workspaceRoot,
        startedAt: Date.now() - 60000,
        initialSessionId: claudeSessionId,
        getOutput: () => stdoutFeed,
        getOutputLength: () => stdoutFeed.length,
        signal: AbortSignal.abort(),
        onCapture: () => {
          detected += 1
        },
        onModelDetected: () => {
          detected += 1
        },
      })
      h1.flushNow()
      h1.flushNow()
      h1.stop()
      const codexCap = PUBLIC_CLI_CAPABILITIES.codex
      const h2 = startSessionCapture({
        spec: codexCap.session_capture,
        brand: 'codex',
        preset: db.getPreset('codex'),
        cwd: workspaceRoot,
        startedAt: Date.now() - 60000,
        initialSessionId: codexSessionId,
        getOutput: () => stdoutFeed,
        getOutputLength: () => stdoutFeed.length,
        signal: AbortSignal.abort(),
        onCapture: () => {
          detected += 1
        },
        onModelDetected: () => {
          detected += 1
        },
      })
      h2.flushNow()
      h2.flushNow()
      h2.stop()
      detected += locateSessionTranscripts({
        brand: 'claude',
        cwd: workspaceRoot,
        sessionId: claudeSessionId,
      }).length
      detected += locateSessionTranscripts({
        brand: 'codex',
        cwd: workspaceRoot,
        sessionId: codexSessionId,
      }).length
      if (extractTranscriptModel(boundClaudeFile, 'claude')) detected += 1
      assertBench(detected >= 4, 'session.capture detection')
    },
  },
  {
    id: 'model.discovery',
    run: () => {
      let count = 0
      const presets = db.listPresets()
      for (const brand of brands) {
        const preset = presets.find((p) => p.id === brand)
        const node = { preset_id: brand, startup_command: null }
        const m = detectStaticNodeModel(db, node, presets)
        if (m) count += 1
        const res = discoverPresetModels(preset, { recentModels: ['claude-sonnet-4-5'] })
        count += res.models.length
      }
      assertBench(count > 10, 'model.discovery count')
    },
  },
  {
    id: 'handoff.recovery',
    run: () => {
      validateHandoffRequest({
        handoff: true,
        previousPresetId: 'claude',
        previousBrand: 'claude',
        previousStartupCommand: null,
        previousSessionId: claudeSessionId,
        previousHasLog: true,
        previousHasMessages: true,
        nextPresetId: 'codex',
        nextBrand: 'codex',
        nextStartupCommand: null,
        nextSessionId: null,
      })
      let threw = false
      try {
        validateHandoffRequest({
          handoff: true,
          previousPresetId: 'claude',
          previousBrand: 'claude',
          previousStartupCommand: null,
          previousSessionId: null,
          previousHasLog: false,
          previousHasMessages: false,
          nextPresetId: 'codex',
          nextBrand: 'codex',
          nextStartupCommand: null,
          nextSessionId: null,
        })
      } catch {
        threw = true
      }
      assertBench(threw, 'handoff.recovery switch validation error')
      const digest = extractTranscriptDigest({
        brand: 'claude',
        transcriptPaths: [handoffTranscript],
        sessionId: 'cccccccc-dddd-4eee-8fff-000000000000',
      })
      assertBench(digest.recentUserPrompts.length > 0, 'handoff.recovery digest prompts')
      const artifact = createHandoffArtifact({
        projectRootDir: projects[0].root_dir,
        taskId: bigTask.id,
        taskName: bigTask.name,
        nodeId: liveNode.id,
        nodeName: liveNode.name,
        nodeRole: 'worker',
        previousCliLabel: 'Claude Code',
        previousBrand: 'claude',
        previousSessionId: claudeSessionId,
        nextCliLabel: 'Codex',
        transcriptPaths: [handoffTranscript],
        terminalRawHistory: handoffTerminal,
        handoffNote: 'Continue kernel performance work',
        recentStudioMessages: [
          { from: 'boss', kind: 'send', body: 'Please finish the optimization pass.' },
        ],
      })
      const prompt = buildHandoffPrompt({
        nodeId: liveNode.id,
        nodeName: liveNode.name,
        nodeRole: 'worker',
        taskName: bigTask.name,
        isTeamTask: true,
        previousCliLabel: 'Claude Code',
        previousBrand: 'claude',
        previousSessionId: claudeSessionId,
        transcriptPaths: [handoffTranscript],
        terminalLogPath: null,
        terminalLogBytes: 0,
        handoffNote: 'Continue kernel performance work',
        handoffFilePath: artifact.handoffFilePath,
        frozenTerminalPath: artifact.frozenTerminalPath,
      })
      assertBench(prompt.length > 50 && existsSync(artifact.handoffFilePath), 'handoff artifact')
      rmSync(artifact.handoffDir, { recursive: true, force: true })

      let total = 0
      for (let i = 0; i < 25; i += 1) total += recovery.getStatus().total
      let nameChars = 0
      for (let i = 0; i < 20; i += 1) {
        const e = recoveryEntries[(i * 6) % recoveryEntries.length]
        nameChars += e.node_name.length
        total += db.getRecoveryEntry(e.node_id).node_name.length
      }
      for (let i = 0; i < 5; i += 1) {
        const e = recoveryEntries[i]
        db.updateRecoveryEntry(e.node_id, { error: i % 2 === 0 ? null : 'retry' })
      }
      assertBench(total === 25 * 120 + nameChars, 'recovery total')
    },
  },
]

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const main = async () => {
  const items = {}
  const order = []
  for (const bench of benches) {
    for (let w = 0; w < args.warmup; w += 1) await bench.run()
    const samples = []
    for (let i = 0; i < args.iters; i += 1) {
      const t0 = performance.now()
      await bench.run()
      samples.push(performance.now() - t0)
    }
    items[bench.id] = {
      medianMs: median(samples),
      minMs: Math.min(...samples),
      maxMs: Math.max(...samples),
      samplesMs: samples,
    }
    order.push(bench.id)
  }

  const medians = Object.fromEntries(order.map((id) => [id, items[id].medianMs]))
  const result = {
    version: 1,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    warmup: args.warmup,
    iters: args.iters,
    order,
    medians,
    items,
  }

  let baseline = null
  if (args.baseline) {
    baseline = JSON.parse(readFileSync(args.baseline, 'utf8'))
  }

  const pad = (s, n) => String(s).padEnd(n)
  const num = (v, d = 3) => v.toFixed(d).padStart(9)
  if (baseline) {
    console.log(
      `${pad('item', 18)} ${'base(ms)'.padStart(9)} ${'curr(ms)'.padStart(9)} ${'min(ms)'.padStart(9)} ${'max(ms)'.padStart(9)}  speedup`
    )
  } else {
    console.log(
      `${pad('item', 18)} ${'median(ms)'.padStart(9)} ${'min(ms)'.padStart(9)} ${'max(ms)'.padStart(9)}`
    )
  }
  let score = 0
  const speedups = {}
  for (const id of order) {
    const it = items[id]
    if (baseline) {
      const base = baseline.medians[id]
      const sp = base / it.medianMs
      speedups[id] = sp
      score += sp / order.length
      console.log(
        `${pad(id, 18)} ${num(base)} ${num(it.medianMs)} ${num(it.minMs)} ${num(it.maxMs)}  ${sp.toFixed(3)}x`
      )
    } else {
      console.log(`${pad(id, 18)} ${num(it.medianMs)} ${num(it.minMs)} ${num(it.maxMs)}`)
    }
  }
  if (baseline) {
    result.score = score
    result.speedups = speedups
    console.log(`SCORE=${score.toFixed(4)}`)
  }

  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true })
    writeFileSync(args.out, `${JSON.stringify(result, null, 2)}\n`)
  }
}

try {
  await main()
} finally {
  for (const ws of wsClients) {
    try {
      ws.terminate()
    } catch {}
  }
  await server.close().catch(() => {})
  benchPty.liveNodes.delete(liveNode.id)
  try {
    headless.dispose()
  } catch {}
  db.close()
  rmSync(tmpRoot, { recursive: true, force: true })
}
