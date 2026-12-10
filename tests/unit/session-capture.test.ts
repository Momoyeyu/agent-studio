import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  captureSessionId,
  extractSessionIdFromCommand,
  startSessionCapture,
} from '../../src/kernel/session-capture.ts'
import { installAgentStudioSkill } from '../../src/kernel/skill.ts'
import type { CommandPreset } from '../../src/shared/types.ts'

const tempDirs: string[] = []
afterEach(() => {
  delete process.env.CODEX_HOME
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('session capture', () => {
  it('extracts the trailing UUID from Codex rollout files', async () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'studio-codex-'))
    tempDirs.push(codexHome)
    process.env.CODEX_HOME = codexHome
    const sessionDir = join(codexHome, 'sessions', '2026', '12', '07')
    mkdirSync(sessionDir, { recursive: true })
    const uuid = '123e4567-e89b-42d3-a456-426614174000'

    let captured: string | null = null
    const controller = new AbortController()
    const pending = captureSessionId({
      spec: { kind: 'glob-newest', pattern: '~/.codex/sessions/**/*.jsonl' },
      cwd: '/tmp/project',
      startedAt: Date.now(),
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    await new Promise((r) => setTimeout(r, 350))
    writeFileSync(join(sessionDir, `rollout-2026-12-07T10-00-00-${uuid}.jsonl`), '{}\n')
    await pending
    expect(captured).toBe(uuid)
  })

  it('captures agy conversation ID from wrapper-isolated harness cache & ignores internal subagents', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-agy-wrap-'))
    tempDirs.push(fakeHome)
    const agyRoot = join(
      fakeHome,
      '.mywrap',
      'harnesses',
      'agy',
      'home',
      '.gemini',
      'antigravity-cli'
    )
    mkdirSync(join(agyRoot, 'cache'), { recursive: true })
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })

    const workspace = join(fakeHome, 'work')
    const oldId = '11111111-1111-4111-8111-111111111111'
    const internalSubagentId = '22222222-2222-4222-8222-222222222222'
    const newMainId = '33333333-3333-4333-8333-333333333333'

    writeFileSync(
      join(agyRoot, 'cache', 'last_conversations.json'),
      JSON.stringify({ [workspace]: oldId })
    )
    writeFileSync(join(agyRoot, 'conversations', `${oldId}.db`), 'old')

    const preset: CommandPreset = {
      id: 'mywrap-agy',
      base_preset_id: 'agy',
      display_name: 'MyWrap AGY',
      command: 'mywrap',
      args: ['agy'],
      env: { HOME: fakeHome },
      is_builtin: false,
      created_at: 0,
      updated_at: 0,
    }

    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'stdout-regex', pattern: '--conversation[=\\s]+([0-9a-fA-F-]{36})' },
      brand: 'agy',
      preset,
      cwd: workspace,
      startedAt: Date.now(),
      getOutput: () => '',
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    // Write an internal subagent DB — must be ignored
    writeFileSync(
      join(agyRoot, 'cache', 'conversation_metadata.json'),
      JSON.stringify({ conversations: { [internalSubagentId]: { is_internal: true } } })
    )
    writeFileSync(join(agyRoot, 'conversations', `${internalSubagentId}.db`), 'sub')
    expect(handle.flushNow()).toBeNull()

    // Write the real workspace conversation update — must capture immediately on flushNow
    writeFileSync(
      join(agyRoot, 'cache', 'last_conversations.json'),
      JSON.stringify({ [workspace]: newMainId })
    )
    expect(handle.flushNow()).toBe(newMainId)
    expect(captured).toBe(newMainId)
    controller.abort()
    handle.stop()
  })

  it('captures --conversation=<uuid> on exit flush and parses resume commands', () => {
    let stdout = ''
    let captured: string | null = null
    const controller = new AbortController()
    const handle = startSessionCapture({
      spec: { kind: 'stdout-regex', pattern: '--conversation[=\\s]+([0-9a-fA-F-]{36})' },
      brand: 'agy',
      cwd: '/tmp/empty-ws',
      startedAt: Date.now(),
      getOutput: () => stdout,
      signal: controller.signal,
      onCapture: (id) => {
        captured = id
      },
    })

    const uuid = 'a5cd36f8-37fe-4377-a520-45d2303d2141'
    stdout = `Resume with: agy --conversation=${uuid}\n`
    handle.stop()
    controller.abort()
    expect(captured).toBe(uuid)

    expect(extractSessionIdFromCommand(`agy --conversation=${uuid}`)).toBe(uuid)
    expect(extractSessionIdFromCommand('claude --resume sess_abc123')).toBe('sess_abc123')
    expect(extractSessionIdFromCommand('codex resume 01a222c7-51be-7a91-b69e-b7abaafd60bd')).toBe(
      '01a222c7-51be-7a91-b69e-b7abaafd60bd'
    )
    expect(extractSessionIdFromCommand('kimi -r session_42')).toBe('session_42')
    expect(extractSessionIdFromCommand(`claude "--resume" ${uuid}`)).toBe(uuid)
    expect(extractSessionIdFromCommand(`claude --resume="${uuid}"`)).toBe(uuid)
    expect(extractSessionIdFromCommand(`bash -lc "claude --resume ${uuid}"`)).toBe(uuid)
    expect(
      extractSessionIdFromCommand('claude --append-system-prompt "use --resume fake-id"')
    ).toBeNull()
    expect(extractSessionIdFromCommand('sh -c "claude --model sonnet"')).toBeNull()
    expect(extractSessionIdFromCommand('codex exec resume "the deployment"')).toBeNull()
  })

  it('syncs global skill into existing wrapper-isolated harness skill dirs', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'studio-skill-wrap-'))
    tempDirs.push(fakeHome)
    const agyHarness = join(fakeHome, '.mywrap', 'harnesses', 'agy', 'home')
    mkdirSync(join(agyHarness, '.gemini', 'antigravity-cli'), { recursive: true })

    const preset: CommandPreset = {
      id: 'mywrap-agy',
      base_preset_id: 'agy',
      display_name: 'MyWrap AGY',
      command: 'mywrap',
      args: ['agy'],
      env: {},
      is_builtin: false,
      created_at: 0,
      updated_at: 0,
    }
    const res = installAgentStudioSkill(fakeHome, [preset])
    expect(res.installed).toContain(
      join(agyHarness, '.gemini', 'antigravity-cli', 'skills', 'agent-studio', 'SKILL.md')
    )
    expect(res.installed).toContain(
      join(agyHarness, '.gemini', 'skills', 'agent-studio', 'SKILL.md')
    )
  })
})
