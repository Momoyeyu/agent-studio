// Brand-emulating fake CLI for the 0.9.0 native-controls suites (real PTYs, never a real CLI).
//
// FAKE_NATIVE_BRAND=claude|codex|kimi picks the screen layout and the slash-command wording, which
// mirrors the strings the kernel classifies (src/kernel/native-outcome.ts). Raw-mode keys: typed
// `/` on an empty composer opens a command palette (with a custom `/fixture-hello <word>` row),
// Esc closes it (the `/` stays), Backspace deletes, bracketed pastes land in the composer and
// Enter submits. Every submitted line prints `LINE[<name>]=<JSON>`; `BUSY <ms>` shows a busy turn.
// Pickers: Claude/Codex bare `/model` (↑/↓, Enter, Esc); Kimi `/model [alias]` (↑/↓, ←/→ thinking,
// Enter "saved", Alt+S "session only", Esc). Unknown Kimi commands become a model prompt.
//
// Env switches:
//   FAKE_NATIVE_BRAND          claude (default) | codex | kimi
//   FAKE_NATIVE_LOG            JSON-lines event log: start, ready, input (raw bytes), paste, line,
//                              output, palette_open/close, backspace, idle_esc, double_esc, key,
//                              picker_open/answer, busy_start/end, busy_input, trust_open/key/answered
//   FAKE_NATIVE_SESSION_ONLY=1 Claude `/effort` reports "is session-only (nothing saved)"
//   FAKE_NATIVE_TRUST_DIALOG=1 Kimi starts on "Trust this project?" ("Trust and continue" preselected)
//   CLAUDE_CONFIG_DIR / CODEX_HOME  Claude transcripts / Codex rollouts, so Studio binds and resumes
//                              (`--session-id`/`--resume <id>`, `resume <id>`; resumes are in place)
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ESC = '\u001b'
const BRAND = (process.env.FAKE_NATIVE_BRAND ?? 'claude').toLowerCase()
const NAME = process.env.AGENT_STUDIO_NAME ?? 'anon'
const NODE = process.env.AGENT_STUDIO_NODE_ID ?? null
const LOG = process.env.FAKE_NATIVE_LOG ?? ''
const TRUST = process.env.FAKE_NATIVE_TRUST_DIALOG === '1'
const argv = process.argv.slice(2)
const endOfOptions = argv.indexOf('--')
const options = endOfOptions === -1 ? argv : argv.slice(0, endOfOptions)

const log = (event, data = {}) => {
  if (!LOG) return
  const entry = { t: Date.now(), pid: process.pid, node: NODE, name: NAME, brand: BRAND, event }
  try {
    appendFileSync(LOG, `${JSON.stringify({ ...entry, ...data })}\n`)
  } catch {}
}

const HELP = {
  claude: 'Usage: claude [options] [prompt]\n  --model <model>\n  --effort <level>\n',
  codex:
    'Usage: codex [OPTIONS] [PROMPT]\n       codex resume <SESSION_ID>\n  -m, --model <MODEL>\n',
  kimi: 'Usage: kimi [OPTIONS]\n  -m, --model <alias>\n  -S, --session <id>\n',
}
if (options[0] === '--help' || options[0] === '-h') {
  process.stdout.write(HELP[BRAND] ?? HELP.claude)
  process.exit(0)
}
if (options[0] === '--version') {
  process.stdout.write(`${BRAND} 0.0.0-fake\n`)
  process.exit(0)
}

const VALUE_FLAGS = new Set(['-c', '--config', '-m', '--model', '--effort', '--session-id'])
const optionValue = (...names) => {
  for (let i = 0; i < options.length; i += 1) {
    const arg = options[i] ?? ''
    for (const name of names) {
      if (arg === name) return options[i + 1] ?? null
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
    }
  }
  return null
}
const positionals = options.filter(
  (arg, i) => !arg.startsWith('-') && !VALUE_FLAGS.has(options[i - 1] ?? '')
)

// --- Session records the kernel binds (Claude transcript / Codex rollout) ---------------------

