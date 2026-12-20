import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const name = process.env.AGENT_STUDIO_NAME ?? 'unknown'
const initialMode = process.env.FAKE_CLI_MODE ?? 'ready'
const family = process.env.FAKE_CLI_FAMILY ?? ''
const TRUST_OPTIONS = ['No, exit', 'Yes, I trust this folder']
const QUESTION_OPTIONS = ['Option A (default)', 'Option B (recommended)', 'Other (custom answer)']
const KEY_TOKEN_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: tokenizes PTY key sequences
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO[@-~]|\r\n|[\r\n\u001b\u0003\u0013\u007f\b]|[^\r\n\u001b\u0003\u0013\u007f\b]+/g

let mode = 'ready'
let rawMode = false
let buffer = ''
let selectedIndex = 0
let draft = ''
let continueCount = 0
let busyTimer = null
let busyEndTimer = null
let streamTimer = null
let streamSeq = 0
let streamBuffer = ''
let busyDraft = ''
let busyInPaste = false
let busyEscCount = 0
let busyEscArmedAt = 0
let busyInterruptCount = 0
let busyTick = 0
let readyInPaste = false
let idleEscCount = 0
let totalEscCount = 0
let steerCount = 0
const busyLog = []
const busyQueue = []

const BRAILLE_FRAMES = ['⢿', '⣻', '⣽', '⣾', '⣷', '⣯', '⣟', '⡿']
const MOON_FRAMES = ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘']
const KIMI_BOX_WIDTH = 76

// Mirrors real Kimi Code fullscreen: busy chrome (moon/braille spinner, or the queued-message
// panel that replaces it) directly above a rounded composer box, status bar, and context line.
const kimiScreen = (busyChrome, draftLine = '') => {
  const inner = `> ${draftLine}`.slice(0, KIMI_BOX_WIDTH - 2).padEnd(KIMI_BOX_WIDTH - 2)
  return [
    ...busyChrome,
    ` ╭${'─'.repeat(KIMI_BOX_WIDTH)}╮`,
    ` │ ${inner}│`,
    ` ╰${'─'.repeat(KIMI_BOX_WIDTH)}╯`,
    ' Never Ask  Fake Model thinking: max  …/work  v0.4.1-dev',
    `${' '.repeat(48)}context: 3% (26.8k/1M)`,
  ].join('\r\n')
}

const renderFamilyReady = () => {
  const history = busyLog.length > 0 ? `${busyLog.slice(-20).join('\r\n')}\r\n` : ''
  process.stdout.write(`\u001b[2J\u001b[H${history}${familyIdleScreen()}`)
}

const prompt = () => {
  if (family) {
    renderFamilyReady()
    return
  }
  process.stdout.write('\r\n❯ ')
}

const enableRawMode = () => {
  if (!rawMode && process.stdin.isTTY) process.stdin.setRawMode(true)
  rawMode = true
}

const familyIdleScreen = () => {
  if (family === 'kimi') {
    return `FAKE READY ${name}\r\n  Worked for 1s · done 1:00 PM\r\n${kimiScreen([])}`
  }
  if (family === 'opencode') return `FAKE READY ${name}\r\n> Ask anything\r\n  ctrl+p commands`
  if (family === 'qwen' || family === 'gemini') {
    return `FAKE READY ${name}\r\n│ > Type your message │`
  }
  return `FAKE READY ${name}\r\n❯ `
}

