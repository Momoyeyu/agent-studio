import { execFileSync } from 'node:child_process'

const name = process.env.AGENT_STUDIO_NAME ?? 'unknown'
const initialMode = process.env.FAKE_CLI_MODE ?? 'ready'
const TRUST_OPTIONS = ['No, exit', 'Yes, I trust this folder']
const QUESTION_OPTIONS = ['Option A (default)', 'Option B (recommended)', 'Other (custom answer)']
const KEY_TOKEN_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: tokenizes PTY key sequences
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001bO[@-~]|\r\n|[\r\n\u001b\u0003\u007f\b]|[^\r\n\u001b\u0003\u007f\b]+/g

let mode = 'ready'
let rawMode = false
let buffer = ''
let selectedIndex = 0
let draft = ''

const prompt = () => process.stdout.write('\r\n❯ ')

const enableRawMode = () => {
  if (!rawMode && process.stdin.isTTY) process.stdin.setRawMode(true)
  rawMode = true
}

const enterReady = () => {
  mode = 'ready'
  buffer = ''
  draft = ''
  selectedIndex = 0
  process.stdout.write(`\r\nFAKE READY ${name}`)
  prompt()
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
    } else {
      process.stdout.write(`\r\nECHO[${name}] ${line}`)
    }
    prompt()
  }
}

if (initialMode === 'trust') {
  enterTrust()
} else if (initialMode === 'question') {
  enterQuestion()
} else if (initialMode === 'keyprobe') {
  enterKeyprobe()
} else {
  process.stdout.write(`FAKE READY ${name}`)
  prompt()
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (text) => {
  if (mode === 'keyprobe') {
    handleKeyprobeText(text)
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