const claudeDir = () => {
  if (!process.env.CLAUDE_CONFIG_DIR) return null
  const dir = join(
    process.env.CLAUDE_CONFIG_DIR,
    'projects',
    process.cwd().replace(/[^a-zA-Z0-9]/g, '-')
  )
  mkdirSync(dir, { recursive: true })
  return dir
}
let lastUuid = null
const claudeEntry = (id, event, text = null) => {
  const dir = claudeDir()
  if (!dir) return
  const file = join(dir, `${id}.jsonl`)
  if (!existsSync(file)) {
    appendFileSync(file, `${JSON.stringify({ sessionId: id, type: 'mode', mode: 'normal' })}\n`)
  }
  const uuid = randomUUID()
  const record = {
    sessionId: id,
    cwd: process.cwd(),
    type: 'user',
    isSidechain: false,
    userType: 'external',
    uuid,
    parentUuid: lastUuid,
    event,
    timestamp: new Date().toISOString(),
    ...(text === null ? {} : { message: { role: 'user', content: text } }),
  }
  lastUuid = uuid
  appendFileSync(file, `${JSON.stringify(record)}\n`)
}

const findRollout = (dir, id) => {
  if (!existsSync(dir)) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = findRollout(full, id)
      if (found) return found
    } else if (entry.name.startsWith('rollout-') && entry.name.includes(id)) return full
  }
  return null
}
let rolloutFile = null
const codexRecord = (record) => {
  if (rolloutFile) appendFileSync(rolloutFile, `${JSON.stringify(record)}\n`)
}
const openRollout = (id, resumed) => {
  const root = process.env.CODEX_HOME ? join(process.env.CODEX_HOME, 'sessions') : null
  if (!root) return
  rolloutFile = resumed ? findRollout(root, id) : null
  if (!rolloutFile) {
    const now = new Date()
    const day = now.toISOString().slice(0, 10).split('-')
    const folder = join(root, ...day)
    mkdirSync(folder, { recursive: true })
    const stamp = now.toISOString().slice(0, 19).replaceAll(':', '-')
    rolloutFile = join(folder, `rollout-${stamp}-${id}.jsonl`)
    const payload = { id, session_id: id, cwd: process.cwd(), originator: 'fake_native_cli' }
    writeFileSync(rolloutFile, '')
    codexRecord({ timestamp: now.toISOString(), type: 'session_meta', payload })
  }
  if (resumed) codexRecord({ type: 'event_msg', payload: { type: 'resumed' } })
}

const startSession = () => {
  if (BRAND === 'claude') {
    const resumed = optionValue('--resume', '-r')
    const id = resumed ?? optionValue('--session-id') ?? randomUUID()
    claudeEntry(id, resumed ? 'resumed-in-place' : 'start')
    return { id, resumed: Boolean(resumed) }
  }
  if (BRAND === 'codex') {
    const at = positionals.indexOf('resume')
    const resumed = at === -1 ? null : (positionals[at + 1] ?? null)
    const id = resumed ?? randomUUID()
    openRollout(id, Boolean(resumed))
    return { id, resumed: Boolean(resumed) }
  }
  return { id: optionValue('--session', '-S'), resumed: Boolean(optionValue('--session', '-S')) }
}

// --- Brand data ------------------------------------------------------------------------------

const PALETTE = {
  claude: [
    ['/model', '<model>', 'Switch the model'],
    ['/effort', '<level>', 'Set the reasoning effort'],
    ['/fast', '[on|off]', 'Toggle the fast tier'],
    ['/fixture-hello', '<word>', 'Say hello (project)'],
  ],
  codex: [
    ['/model', '', 'choose what model and reasoning effort to use'],
    ['/status', '', 'show current session configuration'],
    ['/fast', '', 'toggle the fast service tier'],
    ['/fixture-hello', '<word>', 'Say hello (prompt)'],
  ],
  kimi: [
    ['/model', '[alias]', 'Switch the model and thinking'],
    ['/swarm', 'on|off', 'Turn swarm mode on or off'],
    ['/status', '', 'Show the active model'],
    ['/help', '', 'List the available commands'],
    ['/fixture-hello', '<word>', 'Say hello (custom command)'],
  ],
}
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'auto']
const CODEX_MODELS = ['gpt-fake-1', 'gpt-fake-2']
const KIMI_MODELS = ['k2-turbo', 'k2-pro']
const KIMI_THINKING = ['low', 'medium', 'high', 'max']
const truthy = (value) => /^(?:1|true|yes|on)$/i.test(value ?? '')