const familyBusyScreen = () => {
  const frame = BRAILLE_FRAMES[busyTick % BRAILLE_FRAMES.length]
  const draftLine = busyDraft.replace(/\r?\n/g, ' ')
  if (family === 'kimi') {
    if (busyQueue.length > 0) {
      return kimiScreen(
        [
          ` ${'─'.repeat(KIMI_BOX_WIDTH + 2)}`,
          ...busyQueue.map((q) => `   ❯ ${q.slice(0, 60)}`),
          '   ↑ to edit · ctrl-s to steer immediately',
        ],
        draftLine
      )
    }
    const spinner =
      busyTick % 2 === 0
        ? `  ${MOON_FRAMES[Math.floor(busyTick / 2) % MOON_FRAMES.length]} · Tip: /init: generate AGENTS.md`
        : `  ${frame} Working for ${busyTick}s · Tip: ctrl-s to add guidance without waiting for the turn to finish`
    return kimiScreen([spinner], draftLine)
  }
  if (family === 'opencode') {
    const hint = busyEscArmedAt > 0 ? 'esc again to interrupt' : 'esc interrupt'
    return `${frame} Working (${busyTick}s · ${hint})\r\n> ${draftLine}\r\n  ctrl+p commands`
  }
  if (family === 'qwen') {
    return `${frame} Thinking... (${busyTick}s · esc to cancel)\r\n│ > ${draftLine} │\r\nEnter to steer · Ctrl+Q to queue`
  }
  if (family === 'gemini') {
    return `${frame} Thinking... (esc to cancel, ${busyTick}s)\r\n│ > ${draftLine} │`
  }
  return `✶ Thinking… (${busyTick}s)\r\n────────────────────────────────────────\r\n❯ ${draftLine}\r\n────────────────────────────────────────\r\n  ⏵⏵ accept edits on · esc to interrupt`
}

const renderFamilyBusy = () => {
  const history = busyLog.length > 0 ? `${busyLog.slice(-20).join('\r\n')}\r\n` : ''
  process.stdout.write(`\u001b[2J\u001b[H${history}${familyBusyScreen()}`)
}

const enterReady = () => {
  if (busyTimer) {
    clearInterval(busyTimer)
    busyTimer = null
  }
  if (busyEndTimer) {
    clearTimeout(busyEndTimer)
    busyEndTimer = null
  }
  mode = 'ready'
  buffer = ''
  draft = ''
  busyQueue.length = 0
  readyInPaste = false
  selectedIndex = 0
  if (family) {
    enableRawMode()
    renderFamilyReady()
    return
  }
  process.stdout.write(`\r\nFAKE READY ${name}`)
  prompt()
}

const summarizeBusyDraft = () => {
  const clean = busyDraft.trim().replace(/\s+/g, ' ')
  busyDraft = ''
  return clean
}

const handleFamilyBusySubmit = (via) => {
  const line = summarizeBusyDraft()
  if (!line) return
  const nativeSteer =
    (family === 'kimi' && via === 'ctrl-s') || (family === 'qwen' && via === 'enter')
  if (nativeSteer) {
    steerCount += 1
    busyQueue.length = 0
    busyLog.push(`STEERED[${name}] via=${via} ${line}`)
    const endAfter = Math.max(0, Number(process.env.FAKE_CLI_END_AFTER_STEERS ?? 0) || 0)
    if (endAfter > 0 && steerCount >= endAfter) {
      busyLog.push(`TURN_DONE[${name}]`)
      enterReady()
      return
    }
    renderFamilyBusy()
    return
  }
  busyLog.push(`QUEUED[${name}] via=${via} ${line}`)
  if (family === 'kimi') busyQueue.push(line)
  renderFamilyBusy()
}

const handleFamilyBusyEsc = () => {
  busyEscCount += 1
  totalEscCount += 1
  busyLog.push(`ESC[${name}] count=${busyEscCount} total=${totalEscCount}`)
  if (family === 'stubborn') {
    renderFamilyBusy()
    return
  }
  if (family === 'opencode') {
    const now = Date.now()
    if (busyEscArmedAt > 0 && now - busyEscArmedAt <= 5000) {
      busyEscArmedAt = 0
      busyInterruptCount += 1
      busyLog.push(`INTERRUPTED[${name}] count=${busyInterruptCount}`)
      enterReady()
      return
    }
    busyEscArmedAt = now
    renderFamilyBusy()
    return
  }
  busyInterruptCount += 1
  busyLog.push(`INTERRUPTED[${name}] count=${busyInterruptCount}`)
  enterReady()
}

