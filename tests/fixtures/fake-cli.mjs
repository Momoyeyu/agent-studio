import { execFileSync } from 'node:child_process'

const name = process.env.AGENT_STUDIO_NAME ?? 'unknown'
let buffer = ''

const prompt = () => process.stdout.write('\r\n❯ ')
process.stdout.write(`FAKE READY ${name}`)
prompt()

process.stdin.on('data', (chunk) => {
  const text = chunk.toString('utf8')
  if (text === '\u001b') {
    process.stdout.write('\r\n[interrupted]')
    prompt()
    return
  }
  buffer += text
  while (buffer.includes('\r') || buffer.includes('\n')) {
    const match = /[\r\n]/.exec(buffer)
    const index = match.index
    const rawLine = buffer.slice(0, index)
    buffer = buffer.slice(index + match[0].length)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strips bracketed-paste markers
    const line = rawLine.replace(/\u001b\[200~|\u001b\[201~/g, '').trim()
    if (!line) continue
    if (line.startsWith('RUN:')) {
      const args = line.slice(4).trim().split(/\s+/)
      try {
        const stdout = execFileSync('studio', args, {
          env: process.env,
          encoding: 'utf8',
          timeout: 8000,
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
})