const state = {
  mode: TRUST && BRAND === 'kimi' ? 'trust' : 'idle',
  segments: [],
  palette: false,
  picker: null,
  busyTick: 0,
  busyTimer: null,
  lastIdleEscAt: 0,
  trustIndex: 0,
  pasting: false,
  pasteBuffer: '',
  pasteCount: 0,
  model: optionValue('--model', '-m') ?? (BRAND === 'kimi' ? 'k2-turbo' : `${BRAND}-default`),
  effort: optionValue('--effort') ?? 'default',
  swarm: truthy(process.env.KIMI_CODE_SWARM),
}
const transcript = []
const draft = () => state.segments.map((s) => s.text).join('')
const shown = () => state.segments.map((s) => s.shown).join('')

// --- Rendering: transcript on top, the brand's live area at the bottom ------------------------

const rows = () => process.stdout.rows || 32
const cols = () => process.stdout.columns || 120
const dim = (text) => `${ESC}[2m${text}${ESC}[22m`
const visibleWidth = (text) =>
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips SGR sequences
  [...text.replace(/\u001b\[[0-9;]*m/g, '')].reduce(
    (width, ch) => width + (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿]/.test(ch) ? 2 : 1),
    0
  )
const RULE = '─'.repeat(60)
const BOX = 76

const paletteRows = () => {
  const typed = draft().split(' ')[0] ?? '/'
  return (PALETTE[BRAND] ?? PALETTE.claude)
    .filter(([name]) => name.startsWith(typed))
    .map(([name, hint, description], index) => {
      const pad = (text, width) => `${text}${' '.repeat(Math.max(2, width - text.length))}`
      const row = `  ${pad(name, 18)}${hint ? pad(hint, 10) : ''}${description}`
      return index === 0 ? `${ESC}[36m${row}${ESC}[39m` : row
    })
}

const composerLine = () => {
  if (BRAND === 'kimi') return ` │ ${`> ${shown()}`.slice(0, BOX - 2).padEnd(BOX - 2)}│`
  return `${BRAND === 'codex' ? '›' : '❯'} ${shown()}`
}
const composerCol = () => (BRAND === 'kimi' ? 5 + visibleWidth(shown()) : 2 + visibleWidth(shown()))

const kimiStatus = () => [
  ` Never Ask${state.swarm ? ' swarm' : ''}  Fake ${state.model} thinking: high  …/work  v2.10.2-fake`,
  `${' '.repeat(48)}context: 3% (26.8k/1M)`,
]

const pickerLines = () => {
  const { picker } = state
  const marker = (i) => (i === picker.index ? '❯' : ' ')
  if (picker.kind === 'kimi') {
    const option = (model, i) =>
      `  ${marker(i)} ${model.padEnd(10)}${i === picker.index ? ` thinking ◀ ${KIMI_THINKING[picker.level]} ▶` : ''}`
    return [
      '  Select a model',
      ...picker.options.map(option),
      '',
      '  Enter to save · Alt+S session only',
    ]
  }
  const option = (model, i) => ` ${marker(i)} ${i + 1}. ${model}`
  if (picker.kind === 'codex') {
    return [
      '  Select Model and Effort',
      '  Choose what model and reasoning effort to use.',
      '',
      ...picker.options.map(option),
      '',
      '  Press enter to confirm or esc to go back',
    ]
  }
  return [
    ' Select model',
    ' Switch between models. Applies to this session and future sessions.',
    '',
    ...picker.options.map(option),
    '',
    ' Enter to confirm · Esc to exit',
  ]
}

const trustLines = () => [
  ` ${'─'.repeat(cols() - 2)}`,
  '  Trust this project?',
  '  ↑↓ navigate · Enter select · Esc exit',
  '',
  `  ${process.cwd()}`,
  '',
  '  No project integrations or instructions to activate.',
  '',
  '  Trust is remembered for this project, including future project config changes.',
  '  Tool approvals follow your permission settings.',
  '',
  ...['Trust and continue', 'Exit'].map(
    (label, i) => `   ${i === state.trustIndex ? '❯' : ' '} ${label}`
  ),
  ` ${'─'.repeat(cols() - 2)}`,
]

const busyLine = () => {
  const seconds = Math.floor(state.busyTick / 4)
  if (BRAND === 'codex') return `• Working (${seconds}s • esc to interrupt)`
  if (BRAND === 'kimi') {
    const moon = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'][state.busyTick % 8]
    return `  ${moon} · Tip: /init: generate AGENTS.md`
  }
  return `✶ Thinking… (${seconds}s)`
}

