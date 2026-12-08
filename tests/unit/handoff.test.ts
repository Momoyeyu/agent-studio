import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildHandoffPrompt, validateSwitchRequest } from '../../src/kernel/handoff.ts'
import { locateSessionTranscripts } from '../../src/kernel/session-capture.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const touch = (file: string, content = '{}') => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
  return file
}

describe('locateSessionTranscripts', () => {
  it('locates transcripts across standard homes and wrapper-isolated harness homes for all built-in brands', () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-handoff-home-'))
    tempDirs.push(home)
    const cwd = '/tmp/demo-project'
    const cwdSlug = cwd.replace(/[^a-zA-Z0-9]/g, '-')

    // 1. Wrapper-isolated AGY transcript (compact before full)
    const agyId = 'f4951806-d1d4-402b-a654-a9916884e971'
    const agyCompact = touch(
      join(
        home,
        '.wrapper',
        'harnesses',
        'agy',
        'home',
        '.gemini',
        'antigravity-cli',
        'brain',
        agyId,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
    )
    const agyFull = touch(
      join(
        home,
        '.wrapper',
        'harnesses',
        'agy',
        'home',
        '.gemini',
        'antigravity-cli',
        'brain',
        agyId,
        '.system_generated',
        'logs',
        'transcript_full.jsonl'
      )
    )
    const agyFound = locateSessionTranscripts({
      brand: 'agy',
      preset: {
        id: 'wrapper-agy',
        base_preset_id: 'agy',
        command: 'wrapper',
        args: ['agy'],
        env: {},
      },
      cwd,
      sessionId: agyId,
      baseHome: home,
    })
    expect(agyFound).toEqual([agyCompact, agyFull])

    // 2. Claude project JSONL
    const claudeId = '11111111-2222-4333-8444-555555555555'
    const claudeFile = touch(join(home, '.claude', 'projects', cwdSlug, `${claudeId}.jsonl`))
    expect(
      locateSessionTranscripts({ brand: 'claude', cwd, sessionId: claudeId, baseHome: home })
    ).toEqual([claudeFile])

    // 3. Codex rollout JSONL
    const codexId = '22222222-3333-4444-8555-666666666666'
    const codexFile = touch(
      join(home, '.codex', 'sessions', '2026', '12', '08', `rollout-2026-${codexId}.jsonl`)
    )
    expect(
      locateSessionTranscripts({ brand: 'codex', cwd, sessionId: codexId, baseHome: home })
    ).toEqual([codexFile])

    // 4. Kimi context + wire JSONL
    const kimiId = 'kimi-sess-99'
    const kimiCtx = touch(join(home, '.kimi', 'sessions', 'projhash', kimiId, 'context.jsonl'))
    const kimiWire = touch(join(home, '.kimi', 'sessions', 'projhash', kimiId, 'wire.jsonl'))
    expect(
      locateSessionTranscripts({ brand: 'kimi', cwd, sessionId: kimiId, baseHome: home })
    ).toEqual([kimiCtx, kimiWire])

    // 5. Gemini chat JSON
    const geminiId = 'gem-abc'
    const geminiFile = touch(
      join(home, '.gemini', 'tmp', 'hash1', 'chats', `chat-${geminiId}.json`)
    )
    expect(
      locateSessionTranscripts({ brand: 'gemini', cwd, sessionId: geminiId, baseHome: home })
    ).toEqual([geminiFile])

    // 6. Qwen session JSON
    const qwenId = 'qwen-xyz'
    const qwenFile = touch(join(home, '.qwen', 'sessions', `session-${qwenId}.json`))
    expect(
      locateSessionTranscripts({ brand: 'qwen', cwd, sessionId: qwenId, baseHome: home })
    ).toEqual([qwenFile])

    // 7. OpenCode SQLite DB
    const opencodeDb = touch(join(home, '.local', 'share', 'opencode', 'opencode.db'))
    expect(
      locateSessionTranscripts({ brand: 'opencode', cwd, sessionId: 'oc-1', baseHome: home })
    ).toEqual([opencodeDb])
  })
})

