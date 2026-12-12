import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const name = process.env.AGENT_STUDIO_NAME ?? 'bench'
const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
const COLORS = [31, 32, 33, 34, 35, 36]

let rateTimer = null
let busyTimer = null
let lineSeq = 0
let stdinBuf = ''

const write = (text) => process.stdout.write(text)

const stopRate = () => {
  if (rateTimer) clearInterval(rateTimer)
  rateTimer = null
}

const stopBusy = () => {
  if (busyTimer) clearInterval(busyTimer)
  busyTimer = null
}

const startRate = (bytesPerSec) => {
  stopRate()
  stopBusy()
  const bytesPerTick = Math.max(80, Math.round(bytesPerSec / 40))
  const pad = 'x'.repeat(Math.max(8, bytesPerTick - 28))
  rateTimer = setInterval(() => {
    lineSeq += 1
    const color = COLORS[lineSeq % COLORS.length]
    write(`\x1b[${color}m[rate ${String(lineSeq).padStart(6, '0')}]\x1b[0m ${pad}\r\n`)
  }, 25)
}

const startBusy = () => {
  stopRate()
  stopBusy()
  let tick = 0
  const frame = () => {
    tick += 1
    const spin = SPINNER[tick % SPINNER.length]
    write(`\r\x1b[2K${spin} Thinking... ${tick} (esc to interrupt)`)
  }
  frame()
  busyTimer = setInterval(frame, 120)
}

const showIdle = () => {
  stopRate()
  stopBusy()
  write('\r\x1b[2K✻ Ready for input\r\n❯ ')
}

const runBurst = (lines, lineBytes, tag) => {
  stopRate()
  const pad = 'b'.repeat(Math.max(8, lineBytes - 30))
  let sent = 0
  const step = () => {
    const end = Math.min(lines, sent + 250)
    let chunk = ''
    while (sent < end) {
      sent += 1
      const color = COLORS[sent % COLORS.length]
      chunk += `\x1b[${color}mline ${String(sent).padStart(5, '0')}\x1b[0m ${pad}\r\n`
    }
    write(chunk)
    if (sent < lines) setImmediate(step)
    else write(`\r\nBURST_DONE_${tag}\r\n`)
  }
  step()
}

const handleLine = (rawLine) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips bracketed-paste markers
  const line = rawLine.replace(/\u001b\[20[01]~/g, '').trim()
  if (!line) return
  const [cmd, a, b, c] = line.split(/\s+/)
  if (cmd === 'PING') {
    write(`\r\nPONG[${a ?? ''}]\r\n`)
  } else if (cmd === 'MARK') {
    write(`\r\nMARK[${name}][${a ?? ''}]\r\n`)
  } else if (cmd === 'PROBE') {
    write(`\u001b[>1u\u001b[?u\u001b[c\r\nPROBE_SENT[${name}]\r\n`)
  } else if (cmd === 'RATE') {
    startRate(Math.max(1000, Number(a) || 50000))
  } else if (cmd === 'STOP' || cmd === 'IDLE') {
    showIdle()
  } else if (cmd === 'BUSY') {
    startBusy()
  } else if (cmd === 'BURST') {
    runBurst(Math.max(1, Number(a) || 5000), Math.max(40, Number(b) || 100), c ?? '0')
  }
}

if (process.env.FAKE_CLI_PID_DIR && process.env.AGENT_STUDIO_NODE_ID) {
  mkdirSync(process.env.FAKE_CLI_PID_DIR, { recursive: true })
  writeFileSync(
    join(process.env.FAKE_CLI_PID_DIR, `${process.env.AGENT_STUDIO_NODE_ID}.pid`),
    String(process.pid),
    'utf8'
  )
}

write(`BENCH_CLI_READY ${name}\r\n❯ `)
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (chunk.includes('\x03')) {
    process.exit(0)
  }
  const hex = Buffer.from(chunk, 'utf8').toString('hex')
  if (/1b5b3f(?:3[0-9]|3b)+[6375]|1b503e7c/.test(hex)) {
    write(`\r\nREPLY_HEX[${name}][${hex}]\r\n`)
  }
  stdinBuf += chunk
  let idx = stdinBuf.search(/[\r\n]/)
  while (idx !== -1) {
    handleLine(stdinBuf.slice(0, idx))
    stdinBuf = stdinBuf.slice(idx + 1)
    idx = stdinBuf.search(/[\r\n]/)
  }
})