/** Bottom area lines plus the composer row inside it (null when no composer is shown). */
const liveArea = () => {
  if (state.mode === 'trust') return { lines: trustLines(), composer: null }
  if (state.mode === 'picker') return { lines: ['', ...pickerLines()], composer: null }
  const busy = state.mode === 'busy'
  if (BRAND === 'kimi') {
    const top = [...(busy ? [busyLine()] : []), ` ╭${'─'.repeat(BOX)}╮`]
    const below = state.palette ? paletteRows() : kimiStatus()
    return {
      lines: [...top, composerLine(), ` ╰${'─'.repeat(BOX)}╯`, ...below],
      composer: top.length,
    }
  }
  if (BRAND === 'codex') {
    const top = busy ? [busyLine(), ''] : ['']
    const below = state.palette ? paletteRows() : ['', dim(`  ${state.model} · 92% context left`)]
    return { lines: [...top, composerLine(), ...below], composer: top.length }
  }
  const footer = busy ? '  ⏵⏵ accept edits on · esc to interrupt' : dim('  ? for shortcuts')
  const top = busy ? [busyLine(), RULE] : ['', RULE]
  const below = state.palette ? paletteRows() : [footer]
  return { lines: [...top, composerLine(), RULE, ...below], composer: top.length }
}

let composerRow = null
const repaint = () => {
  const { lines, composer } = liveArea()
  const budget = Math.max(0, rows() - lines.length - 1)
  const shownTranscript = []
  let used = 0
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const height = Math.max(1, Math.ceil(visibleWidth(transcript[i]) / cols()))
    if (used + height > budget) break
    used += height
    shownTranscript.unshift(transcript[i])
  }
  let out = `${ESC}[H${ESC}[2J${[...shownTranscript, ...lines].join('\r\n')}`
  composerRow = composer === null ? null : used + composer + 1
  if (composerRow !== null) out += `${ESC}[${composerRow};${composerCol() + 1}H`
  process.stdout.write(out)
}

/** Composer edits rewrite only the composer row, like a real TUI echo. */
const echoComposer = () => {
  if (composerRow === null || state.palette) return repaint()
  process.stdout.write(
    `${ESC}[${composerRow};1H${ESC}[2K${composerLine()}${ESC}[${composerRow};${composerCol() + 1}H`
  )
}

const say = (...lines) => {
  for (const line of lines) transcript.push(line)
  log('output', { lines })
}

// --- Commands ---------------------------------------------------------------------------------

const openPicker = (kind, options, index = 0) => {
  state.mode = 'picker'
  state.picker = { kind, options, index, level: 2 }
  log('picker_open', { kind, options })
}

const modelReply = (text) => say(`MODEL_REPLY[${NAME}] received ${JSON.stringify(text)}`)

const claudeCommand = (command, tail) => {
  if (command === '/model') {
    if (!tail) return openPicker('claude', ['Default (recommended)', 'opus-x', 'sonnet-x'], 1)
    state.model = tail
    return say(`Set model to ${tail}`)
  }
  if (command === '/effort') {
    if (!tail) return say(`Effort level: ${state.effort}`)
    if (!CLAUDE_EFFORTS.includes(tail)) return say(`Invalid effort level: ${tail}`)
    state.effort = tail
    return say(
      process.env.FAKE_NATIVE_SESSION_ONLY === '1'
        ? `Set effort level to ${tail} is session-only (nothing saved)`
        : `Set effort level to ${tail} (saved as your default for new sessions)`
    )
  }
  if (command === '/fast') return say(`Fast mode ${tail === 'off' ? 'OFF' : 'ON'}`)
  if (command === '/fixture-hello') return say(`Hello, ${tail || 'world'}!`)
  return say(`Unknown command: ${command}`)
}

const codexCommand = (command, tail) => {
  if (command === '/model') {
    if (!tail) return openPicker('codex', CODEX_MODELS)
    const parts = tail.split(/\s+/)
    const bad = parts.find((p) => p.startsWith('-') && !/^--(?:reasoning|speed)=\S+$/.test(p))
    if (bad) {
      return say(`Unexpected argument '${bad}'. Use '--reasoning=<level>' or '--speed=<tier>'.`)
    }
    const slug = parts.find((p) => !p.startsWith('-'))
    if (slug && !CODEX_MODELS.includes(slug)) {
      return say(`Model '${slug}' is unavailable. Use /model to see available models.`)
    }
    if (slug) state.model = slug
    const reasoning = parts.find((p) => p.startsWith('--reasoning='))?.slice(12)
    if (reasoning) state.effort = reasoning
    return say(`Model changed to ${state.model} (reasoning ${state.effort})`)
  }
  if (command === '/status') return say(`Model: ${state.model} · reasoning ${state.effort}`)
  if (command === '/fast') return say('Fast service tier enabled')
  return say(`Unrecognized command '${command}'. Type "/" for a list of supported commands.`)
}