const handleFamilyBusyData = (text) => {
  if (text === '\u001b\u001b') {
    // OpenTUI parses coalesced double-Esc in one read as alt+escape and drops it.
    busyLog.push(`ALT_ESC_IGNORED[${name}]`)
    renderFamilyBusy()
    return
  }
  for (const [token] of text.matchAll(KEY_TOKEN_RE)) {
    if (token === '\u001b[200~') {
      busyInPaste = true
      continue
    }
    if (token === '\u001b[201~') {
      busyInPaste = false
      process.stdout.write('\r\n[Pasted text #1]')
      continue
    }
    if (busyInPaste) {
      busyDraft += token === '\r' || token === '\r\n' ? '\n' : token
      continue
    }
    if (token === '\u0003') {
      process.exit(0)
    }
    if (token === '\u001b') {
      handleFamilyBusyEsc()
      if (mode !== 'busy') return
      continue
    }
    if (token === '\u0013') {
      handleFamilyBusySubmit('ctrl-s')
      continue
    }
    if (token === '\r' || token === '\n' || token === '\r\n') {
      handleFamilyBusySubmit('enter')
      continue
    }
    if (!token.startsWith('\u001b')) busyDraft += token
  }
}

const enterBusy = () => {
  if (busyTimer) clearInterval(busyTimer)
  buffer = ''
  if (family) {
    enableRawMode()
    mode = 'busy'
    busyDraft = ''
    busyQueue.length = 0
    busyInPaste = false
    busyEscCount = 0
    busyEscArmedAt = 0
    busyTick = 0
    renderFamilyBusy()
    busyTimer = setInterval(() => {
      busyTick += 1
      renderFamilyBusy()
    }, 150)
    const busyMs = Math.max(0, Number(process.env.FAKE_CLI_BUSY_MS ?? 0) || 0)
    if (busyMs > 0) {
      busyEndTimer = setTimeout(() => {
        busyEndTimer = null
        busyLog.push(`TURN_DONE[${name}]`)
        enterReady()
      }, busyMs)
    }
    return
  }
  mode = 'ready'
  let tick = 0
  const renderBusy = () => {
    const frame = BRAILLE_FRAMES[tick % BRAILLE_FRAMES.length]
    tick += 1
    process.stdout.write(
      `\r\n${frame} Running command... ${tick}s\r\n  └ Tip: Use @ to include files in your prompt\r\nesc to cancel · auto · Gemini`
    )
  }
  renderBusy()
  busyTimer = setInterval(renderBusy, 120)
}

const dumpProxyEnv = () => {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']
  for (const key of keys) {
    process.stdout.write(`\r\nPROXY[${name}] ${key}=${process.env[key] ?? '<unset>'}`)
  }
  process.stdout.write(`\r\nENVDUMP_DONE[${name}]`)
}

const startStreaming = () => {
  if (streamTimer) return
  const intervalMs = Math.max(5, Number(process.env.FAKE_CLI_STREAM_INTERVAL_MS ?? 20) || 20)
  const byteTarget = Math.max(16, Number(process.env.FAKE_CLI_STREAM_BYTES ?? 200) || 200)
  streamTimer = setInterval(() => {
    streamSeq += 1
    const payload = `chunk-${streamSeq}-`.padEnd(byteTarget, 'x')
    process.stdout.write(`\x1b[36m[stream ${streamSeq}]\x1b[0m ${payload}\r\n`)
  }, intervalMs)
}

const stopStreaming = () => {
  if (streamTimer) {
    clearInterval(streamTimer)
    streamTimer = null
  }
}

const enterStream = () => {
  enableRawMode()
  mode = 'stream'
  streamBuffer = ''
  process.stdout.write(`\r\nSTREAM READY ${name}\r\n❯ `)
  if (process.env.FAKE_CLI_STREAM_AUTOSTART !== '0') startStreaming()
}