describe('validateSwitchRequest', () => {
  const base = {
    handoff: true,
    previousPresetId: 'agy',
    previousBrand: 'agy',
    previousStartupCommand: null,
    previousSessionId: 'sess-1',
    previousHasLog: true,
    previousHasMessages: false,
    nextPresetId: 'kimi',
    nextBrand: 'kimi',
    nextStartupCommand: null,
    nextSessionId: null,
  }

  it('rejects self-handoff to the exact same session ID even across aliases or same CLI', () => {
    expect(() =>
      validateSwitchRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: 'sess-1',
      })
    ).toThrow(/同一个会话/)
  })

  it('allows same-CLI handoff when starting a fresh session or targeting a different session', () => {
    expect(() =>
      validateSwitchRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: null,
      })
    ).not.toThrow()

    expect(() =>
      validateSwitchRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: 'sess-2',
      })
    ).not.toThrow()
  })

  it('rejects identical custom startup commands and same-brand --continue / --last flags during handoff', () => {
    expect(() =>
      validateSwitchRequest({
        ...base,
        previousStartupCommand: 'claude --resume sess-1',
        nextStartupCommand: 'claude --resume sess-1',
        nextSessionId: null,
      })
    ).toThrow(/自定义启动指令/)

    expect(() =>
      validateSwitchRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        nextStartupCommand: 'claude --continue',
      })
    ).toThrow(/--continue/)
  })

  it('rejects handoff when the node has no historical session, log, or messages', () => {
    expect(() =>
      validateSwitchRequest({
        ...base,
        previousSessionId: null,
        previousHasLog: false,
        previousHasMessages: false,
      })
    ).toThrow(/尚无历史会话/)
  })

  it('skips handoff boundary restrictions when handoff is disabled', () => {
    expect(() =>
      validateSwitchRequest({
        ...base,
        handoff: false,
        previousSessionId: null,
        previousHasLog: false,
        previousHasMessages: false,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: null,
      })
    ).not.toThrow()
  })
})

describe('buildHandoffPrompt', () => {
  it('generates a concise universal lazy-loading handoff prompt with optional note and team guidance', () => {
    const prompt = buildHandoffPrompt({
      nodeId: 'n-boss1234',
      nodeName: 'boss',
      nodeRole: 'leader',
      taskName: 'v2-launch',
      isTeamTask: true,
      previousCliLabel: 'Antigravity',
      previousBrand: 'agy',
      previousSessionId: 'f4951806-d1d4-402b-a654-a9916884e971',
      transcriptPaths: ['/path/to/transcript.jsonl'],
      terminalLogPath: '/repo/.agent-studio/tasks/t1/logs/n-boss1234.log',
      terminalLogBytes: 128 * 1024,
      handoffNote: '前序额度用完，请继续完成发布前验证',
    })

    expect(prompt).toContain('[Agent Studio 会话接力]')
    expect(prompt).toContain('boss')
    expect(prompt).toContain('f4951806-d1d4-402b-a654-a9916884e971')
    expect(prompt).toContain('/path/to/transcript.jsonl')
    expect(prompt).toContain('/repo/.agent-studio/tasks/t1/logs/n-boss1234.log')
    expect(prompt).toContain('前序额度用完，请继续完成发布前验证')
    expect(prompt).toContain('最近发送的 5 条')
    expect(prompt).toContain('studio whoami')
  })

  it('omits team CLI step for solo tasks and handles missing session ID gracefully', () => {
    const prompt = buildHandoffPrompt({
      nodeId: 'n-solo1111',
      nodeName: 'boss',
      nodeRole: 'leader',
      taskName: 'solo-fix',
      isTeamTask: false,
      previousCliLabel: 'Claude Code',
      previousBrand: 'claude',
      previousSessionId: null,
      transcriptPaths: [],
      terminalLogPath: '/repo/.agent-studio/tasks/t2/logs/n-solo1111.log',
      terminalLogBytes: 2048,
      handoffNote: null,
    })

    expect(prompt).toContain('尚未捕获')
    expect(prompt).not.toContain('studio whoami')
    expect(prompt).not.toContain('交接备注')
  })
})
