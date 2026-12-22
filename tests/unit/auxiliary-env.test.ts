import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { auxiliaryProcessEnv } from '../../src/kernel/auxiliary-env.ts'
import { CodexNoDaemonProbe } from '../../src/kernel/codex-daemon.ts'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// An agent PTY's launch environment: Studio control variables plus host session markers.
const agentEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '/usr/bin:/bin',
  HOME: '/home/example',
  AGENT_STUDIO_TOKEN: 'example',
  AGENT_STUDIO_MASTER_TOKEN: 'example',
  Agent_Studio_Test: 'example',
  AGENT_STUDIO_URL: 'http://127.0.0.1:1',
  AGENT_STUDIO_NODE_ID: 'n-example',
  AGENT_STUDIO_TASK_ID: 't-example',
  CLAUDE_CODE_CHILD_SESSION: '1',
  CODEX_HOME: '/home/example/.codex',
  ...extra,
})

const PRESENCE_KEYS = [
  'AGENT_STUDIO_TOKEN',
  'AGENT_STUDIO_MASTER_TOKEN',
  'Agent_Studio_Test',
  'AGENT_STUDIO_URL',
  'AGENT_STUDIO_NODE_ID',
  'AGENT_STUDIO_TASK_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'PATH',
  'CODEX_HOME',
]

// Redacted view: whether each variable reached the process, never its value.
const presence = (env: NodeJS.ProcessEnv) =>
  Object.fromEntries(PRESENCE_KEYS.map((key) => [key, Boolean(env[key])]))

const EXPECTED = {
  AGENT_STUDIO_TOKEN: false,
  AGENT_STUDIO_MASTER_TOKEN: false,
  Agent_Studio_Test: false,
  AGENT_STUDIO_URL: false,
  AGENT_STUDIO_NODE_ID: false,
  AGENT_STUDIO_TASK_ID: false,
  CLAUDE_CODE_CHILD_SESSION: false,
  PATH: true,
  CODEX_HOME: true,
}

describe('auxiliary probe environment', () => {
  it('strips Studio control variables and session markers but keeps configuration', () => {
    expect(presence(auxiliaryProcessEnv(agentEnv()))).toEqual(EXPECTED)
  })

  it('never hands the Codex help probe an agent identity', async () => {
    let received: NodeJS.ProcessEnv = {}
    const probe = new CodexNoDaemonProbe({
      platform: 'linux',
      resolveBinary: () => ({ execPath: '/opt/example/codex', mtimeMs: 1 }),
      execFile: (_file, _args, options, callback) => {
        received = options.env
        callback(null, 'Usage: codex [--no-daemon]', '')
      },
    })
    expect(await probe.supportsNoDaemon('codex', agentEnv())).toBe(true)
    expect(presence(received)).toEqual(EXPECTED)
  })

  it.skipIf(process.platform === 'win32')(
    'reaches a real local fixture with presence booleans only',
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'studio-aux-env-')))
      dirs.push(dir)
      const report = join(dir, 'presence.txt')
      const fixture = join(dir, 'codex')
      const checks = PRESENCE_KEYS.map(
        (key) => `if [ -n "\${${key}:-}" ]; then echo "${key}=1"; else echo "${key}=0"; fi`
      ).join('\n')
      writeFileSync(
        fixture,
        `#!/bin/sh\n{\n${checks}\n} > '${report}'\necho 'Usage: codex [--no-daemon]'\n`
      )
      chmodSync(fixture, 0o755)
      // A newly written executable can take several seconds to start on a busy
      // host. This fixture checks the inherited environment, not probe latency.
      const probe = new CodexNoDaemonProbe({ timeoutMs: 10_000 })
      expect(await probe.supportsNoDaemon(fixture, agentEnv())).toBe(true)
      const seen = Object.fromEntries(
        readFileSync(report, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const [key, flag] = line.split('=')
            return [key, flag === '1']
          })
      )
      expect(seen).toEqual(EXPECTED)
    }
  )
})
