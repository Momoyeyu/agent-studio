import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const name = process.env.AGENT_STUDIO_NAME || 'anon'
const argv = process.argv.slice(2)
let resumeArg = null
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  if (arg === '--conversation') resumeArg = argv[i + 1] ?? null
  else if (arg?.startsWith('--conversation=')) resumeArg = arg.slice('--conversation='.length)
}
console.log(`RESUME_ARG[${name}]=${resumeArg ?? '<none>'}`)

const agyRoot = join(process.env.HOME || homedir(), '.gemini', 'antigravity-cli')
const convDir = join(agyRoot, 'conversations')
const cacheDir = join(agyRoot, 'cache')
mkdirSync(convDir, { recursive: true })
mkdirSync(cacheDir, { recursive: true })
const lastConvFile = join(cacheDir, 'last_conversations.json')

const recordConversation = (id, event) => {
  appendFileSync(
    join(convDir, `${id}.db`),
    `${JSON.stringify({ id, cwd: process.cwd(), event })}\n`
  )
  let map = {}
  try {
    if (existsSync(lastConvFile)) map = JSON.parse(readFileSync(lastConvFile, 'utf8'))
  } catch {
    map = {}
  }
  map[process.cwd()] = id
  writeFileSync(lastConvFile, JSON.stringify(map))
}

const PROMPT = '\n> \n? for shortcuts\n'
let sessionId = resumeArg && existsSync(join(convDir, `${resumeArg}.db`)) ? resumeArg : randomUUID()
recordConversation(sessionId, 'start')
process.stdout.write(`AGY_READY[${name}] ${sessionId}${PROMPT}`)

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const cmd = line.trim()
  if (cmd === '/clear') {
    // Real agy /clear does NOT print the new conversation UUID on stdout.
    sessionId = randomUUID()
    recordConversation(sessionId, 'clear')
    process.stdout.write(`CLEARED[${name}]${PROMPT}`)
    return
  }
  if (cmd.startsWith('QUOTE ')) {
    recordConversation(sessionId, 'message')
    process.stdout.write(
      `You can run agy --conversation=${cmd.slice(6).trim()} to resume.${PROMPT}`
    )
    return
  }
  if (cmd === 'EXIT0') {
    process.stdout.write(`\nResume with -c (or command below):\nagy --conversation=${sessionId}\n`)
    process.exit(0)
  }
  recordConversation(sessionId, 'message')
  process.stdout.write(`ACK[${name}] ${cmd}${PROMPT}`)
})
