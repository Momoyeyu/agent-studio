import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const name = process.env.AGENT_STUDIO_NAME || 'anon'
const transcriptOff = Boolean(process.env.CLAUDE_CODE_CHILD_SESSION)
const argv = process.argv.slice(2)
const resumeIdx = argv.indexOf('--resume')
const resumeArg = resumeIdx >= 0 ? (argv[resumeIdx + 1] ?? null) : null
const sessionIdIdx = argv.indexOf('--session-id')
const sessionIdArg =
  sessionIdIdx >= 0
    ? (argv[sessionIdIdx + 1] ?? null)
    : (argv.find((a) => a.startsWith('--session-id='))?.slice('--session-id='.length) ?? null)
const lazyWrite = process.env.FAKE_SESSION_LAZY_WRITE === '1'
// Real Claude stamps every user/assistant record; opt in so timeline tests can order entries.
const stampEntries = process.env.FAKE_SESSION_TIMESTAMPS === '1'
const realisticClear = process.env.FAKE_SESSION_REALISTIC_CLEAR === '1'
const fixedMtimeMs = Number(process.env.FAKE_SESSION_FIXED_MTIME_MS || 0)

const parseJsonEnv = (key) => {
  try {
    return JSON.parse(process.env[key] || '{}')
  } catch {
    return {}
  }
}
const writeDelays = parseJsonEnv('FAKE_SESSION_WRITE_DELAYS')
const promptDelays = parseJsonEnv('FAKE_SESSION_PROMPT_DELAYS')
const roundDelays = parseJsonEnv('FAKE_SESSION_ROUND_DELAYS')
const barrierDir = process.env.FAKE_SESSION_PROMPT_BARRIER_DIR || ''
const barrierSize = Number(process.env.FAKE_SESSION_PROMPT_BARRIER_SIZE || 0)
let barrierRound = 0
let currentRound = 0

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitAtPromptBarrier = async () => {
  currentRound += 1
  if (!barrierDir || barrierSize <= 0) return
  barrierRound += 1
  const roundDir = join(barrierDir, `round-${barrierRound}`)
  try {
    mkdirSync(roundDir, { recursive: true })
    writeFileSync(join(roundDir, `${name}.arrived`), String(Date.now()))
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const arrived = readdirSync(roundDir).filter((f) => f.endsWith('.arrived')).length
      if (arrived >= barrierSize) return
      await sleep(10)
    }
  } catch {}
}

const currentDelayMs = () => {
  const perRound = roundDelays[String(currentRound)]?.[name]
  if (perRound !== undefined) return Number(perRound)
  return Number(promptDelays[name] ?? writeDelays[name] ?? 0)
}

const envKeys = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_STARTER_SAVES_NOTHING',
  'CLAUDE_CODE_SKIP_PROMPT_HISTORY',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'NO_COLOR',
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'AGENT_STUDIO_PROJECT_ID',
  'AGENT_STUDIO_PROJECT_DIRS',
  'AGENT_STUDIO_MASTER_TOKEN',
]
console.log(
  `ENV_CHECK[${name}] ${envKeys.map((k) => `${k}=${process.env[k] ?? '<unset>'}`).join(' ')}`
)
console.log(`RESUME_ARG[${name}]=${resumeArg ?? '<none>'}`)
console.log(`SESSION_ID_ARG[${name}]=${sessionIdArg ?? '<none>'}`)
console.log(`CWD_CHECK[${name}]=${process.cwd()}`)

const transcriptDir = () => {
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (!configDir) return null
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-')
  const dir = join(configDir, 'projects', slug)
  mkdirSync(dir, { recursive: true })
  return dir
}

const applyFixedMtime = (file) => {
  let mtimeMs = fixedMtimeMs
  if (barrierDir) {
    try {
      const dynamic = Number(readFileSync(join(barrierDir, 'mtime'), 'utf8').trim())
      if (dynamic > 0) mtimeMs = dynamic
    } catch {}
  }
  if (mtimeMs > 0) {
    utimesSync(file, mtimeMs / 1000, mtimeMs / 1000)
  }
}

const rootById = new Map()
const lastUuidById = new Map()
const materialized = new Set()

const appendLine = (id, obj) => {
  if (transcriptOff) return
  const dir = transcriptDir()
  if (!dir) return
  const file = join(dir, `${id}.jsonl`)
  appendFileSync(file, `${JSON.stringify(obj)}\n`)
  materialized.add(id)
  applyFixedMtime(file)
}

const writeStartHeader = (id) => {
  if (!rootById.has(id)) rootById.set(id, randomUUID())
  appendLine(id, { sessionId: id, type: 'mode', mode: 'normal' })
}

