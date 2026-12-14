import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const name = process.env.AGENT_STUDIO_NAME || 'anon'
const nodeId = process.env.AGENT_STUDIO_NODE_ID || ''
const argv = process.argv.slice(2)
const argValue = (flag) => {
  const idx = argv.indexOf(flag)
  if (idx >= 0) return argv[idx + 1] ?? null
  return argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1) ?? null
}
const resumeArg = argValue('--resume')
const sessionIdArg = argValue('--session-id')
const logDir = process.env.FAKE_RECOVERY_LOG_DIR || ''

const parseJsonEnv = (key) => {
  try {
    return JSON.parse(process.env[key] || '{}')
  } catch {
    return {}
  }
}

const logEvent = (event, extra = {}) => {
  if (!logDir) return
  try {
    mkdirSync(logDir, { recursive: true })
    appendFileSync(
      join(logDir, 'events.jsonl'),
      `${JSON.stringify({ at: Date.now(), event, name, node_id: nodeId, pid: process.pid, ...extra })}\n`
    )
  } catch {}
}

const transcriptDir = () => {
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (!configDir) return null
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-')
  const dir = join(configDir, 'projects', slug)
  mkdirSync(dir, { recursive: true })
  return dir
}

const appendEntry = (id, obj) => {
  const dir = transcriptDir()
  if (!dir) return
  appendFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify(obj)}\n`)
}

let sessionId = resumeArg || sessionIdArg || randomUUID()
let materialized = false

const writeTranscript = (promptText) => {
  const dir = transcriptDir()
  if (!dir) return
  if (!materialized && resumeArg) {
    // Real Claude --resume forks lazily on the first submitted prompt, not while sitting idle.
    const prevFile = join(dir, `${resumeArg}.jsonl`)
    const nextId = randomUUID()
    if (existsSync(prevFile)) {
      const history = readFileSync(prevFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.stringify({ ...JSON.parse(line), sessionId: nextId })
          } catch {
            return line
          }
        })
        .join('\n')
      writeFileSync(join(dir, `${nextId}.jsonl`), `${history}\n`)
    }
    sessionId = nextId
  }
  materialized = true
  appendEntry(sessionId, {
    sessionId,
    cwd: process.cwd(),
    type: 'user',
    isSidechain: false,
    uuid: randomUUID(),
    parentUuid: null,
    message: { role: 'user', content: promptText },
  })
}

logEvent('spawn', { argv, resume_id: resumeArg, session_id_arg: sessionIdArg })
console.log(`RESUME_ARG[${name}]=${resumeArg ?? '<none>'}`)
console.log(`SESSION_ID_ARG[${name}]=${sessionIdArg ?? '<none>'}`)

if (!resumeArg) {
  materialized = true
  appendEntry(sessionId, { sessionId, type: 'mode', mode: 'normal' })
}

const readyDelays = parseJsonEnv('FAKE_RECOVERY_READY_DELAYS')
const readyDelayMs = Number(readyDelays[name] ?? process.env.FAKE_RECOVERY_READY_DELAY_MS ?? 0)
if (readyDelayMs > 0) {
  await new Promise((resolve) => setTimeout(resolve, readyDelayMs))
}

process.stdout.write(`SESSION_READY[${name}] ${sessionId}\n❯ `)
logEvent('ready', { session_id: sessionId, resume_id: resumeArg })

const rl = createInterface({ input: process.stdin, terminal: false })
const unwrapBracketedPaste = (line) => {
  const start = line.indexOf('\u001b[200~')
  const end = line.indexOf('\u001b[201~', start + 6)
  if (start < 0 || end < 0) return null
  return line.slice(start + 6, end)
}

rl.on('line', (line) => {
  const pasted = unwrapBracketedPaste(line)
  if (pasted !== null) process.stdout.write(`${pasted}\r\n`)
  const cmd = (pasted ?? line).trim()
  if (cmd === 'BUSY') {
    process.stdout.write('⠋ Working on task...\n')
    logEvent('busy')
    return
  }
  if (cmd.startsWith('PING ')) {
    process.stdout.write(`PONG[${name}] ${cmd.slice(5)}\n❯ `)
    return
  }
  if (cmd === 'EXIT0') {
    process.exit(0)
  }
  writeTranscript(cmd)
  if (cmd === 'continue') {
    process.stdout.write(`CONTINUED[${name}] ${sessionId}\n❯ `)
    logEvent('continue', { session_id: sessionId })
    return
  }
  process.stdout.write(`ACK[${name}] ${cmd}\n❯ `)
  logEvent('prompt', { session_id: sessionId, text: cmd })
})
