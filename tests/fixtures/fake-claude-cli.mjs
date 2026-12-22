import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const name = process.env.AGENT_STUDIO_NAME ?? 'unknown'
const args = process.argv.slice(2)
const flagValue = (flag) => {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}
const sessionId = flagValue('--resume') ?? flagValue('--session-id') ?? randomUUID()
const cwd = process.cwd()
const home = process.env.HOME || homedir()
const transcriptDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
const transcriptPath = join(transcriptDir, `${sessionId}.jsonl`)
const parseJson = (raw, fallback) => {
  try {
    return raw ? JSON.parse(raw) : fallback
  } catch {
    return fallback
  }
}
const skipWrite = parseJson(process.env.FAKE_CLAUDE_SKIP_WRITE, []).includes(name)
const exitDelays = parseJson(process.env.FAKE_CLAUDE_EXIT_DELAYS, {})
let parentUuid = randomUUID()

const appendRecord = (type, content) => {
  if (skipWrite) return
  mkdirSync(transcriptDir, { recursive: true })
  const uuid = randomUUID()
  const record = {
    type,
    cwd,
    sessionId,
    uuid,
    parentUuid,
    timestamp: new Date().toISOString(),
    message: { role: type === 'user' ? 'user' : 'assistant', content },
  }
  parentUuid = uuid
  appendFileSync(transcriptPath, `${JSON.stringify(record)}\n`)
}

if (!skipWrite && (!existsSync(transcriptPath) || !args.includes('--resume'))) {
  appendRecord('user', `TOKEN_${name}`)
}
process.stdout.write(`\r\nFAKE CLAUDE READY ${name} ${sessionId}\r\n❯ `)

let buffer = ''
let exiting = false
const shutdown = () => {
  if (exiting) return
  exiting = true
  appendRecord('assistant', `SHUTDOWN_${name}`)
  const delayMs = Number(exitDelays[name] ?? 0)
  setTimeout(() => process.exit(0), Number.isFinite(delayMs) ? delayMs : 0)
}

process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8')
  if (text.includes('\u0003')) {
    shutdown()
    return
  }
  buffer += text
  let idx = buffer.indexOf('\r')
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1).replace(/^\n/, '')
    if (line === 'WHERE') {
      process.stdout.write(`\r\nFAKE CLAUDE WHERE[${name}] SESSION[${sessionId}] CWD[${cwd}]\r\n❯ `)
    } else if (line) {
      appendRecord(line === 'continue' ? 'assistant' : 'user', line)
      process.stdout.write(
        `\r\nFAKE CLAUDE ECHO[${name}] SESSION[${sessionId}] INPUT[${line}]\r\n❯ `
      )
    }
    idx = buffer.indexOf('\r')
  }
})
