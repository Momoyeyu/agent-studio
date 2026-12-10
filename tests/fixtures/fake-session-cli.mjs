import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const name = process.env.AGENT_STUDIO_NAME || 'anon'
const transcriptOff = Boolean(process.env.CLAUDE_CODE_CHILD_SESSION)
const argv = process.argv.slice(2)
const resumeIdx = argv.indexOf('--resume')
const resumeArg = resumeIdx >= 0 ? (argv[resumeIdx + 1] ?? null) : null

const envKeys = [
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SSE_PORT',
  'NO_COLOR',
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'AGENT_STUDIO_MASTER_TOKEN',
]
console.log(
  `ENV_CHECK[${name}] ${envKeys.map((k) => `${k}=${process.env[k] ?? '<unset>'}`).join(' ')}`
)
console.log(`RESUME_ARG[${name}]=${resumeArg ?? '<none>'}`)

const transcriptDir = () => {
  const configDir = process.env.CLAUDE_CONFIG_DIR
  if (!configDir) return null
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, '-')
  const dir = join(configDir, 'projects', slug)
  mkdirSync(dir, { recursive: true })
  return dir
}

const writeEntry = (id, event) => {
  if (transcriptOff) return
  const dir = transcriptDir()
  if (!dir) return
  appendFileSync(
    join(dir, `${id}.jsonl`),
    `${JSON.stringify({ sessionId: id, cwd: process.cwd(), event })}\n`
  )
}

const forkSession = (prevId) => {
  const nextId = randomUUID()
  if (prevId && !transcriptOff) {
    const dir = transcriptDir()
    const prevFile = dir ? join(dir, `${prevId}.jsonl`) : null
    if (dir && prevFile && existsSync(prevFile)) {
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
      if (history) writeFileSync(join(dir, `${nextId}.jsonl`), `${history}\n`)
    }
  }
  writeEntry(nextId, 'start')
  return nextId
}

if (transcriptOff) {
  console.log('Transcript saving is off - inherited CLAUDE_CODE_CHILD_SESSION marker')
}

let sessionId = forkSession(resumeArg)
process.stdout.write(`SESSION_READY[${name}] ${sessionId}\n❯ `)

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const cmd = line.trim()
  if (cmd === '/clear' || cmd === 'FORK') {
    sessionId = forkSession(null)
    process.stdout.write(`${cmd === '/clear' ? 'CLEARED' : 'FORKED'}[${name}] ${sessionId}\n❯ `)
    return
  }
  if (cmd === 'EXIT0') {
    process.exit(0)
  }
  writeEntry(sessionId, 'message')
  process.stdout.write(`ACK[${name}] ${cmd}\n❯ `)
})