const writeEntry = (id, event, promptText = null) => {
  if (transcriptOff) return
  if (!materialized.has(id)) writeStartHeader(id)
  const prevUuid = lastUuidById.get(id) ?? null
  const uuid = prevUuid ? randomUUID() : (rootById.get(id) ?? randomUUID())
  if (!rootById.has(id)) rootById.set(id, uuid)
  lastUuidById.set(id, uuid)
  appendLine(id, {
    sessionId: id,
    cwd: process.cwd(),
    type: 'user',
    isSidechain: false,
    userType: 'external',
    uuid,
    parentUuid: prevUuid,
    event,
    ...(promptText !== null ? { message: { role: 'user', content: promptText } } : {}),
    ...(stampEntries ? { timestamp: new Date().toISOString() } : {}),
  })
}

const writeRealisticClearTranscript = (id) => {
  if (transcriptOff) return
  // Real Claude /clear starts an unlinked session: mode + snapshot + local-command meta records
  // only, with no parentUuid/logicalParentUuid pointing back to the previous session.
  appendLine(id, { type: 'mode', sessionId: id, mode: 'normal' })
  appendLine(id, {
    type: 'file-history-snapshot',
    sessionId: id,
    snapshot: { workingDirectory: process.cwd(), trackedFileBackups: {} },
  })
  let prevUuid = null
  for (const content of [
    '<local-command-caveat>Caveat: local command output</local-command-caveat>',
    '<command-name>/clear</command-name>\n<command-message>clear</command-message>\n<command-args></command-args>',
    '<local-command-stdout></local-command-stdout>',
  ]) {
    const uuid = randomUUID()
    appendLine(id, {
      type: 'user',
      isMeta: true,
      sessionId: id,
      cwd: process.cwd(),
      uuid,
      parentUuid: prevUuid,
      message: { role: 'user', content },
    })
    prevUuid = uuid
  }
}

const forkSession = (prevId, { inPlace = false, isClear = false, explicitId = null } = {}) => {
  if (inPlace && prevId && !transcriptOff) {
    const dir = transcriptDir()
    if (dir && existsSync(join(dir, `${prevId}.jsonl`))) {
      materialized.add(prevId)
      if (!lazyWrite) writeEntry(prevId, 'resumed-in-place')
      return prevId
    }
  }
  const nextId = explicitId || randomUUID()
  if (prevId && !transcriptOff) {
    const dir = transcriptDir()
    const prevFile = dir ? join(dir, `${prevId}.jsonl`) : null
    if (dir && prevFile && existsSync(prevFile)) {
      const history = readFileSync(prevFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            const parsed = JSON.parse(line)
            if (parsed.uuid && parsed.parentUuid === null) rootById.set(nextId, parsed.uuid)
            if (parsed.uuid) lastUuidById.set(nextId, parsed.uuid)
            return JSON.stringify({ ...parsed, sessionId: nextId })
          } catch {
            return line
          }
        })
        .join('\n')
      if (history) {
        const file = join(dir, `${nextId}.jsonl`)
        writeFileSync(file, `${history}\n`)
        materialized.add(nextId)
      }
    }
  }
  if (isClear && realisticClear) {
    writeRealisticClearTranscript(nextId)
  } else if (!lazyWrite) {
    writeEntry(nextId, 'start')
  }
  return nextId
}

if (transcriptOff) {
  console.log('Transcript saving is off - inherited CLAUDE_CODE_CHILD_SESSION marker')
}

const startDelays = parseJsonEnv('FAKE_SESSION_START_DELAYS')
const startDelayMs = Number(startDelays[name] ?? 0)
if (startDelayMs > 0) {
  await sleep(startDelayMs)
}

let sessionId = forkSession(resumeArg, {
  inPlace: Boolean(process.env.FAKE_RESUME_INPLACE),
  explicitId: resumeArg ? null : sessionIdArg,
})
process.stdout.write(`SESSION_READY[${name}] ${sessionId}\n❯ `)

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', async (line) => {
  const cmd = line.trim()
  if (cmd === '/clear' || cmd === 'FORK') {
    await waitAtPromptBarrier()
    const delayMs = currentDelayMs()
    if (delayMs > 0) await sleep(delayMs)
    sessionId = forkSession(null, { isClear: cmd === '/clear' })
    process.stdout.write(`${cmd === '/clear' ? 'CLEARED' : 'FORKED'}[${name}] ${sessionId}\n❯ `)
    return
  }
  if (cmd.startsWith('/resume ')) {
    const target = cmd.slice('/resume '.length).trim()
    sessionId = forkSession(target)
    process.stdout.write(`RESUMED[${name}] ${sessionId}\n❯ `)
    return
  }
  if (cmd === 'EXIT0') {
    process.exit(0)
  }
  await waitAtPromptBarrier()
  const delayMs = currentDelayMs()
  if (delayMs > 0) await sleep(delayMs)
  writeEntry(sessionId, 'message', cmd)
  process.stdout.write(`ACK[${name}] ${cmd}\n❯ `)
})
