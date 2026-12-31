import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Fresh temp CLI scripts can stall on first exec (security/XProtect scan + contention) past the
// kernel's 5s help / 10s catalog caps; this test-only wrapper still runs real child processes via
// the actual execFile, only widening the per-call ceiling (genuine hangs are still SIGKILLed).
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const runReal = actual.execFile as unknown as (...args: unknown[]) => unknown
  const relaxed = ((...args: unknown[]) => {
    const next = [...args]
    const optsIndex = next.length - 2
    const opts = next[optsIndex] as { timeout?: unknown } | undefined
    if (opts && typeof opts.timeout === 'number') {
      next[optsIndex] = { ...opts, timeout: Math.min(Math.max(opts.timeout * 3, 15_000), 20_000) }
    }
    return runReal(...next)
  }) as typeof actual.execFile
  return {
    ...actual,
    default: actual,
    execFile: relaxed,
  }
})

const fakePath = vi.hoisted(() => ({ value: '' }))
vi.mock('../../src/kernel/paths.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/kernel/paths.ts')>()),
  discoverUserPath: async () => fakePath.value,
}))

const warmUpExecutable = (file: string): Promise<void> =>
  new Promise((resolve) => {
    execFile(
      file,
      ['--help'],
      {
        env: { PATH: process.env.PATH ?? '', STUDIO_SPEC_WARMUP: '1' },
        timeout: 20_000,
        windowsHide: true,
      },
      () => resolve()
    )
  })

const {
  discoveredModels,
  parseCliVersion,
  parseCodexModels,
  parseHelpEffortLevels,
  readTrustedHelp,
} = await import('../../src/kernel/native-discovery.ts')
const { parsePaletteRows } = await import('../../src/kernel/native-observe.ts')
const { knownEffortLevels } = await import('../../src/kernel/native-launch.ts')

const CLAUDE_HELP = `Usage: claude [options] [command] [prompt]

Options:
  --effort <level>                      Effort level for the current session
                                        (low, medium, high, xhigh, max)
  --model <model>                       Model for the current session. Use an
                                        alias for the latest model (e.g.
                                        'fable', 'opus', or 'sonnet')
`

describe('native discovery parsers', () => {
  it('reads the effort choices listed for a flag, in the formats CLIs print', () => {
    expect(parseHelpEffortLevels(CLAUDE_HELP, '--effort')).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(
      parseHelpEffortLevels('  -e, --effort <E>  Effort [possible values: low, high]', '--effort')
    ).toEqual(['low', 'high'])
    expect(parseHelpEffortLevels('  --effort <low|max>  Effort', '--effort')).toEqual([
      'low',
      'max',
    ])
    expect(
      parseHelpEffortLevels('\u001b[1m--effort\u001b[0m <l>  (choices: "low", "high")', '--effort')
    ).toEqual(['low', 'high'])
    expect(parseHelpEffortLevels(CLAUDE_HELP, '--model')).toBeNull()
    expect(parseHelpEffortLevels(CLAUDE_HELP, '--reasoning')).toBeNull()
    expect(parseHelpEffortLevels('  --effort-mode <m>  (a, b)', '--effort')).toBeNull()
  })

  it('extracts a semantic version from version banners', () => {
    expect(parseCliVersion('2.1.346 (Claude Code)')).toBe('2.1.346')
    expect(parseCliVersion('codex-cli 0.179.0\n')).toBe('0.179.0')
    expect(parseCliVersion('kimi, version 2.10.2-beta.1')).toBe('2.10.2-beta.1')
    expect(parseCliVersion('no version here')).toBeNull()
  })

  it('reads per-model levels from string or object entries and drops anything unsafe', () => {
    const models = parseCodexModels(
      `warning: telemetry off\n${JSON.stringify([
        { slug: 'gpt-a', supported_reasoning_levels: ['low', 'xhigh'] },
        {
          slug: 'gpt-b',
          supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'max' }],
        },
        { slug: 'gpt-c', supported_reasoning_levels: [] },
        { slug: '../evil', supported_reasoning_levels: ['low'] },
        { slug: 'gpt-d', supported_reasoning_levels: ['low', 'Bad Level', '$(x)'] },
      ])}`
    )
    expect(models).toEqual([
      { id: 'gpt-a', effort_levels: ['low', 'xhigh'] },
      { id: 'gpt-b', effort_levels: ['low', 'max'] },
      { id: 'gpt-d', effort_levels: ['low'] },
    ])
    expect(
      parseCodexModels(
        JSON.stringify({ models: [{ slug: 'm', supported_reasoning_levels: ['high'] }] })
      )
    ).toEqual([{ id: 'm', effort_levels: ['high'] }])
    expect(parseCodexModels('not json')).toBeNull()
    expect(parseCodexModels('[]')).toBeNull()
  })

  it('parses visible palette rows with hints and descriptions, never the composer line', () => {
    expect(
      parsePaletteRows([
        '❯ /',
        '  /model                      Switch the model',
        '❯ /effort <level>             Set the reasoning effort',
        '  /swarm   on|off             Turn swarm mode on or off',
        '  /fixture-hello  <word>      (project) Say hello',
        '  /plugin:skill               A plugin skill',
        '  /model                      duplicate',
        '\u001b[2m  /fast\u001b[0m',
        'This mentions /model mid-sentence',
      ])
    ).toEqual([
      { name: '/model', argument_hint: null, description: 'Switch the model' },
      { name: '/effort', argument_hint: '<level>', description: 'Set the reasoning effort' },
      { name: '/swarm', argument_hint: 'on|off', description: 'Turn swarm mode on or off' },
      { name: '/fixture-hello', argument_hint: '<word>', description: '(project) Say hello' },
      { name: '/plugin:skill', argument_hint: null, description: 'A plugin skill' },
      { name: '/fast', argument_hint: null, description: null },
    ])
  })
})