const kimiCommand = (command, tail, line) => {
  if (command === '/model') {
    if (tail && !KIMI_MODELS.includes(tail)) return say(`Unknown model alias: ${tail}`)
    return openPicker('kimi', KIMI_MODELS, Math.max(0, KIMI_MODELS.indexOf(tail || state.model)))
  }
  if (command === '/swarm') {
    state.swarm = tail !== 'off'
    say(`Swarm mode ${state.swarm ? 'on' : 'off'}`)
    if (tail && tail !== 'on' && tail !== 'off') modelReply(tail)
    return
  }
  if (command === '/status') {
    return say(`Model: ${state.model} · thinking high · swarm ${state.swarm ? 'on' : 'off'}`)
  }
  if (command === '/help') return say(...PALETTE.kimi.map(([name]) => `  ${name}`))
  if (command === '/fixture-hello') return say(`Hello, ${tail || 'world'}!`)
  // Kimi sends an unknown slash command to the model as a regular prompt.
  return modelReply(line)
}

const enterBusy = (ms) => {
  state.mode = 'busy'
  state.busyTick = 0
  log('busy_start', { ms })
  state.busyTimer = setInterval(() => {
    state.busyTick += 1
    repaint()
  }, 250)
  setTimeout(() => {
    clearInterval(state.busyTimer)
    state.mode = 'idle'
    say(BRAND === 'claude' ? '✻ Worked for 1s' : '  Worked for 1s · done')
    log('busy_end')
    repaint()
  }, ms)
}

const submit = (line) => {
  log('line', { text: line })
  say(`LINE[${NAME}]=${JSON.stringify(line)}`)
  const busy = /^BUSY(?:\s+(\d+))?$/.exec(line.trim())
  if (busy) {
    enterBusy(Number(busy[1] ?? 3000))
    return repaint()
  }
  const slash = /^(\/\S+)(?:\s(.*))?$/s.exec(line)
  if (slash) {
    const [, command, tail = ''] = slash
    if (BRAND === 'codex') codexCommand(command, tail)
    else if (BRAND === 'kimi') kimiCommand(command, tail, line)
    else claudeCommand(command, tail)
  } else if (line.trim()) {
    if (BRAND === 'claude') claudeEntry(session.id, 'message', line)
    if (BRAND === 'codex') {
      const content = [{ type: 'input_text', text: line }]
      codexRecord({ type: 'response_item', payload: { type: 'message', role: 'user', content } })
    }
    if (BRAND === 'kimi') modelReply(line)
    else say(`ACK[${NAME}] ${line.split('\n')[0]}`)
  }
  repaint()
}

// --- Keys -------------------------------------------------------------------------------------