const handleStreamText = (text) => {
  if (text === '\u0003') {
    process.exit(0)
  }
  const hex = Buffer.from(text, 'utf8').toString('hex')
  process.stdout.write(`\r\nSTREAM_ECHO[${hex}]`)
  streamBuffer += text
  while (streamBuffer.includes('\r') || streamBuffer.includes('\n')) {
    const match = /[\r\n]/.exec(streamBuffer)
    const line = streamBuffer
      .slice(0, match.index)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strips bracketed-paste markers
      .replace(/\u001b\[200~|\u001b\[201~/g, '')
      .trim()
    streamBuffer = streamBuffer.slice(match.index + match[0].length)
    if (line === 'STREAM:stop') {
      stopStreaming()
      process.stdout.write('\r\nSTREAM_STOPPED\r\n❯ ')
    } else if (line === 'STREAM:start') {
      startStreaming()
      process.stdout.write('\r\nSTREAM_STARTED\r\n❯ ')
    } else if (line === 'ENVDUMP') {
      dumpProxyEnv()
      process.stdout.write('\r\n❯ ')
    } else if (line === 'PIDINFO') {
      process.stdout.write(`\r\nPIDINFO ${process.pid}\r\n❯ `)
    }
  }
}

const renderTrust = () => {
  const rows = TRUST_OPTIONS.map(
    (option, index) => `${index === selectedIndex ? '❯' : ' '} ${option}`
  )
  process.stdout.write(
    `\u001b[2J\u001b[HDo you trust the files in this folder?\r\n\r\n${process.cwd()}\r\n\r\n${rows.join('\r\n')}\r\n\r\n↑↓ navigate · Enter select · Esc exit\r\n`
  )
}

const renderQuestion = () => {
  const rows = QUESTION_OPTIONS.map(
    (option, index) => `${index === selectedIndex ? '❯' : ' '} ${option}`
  )
  process.stdout.write(
    `\u001b[2J\u001b[H? Clarification needed for ${name}: Which approach should we use?\r\n\r\n${rows.join('\r\n')}\r\n\r\n↑↓ navigate · Enter select · or type an answer and press Enter\r\nAnswer: ${draft}\u001b[K`
  )
}

const enterTrust = () => {
  enableRawMode()
  mode = 'trust'
  buffer = ''
  selectedIndex = 0
  renderTrust()
}

const enterQuestion = () => {
  enableRawMode()
  mode = 'question'
  buffer = ''
  draft = ''
  selectedIndex = 0
  renderQuestion()
}

const BG_RULE = '─'.repeat(60)
const BG_BOX_TOP = `╭${'─'.repeat(58)}╮`
const BG_BOX_BOTTOM = `╰${'─'.repeat(58)}╯`
const BG_BLOCK_TOP = '▄'.repeat(60)
const BG_BLOCK_BOTTOM = '▀'.repeat(60)

const BG_LAYOUTS = {
  claude: {
    active: [
      '✻ Churned for 0s · done 12:58 AM · 1 shell still running',
      BG_RULE,
      '❯ ',
      BG_RULE,
      '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage',
    ],
    agents: [
      '✻ Churned for 4s · done 1:00 PM',
      BG_RULE,
      '❯ ',
      BG_RULE,
      '  ⏵⏵ auto mode on · /tasks to see subagents',
      '  ⏺ main',
      '  ◯ general-purpose  Research the flaky test             1m 4s · ↓ 12.3k tokens',
    ],
    history: [
      '⏺ Earlier we saw 1 shell still running in the logs.',
      '⏺ Quoted badge: · 1 shell · ↓ to manage',
      '✻ Churned for 0s · done 12:58 AM',
      BG_RULE,
      '❯ ',
      BG_RULE,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ],
  },
  kimi: {
    active: [
      '  Worked for 5s · done 1:55 PM',
      BG_BOX_TOP,
      '│ >                                                        │',
      BG_BOX_BOTTOM,
      ' Never Ask  Coding Model Pro thinking: max  [1 task running]  …/work  main',
      '                                              context: 2% (16.7k/1M)',
    ],
    truncated: [
      '  Worked for 5s · done 1:55 PM',
      BG_BOX_TOP,
      '│ >                                                        │',
      BG_BOX_BOTTOM,
      ' Never Ask  Coding Model Pro thinking: max  [1 task ru…',
      '                                              context: 2% (16.7k/1M)',
    ],
    agents: [
      '  Worked for 7s · done 1:58 PM',
      BG_BOX_TOP,
      '│ >                                                        │',
      BG_BOX_BOTTOM,
      ' Never Ask swarm  Coding Model Pro thinking: max  [2 agents running]  …/work',
      '                                              context: 2% (17.4k/1M)',
    ],
    history: [
      ' ● Status bar quotes:',
      '   [1 task running] — one background task is active.',
      '   [1 task ru… — clipped label.',
      '  Worked for 6s · done 1:57 PM',
      BG_BOX_TOP,
      '│ >                                                        │',
      BG_BOX_BOTTOM,
      ' Never Ask  Coding Model Pro thinking: max  …/work  main',
      '                                              context: 2% (19.7k/1M)',
    ],
  },
  codex: {
    active: [
      '  1 background terminal running · /ps to view · /stop to close',
      '› \u001b[2mAsk Codex to do anything\u001b[22m',
      '\u001b[2m  gpt-5.3-codex · 92% context left\u001b[22m',
    ],
    history: [
      '• Waited for background terminal · npm test',
      '  • No background terminals running.',
      '› \u001b[2mAsk Codex to do anything\u001b[22m',
      '\u001b[2m  gpt-5.3-codex · 92% context left\u001b[22m',
    ],
  },
  gemini: {
    active: [
      BG_RULE,
      ' shift+tab to accept edits        1 GEMINI.md file · 1 Background process',
      BG_BLOCK_TOP,
      ' > \u001b[2mType your message\u001b[22m',
      BG_BLOCK_BOTTOM,
      ' workspace (/dir)   main   sandbox   /model',
    ],
    history: [
      'Background process started with PID 4242.',
      BG_RULE,
      ' shift+tab to accept edits        1 GEMINI.md file',
      BG_BLOCK_TOP,
      ' > \u001b[2mType your message\u001b[22m',
      BG_BLOCK_BOTTOM,
      ' workspace (/dir)   main   sandbox   /model',
    ],
  },
  qwen: {
    active: [
      BG_RULE,
      ' > \u001b[2mType your message\u001b[22m',
      BG_RULE,
      '  ⏸ Ask permissions (shift + tab to cycle) · 1 shell, 1 local agent   67% context used',
    ],
    history: [
      BG_RULE,
      ' > \u001b[2mType your message\u001b[22m',
      BG_RULE,
      '  ? for shortcuts · 1 task done   67% context used',
    ],
  },
  opencode: {
    active: [
      '┃ \u001b[2mAsk anything\u001b[22m',
      `╹${'▀'.repeat(59)}`,
      ' ~/dir:main        ↓ 1 subagent · 1 shell · 45.2K (12%) · $0.04   ctrl+p commands',
    ],
    history: [
      '┃ \u001b[2mAsk anything\u001b[22m',
      `╹${'▀'.repeat(59)}`,
      ' ~/dir:main                                               ctrl+p commands',
    ],
  },
  agy: {
    active: [
      BG_RULE,
      '>',
      BG_RULE,
      '  ● Agent(self: Command Runner)  Sleep command · 10s',
      BG_RULE,
      '? for shortcuts        accept-edits · Gemini 3.8 Flash · high · 1 subagent(s)',
    ],
    history: [
      BG_RULE,
      '>',
      BG_RULE,
      '? for shortcuts        accept-edits · Gemini 3.8 Flash · high',
    ],
  },
}

const renderBackgroundScreen = (spec) => {
  const [brand, variant = 'active'] = spec.split(':')
  const lines = BG_LAYOUTS[brand]?.[variant]
  if (!lines) {
    process.stdout.write(`\r\nBG_ERR ${spec}`)
    prompt()
    return
  }
  // Dim marker stays invisible to draft/background probes while letting tests await each frame.
  process.stdout.write(
    `\u001b[2J\u001b[H${lines.join('\r\n')}\r\n\u001b[2mBG_RENDERED:${spec}\u001b[22m\r\n`
  )
}

const emitProbeProtocol = (spec) => {
  const [kind, rawValue = ''] = spec.split('=')
  const value = rawValue.trim().toLowerCase()
  if (kind === 'kitty') {
    if (value === 'pop') process.stdout.write('\u001b[<u')
    else if (value === 'query') process.stdout.write('\u001b[?u')
    else if (/^\d+$/.test(value)) process.stdout.write(`\u001b[>${Number(value)}u`)
    else return false
  } else if (kind === 'kittyset') {
    const match = /^(\d+)(?:;([123]))?$/.exec(value)
    if (!match) return false
    process.stdout.write(`\u001b[=${Number(match[1])};${Number(match[2] ?? '1')}u`)
  } else if (kind === 'kittypop') {
    if (!/^\d+$/.test(value)) return false
    process.stdout.write(`\u001b[<${Number(value)}u`)
  } else if (kind === 'alt') {
    if (value !== 'on' && value !== 'off') return false
    process.stdout.write(value === 'on' ? '\u001b[?1049h' : '\u001b[?1049l')
  } else if (kind === 'mok') {
    if (value === '0' || value === 'off') process.stdout.write('\u001b[>4m')
    else if (value === '1' || value === '2') process.stdout.write(`\u001b[>4;${value}m`)
    else return false
  } else if (kind === 'paste') {
    if (value !== 'on' && value !== 'off') return false
    process.stdout.write(value === 'on' ? '\u001b[?2004h' : '\u001b[?2004l')
  } else if (kind === 'decckm') {
    if (value !== 'on' && value !== 'off') return false
    process.stdout.write(value === 'on' ? '\u001b[?1h' : '\u001b[?1l')
  } else {
    return false
  }
  return true
}

const emitStartupProbeProtocols = () => {
  const kittyFlags = process.env.FAKE_CLI_KITTY_FLAGS
  if (kittyFlags !== undefined && kittyFlags !== '') emitProbeProtocol(`kitty=${kittyFlags}`)
  if (process.env.FAKE_CLI_KITTY_QUERY === '1') emitProbeProtocol('kitty=query')
  const mok = process.env.FAKE_CLI_MODIFY_OTHER_KEYS
  if (mok !== undefined && mok !== '') emitProbeProtocol(`mok=${mok}`)
  if (process.env.FAKE_CLI_DECCKM === '1') emitProbeProtocol('decckm=on')
  if (process.env.FAKE_CLI_BRACKETED_PASTE !== '0') emitProbeProtocol('paste=on')
}

const enterKeyprobe = () => {
  enableRawMode()
  mode = 'keyprobe'
  buffer = ''
  draft = ''
  emitStartupProbeProtocols()
  process.stdout.write(`\r\nKEYPROBE READY ${name}\r\n❯ `)
}

const handleKeyprobeText = (text) => {
  const bytes = Buffer.from(text, 'utf8')
  process.stdout.write(`HEX[${bytes.toString('hex')}] LEN[${bytes.length}]\r\n❯ `)

  buffer += text
  if (buffer.length > 4096) buffer = buffer.slice(-1024)
  while (buffer.includes('\r') || buffer.includes('\n')) {
    const match = /[\r\n]/.exec(buffer)
    const index = match.index
    const rawLine = buffer.slice(0, index)
    buffer = buffer.slice(index + match[0].length)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips bracketed-paste markers
    const line = rawLine.replace(/\u001b\[200~|\u001b\[201~/g, '')
    const probeIndex = line.indexOf('PROBE:')
    if (probeIndex < 0) continue
    const command = line.slice(probeIndex + 6).trim()
    if (command === 'exit') {
      process.stdout.write('PROBE_OK exit\r\n')
      process.exit(0)
    }
    if (command.startsWith('mark=')) {
      process.stdout.write(`PROBE_MARK ${command.slice(5)}\r\n`)
      continue
    }
    if (emitProbeProtocol(command)) {
      process.stdout.write(`PROBE_OK ${command}\r\n`)
    } else {
      process.stdout.write(`PROBE_ERR ${command}\r\n`)
    }
  }
}

const handleInteractiveToken = (token) => {
  if (token === '\u0003') {
    process.exit(0)
  }
  if (token === '\u001b[B' || token === '\u001bOB') {
    const max = (mode === 'trust' ? TRUST_OPTIONS : QUESTION_OPTIONS).length - 1
    selectedIndex = Math.min(max, selectedIndex + 1)
    if (mode === 'trust') renderTrust()
    else renderQuestion()
    return
  }
  if (token === '\u001b[A' || token === '\u001bOA') {
    selectedIndex = Math.max(0, selectedIndex - 1)
    if (mode === 'trust') renderTrust()
    else renderQuestion()
    return
  }
  if (token === '\r' || token === '\n' || token === '\r\n') {
    if (mode === 'trust') {
      if (selectedIndex === 1) {
        enterReady()
      } else {
        process.stdout.write('\r\nTrust declined. Exiting.\r\n')
        process.exit(0)
      }
    } else {
      const answer = draft.trim() || QUESTION_OPTIONS[selectedIndex]
      process.stdout.write(`\r\nANSWER[${name}] ${answer}`)
      enterReady()
    }
    return
  }
  if (token === '\u001b') {
    if (mode === 'trust') {
      process.stdout.write('\r\nTrust declined. Exiting.\r\n')
      process.exit(0)
    }
    process.stdout.write('\r\n[question cancelled]')
    enterReady()
    return
  }
  if (token.startsWith('\u001b')) return
  if (mode === 'question') {
    draft = token === '\u007f' || token === '\b' ? draft.slice(0, -1) : draft + token
    renderQuestion()
  }
}

const handleReadyText = (text) => {
  buffer += text
  while (buffer.includes('\r') || buffer.includes('\n')) {
    const match = /[\r\n]/.exec(buffer)
    const index = match.index
    const rawLine = buffer.slice(0, index)
    buffer = buffer.slice(index + match[0].length)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips bracketed-paste markers
    const line = rawLine.replace(/\u001b\[200~|\u001b\[201~/g, '').trim()
    if (!line) continue
    if (line === 'QUESTION') {
      enterQuestion()
      continue
    }
    if (line === 'KEYPROBE') {
      enterKeyprobe()
      continue
    }
    if (line === 'BUSY') {
      enterBusy()
      continue
    }
    if (line.startsWith('BG:')) {
      renderBackgroundScreen(line.slice(3))
      continue
    }
    if (line === 'IDLE') {
      enterReady()
      continue
    }
    if (line === 'continue') {
      continueCount += 1
      process.stdout.write(`\r\nCONTINUE[${name}] ${continueCount}\r\n✻ Worked for 1s`)
      prompt()
      continue
    }
    if (line === 'ENVDUMP') {
      dumpProxyEnv()
      prompt()
      continue
    }
    if (line === 'PIDINFO') {
      process.stdout.write(`\r\nPIDINFO ${process.pid}`)
      prompt()
      continue
    }
    if (line === 'SPAWN:child') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      })
      process.stdout.write(`\r\nCHILD_PID ${child.pid}`)
      prompt()
      continue
    }
    if (line.startsWith('RUN:')) {
      const args = line.slice(4).trim().split(/\s+/)
      try {
        const stdout = execFileSync('studio', args, {
          env: process.env,
          encoding: 'utf8',
          timeout: 8000,
          shell: process.platform === 'win32',
        })
        process.stdout.write(`\r\nRUN_OK ${stdout.trim()}`)
      } catch (error) {
        const detail = error.stderr?.toString() || error.message
        process.stdout.write(`\r\nRUN_ERR ${detail.trim()}`)
      }
    } else if (family) {
      busyLog.push(`ECHO[${name}] ${line.replace(/\s+/g, ' ')}`)
    } else {
      process.stdout.write(`\r\nECHO[${name}] ${line}`)
    }
    prompt()
  }
}

const handleFamilyReadyData = (text) => {
  for (const [token] of text.matchAll(KEY_TOKEN_RE)) {
    if (token === '\u001b[200~') {
      readyInPaste = true
      continue
    }
    if (token === '\u001b[201~') {
      readyInPaste = false
      process.stdout.write('\r\n[Pasted text #1]')
      continue
    }
    if (readyInPaste) {
      buffer += token === '\r' || token === '\r\n' ? '\n' : token
      continue
    }
    if (token === '\u0003') {
      process.exit(0)
    }
    if (token === '\u001b') {
      idleEscCount += 1
      totalEscCount += 1
      busyLog.push(`IDLE_ESC[${name}] count=${idleEscCount} total=${totalEscCount}`)
      renderFamilyReady()
      continue
    }
    if (token === '\r' || token === '\n' || token === '\r\n') {
      const rawLine = buffer
      buffer = ''
      handleReadyText(`${rawLine.replace(/\n+/g, '  ')}\r`)
      continue
    }
    if (token === '\u007f' || token === '\b') {
      buffer = buffer.slice(0, -1)
      continue
    }
    if (!token.startsWith('\u001b')) buffer += token
  }
}

if (initialMode === 'trust') {
  enterTrust()
} else if (initialMode === 'question') {
  enterQuestion()
} else if (initialMode === 'keyprobe') {
  enterKeyprobe()
} else if (initialMode === 'stream') {
  enterStream()
} else if (initialMode === 'recovery') {
  const stateFile =
    process.env.FAKE_CLI_STATE_FILE ??
    (process.env.FAKE_CLI_STATE_DIR
      ? join(
          process.env.FAKE_CLI_STATE_DIR,
          `${process.env.AGENT_STUDIO_NODE_ID ?? 'unknown'}.state`
        )
      : '')
  const alreadyBooted =
    Boolean(stateFile) &&
    existsSync(stateFile) &&
    readFileSync(stateFile, 'utf8').includes('booted')
  if (process.env.FAKE_CLI_START_BUSY === '1' && !alreadyBooted) {
    if (stateFile) writeFileSync(stateFile, 'booted\n', 'utf8')
    enterBusy()
  } else {
    if (stateFile) writeFileSync(stateFile, 'booted\n', 'utf8')
    enterReady()
  }
} else if (family) {
  if (process.env.FAKE_CLI_BRACKETED_PASTE !== '0') process.stdout.write('\u001b[?2004h')
  enterReady()
} else {
  process.stdout.write(`FAKE READY ${name}`)
  prompt()
}

if (process.env.FAKE_CLI_PID_DIR) {
  writeFileSync(
    join(process.env.FAKE_CLI_PID_DIR, `${process.env.AGENT_STUDIO_NODE_ID ?? 'unknown'}.pid`),
    String(process.pid),
    'utf8'
  )
}

const sighupDelayMs = Math.max(0, Number(process.env.FAKE_CLI_SIGHUP_DELAY_MS ?? 0) || 0)
if (process.env.FAKE_CLI_IGNORE_SIGHUP === '1') {
  process.on('SIGHUP', () => {
    process.stdout.write(`\r\nSIGHUP_IGNORED ${process.pid}\r\n`)
  })
} else if (sighupDelayMs > 0) {
  process.on('SIGHUP', () => {
    process.stdout.write(`\r\nSIGHUP_DELAYED ${process.pid} ${sighupDelayMs}\r\n`)
    setTimeout(() => process.exit(0), sighupDelayMs)
  })
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (text) => {
  if (mode === 'stream') {
    handleStreamText(text)
    return
  }
  if (mode === 'keyprobe') {
    handleKeyprobeText(text)
    return
  }
  if (mode === 'busy') {
    handleFamilyBusyData(text)
    return
  }
  if (mode === 'ready' && family) {
    handleFamilyReadyData(text)
    return
  }
  if (mode === 'ready') {
    if (text === '\u001b') {
      process.stdout.write('\r\n[interrupted]')
      prompt()
      return
    }
    if (!rawMode) {
      handleReadyText(text)
      return
    }
  }
  for (const [token] of text.matchAll(KEY_TOKEN_RE)) {
    if (mode === 'ready') {
      if (token === '\u001b') {
        process.stdout.write('\r\n[interrupted]')
        prompt()
      } else if (token === '\u0003') {
        process.exit(0)
      } else if (token === '\u007f' || token === '\b') {
        buffer = buffer.slice(0, -1)
      } else if (!token.startsWith('\u001b')) {
        handleReadyText(token)
      }
    } else {
      handleInteractiveToken(token)
    }
  }
})
