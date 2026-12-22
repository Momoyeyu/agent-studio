import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../../src/cli/args.ts'
import { COMMANDS } from '../../src/cli/commands/index.ts'

const rpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/cli/client.ts', () => ({ rpc: rpcMock }))

const REPO = resolve(import.meta.dirname, '../..')
const MARKDOWN = [
  'skills/agent-studio/SKILL.md',
  'skills/agent-studio/references/cli.md',
  'skills/agent-studio/references/supervision.md',
]
// `skill install` writes skill files into the user's agent homes, so it is never executed here.
const NOT_EXECUTED = new Set(['skill'])
const REACHED = new Error('reached the kernel')

/** Minimal shell word splitting: whitespace separates words, quotes group them. */
const shellWords = (line: string): string[] => {
  const words: string[] = []
  let current = ''
  let quote: string | null = null
  let started = false
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) words.push(current)
      current = ''
      started = false
    } else {
      current += ch
      started = true
    }
  }
  if (started) words.push(current)
  return words
}

const docExamples = (): Array<{ source: string; text: string }> => {
  const found: Array<{ source: string; text: string }> = []
  for (const file of MARKDOWN) {
    const markdown = readFileSync(join(REPO, file), 'utf8')
    for (const block of markdown.matchAll(/```bash\n([\s\S]*?)```/g)) {
      for (const line of (block[1] ?? '').split('\n')) {
        if (line.trim().startsWith('studio ')) found.push({ source: file, text: line.trim() })
      }
    }
    // Inline spans that only name a command (`studio send`) are references, not examples.
    for (const span of markdown.matchAll(/`(studio [^`]+)`/g)) {
      const text = span[1] ?? ''
      if (shellWords(text).length >= 3) found.push({ source: file, text })
    }
  }
  const html = readFileSync(join(REPO, 'docs/index.html'), 'utf8')
  const block = html.match(/const COMMANDS = (\[[\s\S]*?\]);/)?.[1] ?? '[]'
  const registry = new Function(`return ${block}`)() as Array<{ syntax: string }>
  for (const entry of registry) found.push({ source: 'docs/index.html', text: entry.syntax })
  // Templates (optional brackets or alternatives) describe syntax; only concrete examples run.
  return found.filter(({ text }) => !text.includes('[') && !/\s\|\s/.test(text))
}

// Sample values for typed placeholders; any other <placeholder> becomes its plain word.
const PLACEHOLDER_VALUES: Record<string, string> = { mode: 'auto', seq: '12', n: '5' }

/** Comments and a trailing `< file` redirect are shell syntax; placeholders become sample values. */
const toArgv = (text: string): { argv: string[]; stdin: boolean } => {
  const withoutComment = text.replace(/\s{2,}#.*$/, '').replace(/\s#\s.*$/, '')
  const stdin = /\s<\s\S+$/.test(withoutComment)
  const command = withoutComment
    .replace(/\s<\s\S+$/, '')
    .replace(/<([^<>\s]+)>/g, (_match, name: string) => PLACEHOLDER_VALUES[name] ?? name)
  return { argv: shellWords(command).slice(1), stdin }
}

const runExample = async (argv: string[]) => {
  const args = parseArgs(argv)
  const handler = COMMANDS[args.command]
  if (!handler) throw new Error(`no CLI command "${args.command}"`)
  return handler({ ...args, out: () => {}, exit: () => {} })
}

beforeEach(() => {
  rpcMock.mockReset()
  rpcMock.mockRejectedValue(REACHED)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  vi.spyOn(process, 'stdin', 'get').mockImplementation(
    () => Readable.from(['/status\n']) as unknown as typeof process.stdin
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('public CLI examples run through the real parser', () => {
  const examples = docExamples()

  it('finds the documented examples, including the native controls', () => {
    expect(examples.length).toBeGreaterThan(60)
    const texts = examples.map((example) => example.text)
    for (const needle of ['studio commands', 'studio command ', '--effort', '--swarm']) {
      expect(
        texts.some((text) => text.includes(needle)),
        needle
      ).toBe(true)
    }
  })

  it.each(
    examples.map((example) => [example.source, example.text])
  )('%s: %s', async (_source, text) => {
    const { argv } = toArgv(text)
    const command = parseArgs(argv).command
    expect(Object.hasOwn(COMMANDS, command), `unknown command in "${text}"`).toBe(true)
    if (NOT_EXECUTED.has(command)) return
    await expect(runExample(argv)).rejects.toBe(REACHED)
    expect(rpcMock).toHaveBeenCalledTimes(1)
  })

  it('sends each documented native command line exactly as written', async () => {
    const natives = examples.filter(({ text }) => /^studio command\s/.test(text))
    expect(natives.length).toBeGreaterThanOrEqual(5)
    for (const { text } of natives) {
      rpcMock.mockClear()
      const { argv, stdin } = toArgv(text)
      await expect(runExample(argv)).rejects.toBe(REACHED)
      const [method, body] = rpcMock.mock.calls[0] as [string, Record<string, unknown>]
      expect(method).toBe('node.nativeCommand')
      const tail = argv.slice(argv.findIndex((word) => word.startsWith('/'))).join(' ')
      expect(body.line).toBe(stdin ? '/status' : tail)
      expect(body.allow_persistent === true).toBe(argv.includes('--allow-persistent'))
    }
  })

  it('passes documented launch options to recruit, handoff and switch', async () => {
    const launches = examples.filter(({ text }) => /--effort|--(no-)?swarm\b/.test(text))
    expect(launches.length).toBeGreaterThanOrEqual(4)
    for (const { text } of launches) {
      rpcMock.mockClear()
      const { argv } = toArgv(text)
      await expect(runExample(argv)).rejects.toBe(REACHED)
      const body = rpcMock.mock.calls[0]?.[1] as Record<string, unknown>
      const effort = argv[argv.indexOf('--effort') + 1]
      if (argv.includes('--effort')) expect(body.effort).toBe(effort)
      if (argv.includes('--swarm')) expect(body.swarm).toBe(true)
      if (argv.includes('--no-swarm')) expect(body.swarm).toBe(false)
    }
  })
})