const TOKEN_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: tokenizes PTY key sequences
  /\u001b\[20[01]~|\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO[@-~]|\u001b[\x20-\x7e]|\u001b|\r\n|[\s\S]/gu

const insertText = (text, viaPaste) => {
  const lines = text.split('\n').length - 1
  if (viaPaste && lines > 0) {
    state.pasteCount += 1
    state.segments.push({ text, shown: `[Pasted text #${state.pasteCount} +${lines} lines]` })
  } else {
    for (const ch of text) state.segments.push({ text: ch, shown: ch })
  }
}

const backspace = () => {
  const last = state.segments.pop()
  if (last && last.text.length > 1 && last.shown === last.text) {
    state.segments.push({ text: last.text.slice(0, -1), shown: last.text.slice(0, -1) })
  }
  log('backspace', { draft: draft() })
  if (state.palette && !draft().startsWith('/')) {
    state.palette = false
    log('palette_close', { via: 'backspace' })
    return repaint()
  }
  echoComposer()
}

const pickerKey = (token) => {
  const { picker } = state
  const done = (via, text) => {
    log('picker_answer', { via, choice: picker.options[picker.index], kind: picker.kind })
    state.mode = 'idle'
    state.picker = null
    say(text)
    repaint()
  }
  const choice = picker.options[picker.index]
  if (token === `${ESC}[A` || token === `${ESC}OA`) picker.index = Math.max(0, picker.index - 1)
  else if (token === `${ESC}[B` || token === `${ESC}OB`) {
    picker.index = Math.min(picker.options.length - 1, picker.index + 1)
  } else if (token === `${ESC}[C` || token === `${ESC}[D`) {
    const step = token.endsWith('C') ? 1 : -1
    picker.level = Math.min(KIMI_THINKING.length - 1, Math.max(0, picker.level + step))
  } else if (token === ESC) return done('esc', 'Model unchanged')
  else if (token === `${ESC}s` && picker.kind === 'kimi') {
    return done(
      'alt+s',
      `Selected ${choice} · thinking ${KIMI_THINKING[picker.level]} (session only)`
    )
  } else if (token === '\r') {
    if (picker.kind === 'kimi') {
      return done('enter', `Selected ${choice} · thinking ${KIMI_THINKING[picker.level]} (saved)`)
    }
    state.model = choice
    return done('enter', `Set model to ${choice}`)
  }
  repaint()
}

const trustKey = (token) => {
  log('trust_key', { token })
  if (token === `${ESC}[A` || token === `${ESC}[B`) state.trustIndex = token.endsWith('A') ? 0 : 1
  else if (token === '\r' && state.trustIndex === 0) {
    log('trust_answered')
    state.mode = 'idle'
  } else if (token === '\r' || token === ESC) process.exit(0)
  repaint()
}

const idleKey = (token) => {
  if (token === '\r' || token === '\r\n') {
    const line = draft()
    state.segments = []
    if (state.palette) log('palette_close', { via: 'enter' })
    state.palette = false
    return submit(line)
  }
  if (token === '\u007f' || token === '\b') return backspace()
  if (token === '\u0015') {
    state.segments = []
    log('clear')
    return echoComposer()
  }
  if (token === '\u0003') {
    if (!draft()) process.exit(0)
    state.segments = []
    return echoComposer()
  }
  if (token === ESC) {
    if (state.palette) {
      state.palette = false
      log('palette_close', { via: 'esc', draft: draft() })
      return repaint()
    }
    const now = Date.now()
    log(now - state.lastIdleEscAt < 1000 ? 'double_esc' : 'idle_esc')
    state.lastIdleEscAt = now
    return
  }
  if (token.startsWith(ESC)) return log('key', { token })
  if (token === '/' && !draft()) {
    insertText(token, false)
    state.palette = true
    log('palette_open')
    return repaint()
  }
  insertText(token, false)
  if (state.palette) return repaint()
  echoComposer()
}

const busyKey = (token) => {
  log('busy_input', { token })
  if (BRAND === 'codex' && token === '\r' && draft().startsWith('/')) {
    const [command] = draft().split(' ')
    state.segments = []
    say(`'${command}' is disabled while a task is in progress.`)
    return repaint()
  }
  if (token === '\r') return
  if (!token.startsWith(ESC)) insertText(token, false)
  echoComposer()
}

const handleToken = (token) => {
  if (token === `${ESC}[200~`) {
    state.pasting = true
    state.pasteBuffer = ''
    return
  }
  if (token === `${ESC}[201~`) {
    state.pasting = false
    log('paste', { text: state.pasteBuffer })
    if (state.mode === 'idle' || state.mode === 'busy') {
      insertText(state.pasteBuffer, true)
      echoComposer()
    }
    return
  }
  if (state.pasting) {
    state.pasteBuffer += token === '\r' || token === '\r\n' ? '\n' : token
    return
  }
  if (state.mode === 'trust') return trustKey(token)
  if (state.mode === 'picker') return pickerKey(token)
  if (state.mode === 'busy') return busyKey(token)
  idleKey(token)
}

// --- Start ------------------------------------------------------------------------------------

const session = startSession()
log('start', {
  argv,
  session: session.id,
  resumed: session.resumed,
  cwd: process.cwd(),
  swarm: state.swarm,
})
say(`FAKE ${BRAND.toUpperCase()} ${NAME} ready`)
if (session.id) say(`SESSION_READY[${NAME}] ${session.id}`)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdout.write(`${ESC}[?2004h`)
process.stdout.on('resize', repaint)
process.stdin.on('data', (data) => {
  log('input', { data })
  for (const [token] of data.matchAll(TOKEN_RE)) handleToken(token)
})
repaint()
log(state.mode === 'trust' ? 'trust_open' : 'ready')