describe.skipIf(process.platform === 'win32')('readTrustedHelp on a trusted CLI', () => {
  let bin = ''
  let log = ''
  const tempDirs: string[] = []

  // Warm-up exits before logging so first-exec scanning finishes up front without skewing calls().
  const installCli = async (name: string, body: string) => {
    const file = join(bin, name)
    writeFileSync(
      file,
      `#!/bin/sh\nif [ -n "$STUDIO_SPEC_WARMUP" ]; then exit 0; fi\nprintf '%s|%s|%s|%s|%s\\n' "$*" "$PWD" "$HOME" "$AGENT_STUDIO_MASTER_TOKEN$ANTHROPIC_API_KEY" "$CODEX_HOME" >> '${log}'\n${body}\n`
    )
    chmodSync(file, 0o755)
    await warmUpExecutable(file)
    return file
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [])

  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), 'studio-trusted-bin-'))
    tempDirs.push(bin)
    log = join(bin, 'calls.log')
    fakePath.value = [bin, '/usr/bin', '/bin'].join(':')
    vi.stubEnv('AGENT_STUDIO_MASTER_TOKEN', 'master-secret')
    vi.stubEnv('ANTHROPIC_API_KEY', 'api-secret')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('reads launch effort levels from the bare CLI in a throwaway home and caches by binary', async () => {
    const claude = await installCli(
      'claude',
      `case "$1" in --version) echo '2.1.346 (Claude Code)';; *) cat <<'EOF'\n${CLAUDE_HELP}EOF\n;; esac`
    )
    const facts = await readTrustedHelp('claude')
    expect(facts).toEqual({
      version: '2.1.346',
      effort_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      models: null,
      unavailable: [],
    })
    expect(knownEffortLevels('claude', 'any-model')).toEqual(facts?.effort_levels)
    const runs = calls().map((line) => line.split('|'))
    expect(runs.map(([argv]) => argv)).toEqual(['--help', '--version'])
    for (const [, cwd, home, secrets] of runs) {
      expect(cwd).toBe(home)
      expect(home).not.toBe(homedir())
      expect(existsSync(home ?? '')).toBe(false)
      expect(secrets).toBe('')
    }
    await readTrustedHelp('claude')
    expect(calls()).toHaveLength(2)
    utimesSync(claude, new Date(), new Date(Date.now() + 60_000))
    await readTrustedHelp('claude')
    expect(calls()).toHaveLength(4)
  }, 60_000)

  it('refreshes unchanged binaries on request and coalesces parallel refreshes', async () => {
    const values = join(bin, 'levels.txt')
    writeFileSync(values, '--effort <low|high>')
    const cli = await installCli(
      'claude',
      `case "$1" in --version) echo '2.1.0';; *) cat '${values}';; esac`
    )
    expect((await readTrustedHelp('claude'))?.effort_levels).toEqual(['low', 'high'])
    writeFileSync(values, '--effort <medium|max>')
    expect((await readTrustedHelp('claude'))?.effort_levels).toEqual(['low', 'high'])
    const refreshed = await Promise.all([
      readTrustedHelp('claude', { refresh: true }),
      readTrustedHelp('claude', { refresh: true }),
    ])
    expect(refreshed[0]?.effort_levels).toEqual(['medium', 'max'])
    expect(refreshed[1]).toEqual(refreshed[0])
    expect(calls()).toHaveLength(4)
    rmSync(cli)
    expect(await readTrustedHelp('claude', { refresh: true })).toBeNull()
    expect(knownEffortLevels('claude', 'sample')).toBeNull()
  }, 60_000)

  it('runs isolated discovery without unrelated inherited project configuration', async () => {
    vi.stubEnv('PROJECT_PROBE_MARKER', 'synthetic')
    await installCli(
      'claude',
      `if [ -n "$PROJECT_PROBE_MARKER" ]; then exit 1; fi
case "$1" in --version) echo '2.1.0';; *) echo '--effort <low|max>';; esac`
    )
    expect((await readTrustedHelp('claude'))?.effort_levels).toEqual(['low', 'max'])
  }, 60_000)

  it('reads a large offline catalog in an existing, empty Codex home', async () => {
    const catalog = join(bin, 'models.json')
    const entry = {
      slug: 'sample-model',
      description: 'a'.repeat(1_000_000),
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
    }
    writeFileSync(catalog, JSON.stringify({ models: [entry] }))
    await installCli(
      'codex',
      `case "$1" in --version) echo '0.179.0';; debug) test -d "$CODEX_HOME" || exit 1; cat '${catalog}';; *) echo 'Usage: codex';; esac`
    )
    const facts = await readTrustedHelp('codex', { refresh: true })
    expect(facts?.models).toEqual([{ id: 'sample-model', effort_levels: ['low', 'high'] }])
    expect(facts?.unavailable).toEqual([])
  }, 60_000)

  it('reads Codex per-model levels offline in an isolated CODEX_HOME, or reports them unavailable', async () => {
    const models = JSON.stringify([
      { slug: 'gpt-x', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }] },
    ])
    await installCli(
      'codex',
      `case "$1" in --version) echo 'codex-cli 0.179.0';; debug) [ -n "$FAIL_MODELS" ] && exit 1; echo '${models}';; *) echo 'Usage: codex  -c, --config <key=value>';; esac`
    )
    const facts = await readTrustedHelp('codex')
    expect(facts).toMatchObject({
      version: '0.179.0',
      effort_levels: null,
      models: [{ id: 'gpt-x', effort_levels: ['low', 'ultra'] }],
      unavailable: [],
    })
    expect(discoveredModels('codex')).toEqual(facts?.models)
    expect(knownEffortLevels('codex', 'gpt-x')).toEqual(['low', 'ultra'])
    const debug = calls()
      .map((line) => line.split('|'))
      .find(([argv]) => argv === 'debug models')
    expect(debug?.[4]?.startsWith(debug?.[2] ?? '\u0000')).toBe(true)

    await installCli(
      'codex',
      `case "$1" in --version) echo 'codex-cli 0.180.0';; debug) exit 1;; *) echo 'Usage: codex';; esac`
    )
    expect((await readTrustedHelp('codex'))?.unavailable).toEqual([
      {
        what: 'per-model effort levels',
        reason: '`codex debug models` could not be read offline in an isolated home.',
      },
    ])
    expect(discoveredModels('codex')).toBeNull()
    expect(knownEffortLevels('codex', 'gpt-x')).toBeNull()
  }, 60_000)

  it('returns null when the bare CLI is not on the PATH, without running anything else', async () => {
    await installCli('my-claude-wrapper', 'echo should never run')
    expect(await readTrustedHelp('claude')).toBeNull()
    expect(await readTrustedHelp('not-a-cli')).toBeNull()
    expect(calls()).toEqual([])
  }, 60_000)
})
