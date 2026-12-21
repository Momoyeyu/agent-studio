import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildHandoffPrompt,
  createHandoffArtifact,
  extractTranscriptDigest,
  toHandoffPromptPath,
  validateHandoffRequest,
} from '../../src/kernel/handoff.ts'
import { detectInteractivePrompt, isPromptReady } from '../../src/kernel/input-writer.ts'
import { locateSessionTranscripts, startSessionCapture } from '../../src/kernel/session-capture.ts'
import { formatShortSessionId, PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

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

describe('validateHandoffRequest', () => {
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
      validateHandoffRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: 'sess-1',
      })
    ).toThrow(/同一个会话/)
  })

  it('allows same-CLI handoff when starting a fresh session or targeting a different session', () => {
    expect(() =>
      validateHandoffRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: null,
      })
    ).not.toThrow()

    expect(() =>
      validateHandoffRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        nextSessionId: 'sess-2',
      })
    ).not.toThrow()
  })

  it('allows identical custom startup commands once session resume args are stripped for a fresh session', () => {
    const uuid = '11111111-2222-4333-8444-555555555555'
    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        previousSessionId: uuid,
        previousStartupCommand: `claude --resume ${uuid}`,
        nextStartupCommand: `claude --resume ${uuid}`,
        nextSessionId: null,
      })
    ).not.toThrow()

    expect(() =>
      validateHandoffRequest({
        ...base,
        nextPresetId: 'agy',
        nextBrand: 'agy',
        previousSessionId: uuid,
        previousStartupCommand: `agy --conversation=${uuid} --mode auto`,
        nextStartupCommand: `agy --conversation=${uuid} --mode auto`,
        nextSessionId: null,
      })
    ).not.toThrow()

    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        nextStartupCommand: 'claude --continue',
      })
    ).not.toThrow()

    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        previousSessionId: uuid,
        previousStartupCommand: `claude "--resume" ${uuid}`,
        nextStartupCommand: `claude "--resume" ${uuid}`,
      })
    ).not.toThrow()

    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        previousSessionId: uuid,
        nextStartupCommand: `claude --resume="${uuid}"`,
      })
    ).not.toThrow()
  })

  it('does not false-positive on shell -c scripts, prompt text containing -c, or codex exec prompts', () => {
    for (const nextStartupCommand of [
      'sh -c "claude --model sonnet"',
      'claude --append-system-prompt "use -c carefully"',
      'claude --append-system-prompt "--continue"',
      'codex exec resume "the deployment"',
    ]) {
      expect(() =>
        validateHandoffRequest({
          ...base,
          previousBrand: 'claude',
          nextBrand: 'bash',
          nextStartupCommand,
        })
      ).not.toThrow()
    }
  })

  it('rejects shell-wrapped resume commands consistently even when brand inference differs', () => {
    const uuid = '11111111-2222-4333-8444-555555555555'
    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'bash',
        previousSessionId: uuid,
        nextStartupCommand: `bash -lc "claude --resume ${uuid}"`,
      })
    ).toThrow(/同一个会话/)

    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'bash',
        previousSessionId: 'different-session',
        nextStartupCommand: `bash -lc "claude --resume ${uuid}"`,
      })
    ).toThrow(/--resume/)
  })

  it('rejects custom startup commands that still point back to the predecessor session after stripping', () => {
    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'kimi',
        nextBrand: 'kimi',
        previousSessionId: 'sess-1',
        previousStartupCommand: 'kimi -r sess-1',
        nextStartupCommand: 'kimi -r sess-1',
        nextSessionId: null,
      })
    ).toThrow(/自定义启动指令/)

    expect(() =>
      validateHandoffRequest({
        ...base,
        previousBrand: 'claude',
        nextBrand: 'claude',
        nextStartupCommand: 'bash -c "claude --continue"',
      })
    ).toThrow(/--continue/)
  })

  it('rejects handoff when the node has no historical session, log, or messages', () => {
    expect(() =>
      validateHandoffRequest({
        ...base,
        previousSessionId: null,
        previousHasLog: false,
        previousHasMessages: false,
      })
    ).toThrow(/尚无历史会话/)
  })

  it('skips handoff boundary restrictions when handoff is disabled', () => {
    expect(() =>
      validateHandoffRequest({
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

describe('toHandoffPromptPath', () => {
  it('uses forward slashes on Windows so POSIX shells (Git Bash) do not swallow backslash escapes', () => {
    expect(
      toHandoffPromptPath('.agent-studio\\tasks\\t-1\\handoffs\\20261210-n-1\\handoff.md', 'win32')
    ).toBe('.agent-studio/tasks/t-1/handoffs/20261210-n-1/handoff.md')
    expect(toHandoffPromptPath('D:\\repo root\\.agent-studio\\handoff.md', 'win32')).toBe(
      'D:/repo root/.agent-studio/handoff.md'
    )
  })

  it('preserves POSIX paths untouched on macOS and Linux', () => {
    expect(
      toHandoffPromptPath('.agent-studio/tasks/t-1/handoffs/20261210-n-1/handoff.md', 'darwin')
    ).toBe('.agent-studio/tasks/t-1/handoffs/20261210-n-1/handoff.md')
    expect(toHandoffPromptPath('/tmp/dir\\with-backslash/handoff.md', 'linux')).toBe(
      '/tmp/dir\\with-backslash/handoff.md'
    )
  })
})

describe('buildHandoffPrompt', () => {
  const assertMinimalistGuidance = (prompt: string) => {
    expect(prompt).toContain('若交接时有未完成的工作或待响应的指令就继续完成')
    expect(prompt).toContain('如果没有，只需简要确认已继承上下文并待命')
    expect(prompt).toContain('不要自行编造「下一步」')
    expect(prompt).not.toContain('接力确认')
    expect(prompt).not.toContain('接力步骤')
    expect(prompt).not.toContain('步骤：')
    expect(prompt).not.toContain('目标、进度、下一步')
    expect(prompt).not.toContain('再继续执行')
    expect(prompt).not.toContain('再接续执行')
    expect(prompt).not.toMatch(/^\d+\.\s/m)
  }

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
    expect(prompt).toContain('n-boss1234')
    expect(prompt).toContain('leader')
    expect(prompt).toContain('v2-launch')
    expect(prompt).toContain('Antigravity')
    expect(prompt).toContain('f4951806-d1d4-402b-a654-a9916884e971')
    expect(prompt).toContain('/path/to/transcript.jsonl')
    expect(prompt).toContain('勿整文件读入')
    expect(prompt).toContain('/repo/.agent-studio/tasks/t1/logs/n-boss1234.log')
    expect(prompt).toContain('前序额度用完，请继续完成发布前验证')
    expect(prompt).toContain('继承前序上下文')
    expect(prompt).toContain('studio whoami')
    assertMinimalistGuidance(prompt)
  })

  it('omits team CLI hint for solo tasks and handles missing session ID gracefully', () => {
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
    assertMinimalistGuidance(prompt)
  })

  it('keeps the materialized handoff.md branch minimal without rigid steps or forced next actions', () => {
    const prompt = buildHandoffPrompt({
      nodeId: 'n-worker01',
      nodeName: 'worker-1',
      nodeRole: 'worker',
      taskName: 'v041-release',
      isTeamTask: true,
      previousCliLabel: 'Claude Code',
      previousBrand: 'claude',
      previousSessionId: 'sess-prev-1',
      transcriptPaths: ['/Users/u/.claude/projects/p/sess-prev-1.jsonl'],
      terminalLogPath: '/repo/.agent-studio/tasks/t3/logs/n-worker01.log',
      terminalLogBytes: 4096,
      handoffNote: '已完成联调，暂未安排新任务',
      handoffFilePath: '.agent-studio/tasks/t3/handoffs/20261209-n-worker01/handoff.md',
    })

    expect(prompt).toContain('[Agent Studio 会话接力]')
    expect(prompt).toContain('worker-1')
    expect(prompt).toContain('n-worker01')
    expect(prompt).toContain('worker')
    expect(prompt).toContain('v041-release')
    expect(prompt).toContain('Claude Code')
    expect(prompt).toContain('sess-prev-1')
    expect(prompt).toContain('已完成联调，暂未安排新任务')
    expect(prompt).toContain(
      '- 交接摘要：`.agent-studio/tasks/t3/handoffs/20261209-n-worker01/handoff.md`'
    )
    expect(prompt).toContain('`/Users/u/.claude/projects/p/sess-prev-1.jsonl`')
    expect(prompt).toContain('按需局部查询，勿整文件读入')
    expect(prompt).toContain('请先阅读交接摘要继承上下文')
    expect(prompt).toContain('studio whoami')
    assertMinimalistGuidance(prompt)
  })

  it('omits note, transcript, and team hints in the handoff.md branch when absent', () => {
    const prompt = buildHandoffPrompt({
      nodeId: 'n-solo2222',
      nodeName: 'solo',
      nodeRole: 'leader',
      taskName: 'solo-task',
      isTeamTask: false,
      previousCliLabel: 'Codex',
      previousBrand: 'codex',
      previousSessionId: null,
      transcriptPaths: [],
      terminalLogPath: null,
      terminalLogBytes: 0,
      handoffNote: '   ',
      handoffFilePath: '/repo/.agent-studio/tasks/t4/handoffs/h/handoff.md',
    })

    expect(prompt).toContain('/repo/.agent-studio/tasks/t4/handoffs/h/handoff.md')
    expect(prompt).toContain('尚未捕获')
    expect(prompt).toContain('请先阅读交接摘要继承上下文')
    expect(prompt).not.toContain('交接备注')
    expect(prompt).not.toContain('原生记录')
    expect(prompt).not.toContain('studio whoami')
    expect(prompt).not.toContain('接力确认')
    expect(prompt).not.toContain('步骤：')
    expect(prompt).toContain('若交接时有未完成的工作或待响应的指令就继续完成')
    expect(prompt).toContain('不要自行编造「下一步」')
  })

  it('locates and captures Kimi Code 2.9+ (~/.kimi-code) sessions and transcripts', () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-kimi29-home-'))
    tempDirs.push(home)
    const cwd = '/tmp/kimi-proj'
    const sid = 'session_0536ccd0-c8b4-4429-b0af-60d6f3d495c9'
    const wireFile = touch(
      join(
        home,
        '.kimi-code',
        'sessions',
        'wd_kimi_proj_1234',
        sid,
        'agents',
        'main',
        'wire.jsonl'
      ),
      [
        JSON.stringify({
          type: 'turn.prompt',
          input: [{ type: 'text', text: 'Implement auth middleware' }],
        }),
        JSON.stringify({
          type: 'context.append_loop_event',
          event: {
            type: 'content.part',
            part: { type: 'text', text: 'Auth middleware added in src/auth.ts' },
          },
        }),
      ].join('\n')
    )

    expect(
      locateSessionTranscripts({ brand: 'kimi', cwd, sessionId: sid, baseHome: home })
    ).toEqual([wireFile])

    const captured: string[] = []
    const ac = new AbortController()
    const handle = startSessionCapture({
      spec: undefined,
      brand: 'kimi',
      cwd,
      startedAt: Date.now(),
      getOutput: () => `│  Session:   ${sid}  │\n`,
      signal: ac.signal,
      onCapture: (id) => captured.push(id),
    })
    expect(handle.flushNow()).toBe(sid)
    expect(captured).toEqual([sid])
    handle.stop()
    ac.abort()
  })

  it('extracts last 5 user prompts and assistant replies across all transcript schemas and writes workspace handoff.md', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'studio-digest-'))
    tempDirs.push(tmp)

    const kimiWire = touch(
      join(tmp, 'wire.jsonl'),
      [
        ...Array.from({ length: 7 }, (_, i) =>
          JSON.stringify({
            type: 'turn.prompt',
            input: [{ type: 'text', text: `Kimi user prompt #${i + 1}` }],
          })
        ),
        JSON.stringify({
          type: 'context.append_loop_event',
          event: { type: 'content.part', part: { type: 'text', text: 'Kimi final reply' } },
        }),
      ].join('\n')
    )
    const kimiDigest = extractTranscriptDigest({ brand: 'kimi', transcriptPaths: [kimiWire] })
    expect(kimiDigest.recentUserPrompts).toEqual([
      'Kimi user prompt #3',
      'Kimi user prompt #4',
      'Kimi user prompt #5',
      'Kimi user prompt #6',
      'Kimi user prompt #7',
    ])
    expect(kimiDigest.recentAssistantOutputs).toEqual(['Kimi final reply'])

    const claudeFile = touch(
      join(tmp, 'claude.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: 'Fix sidebar spacing' },
        }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'internal' },
              { type: 'text', text: 'Fixed TreeItem layout.' },
            ],
          },
        }),
      ].join('\n')
    )
    const claudeDigest = extractTranscriptDigest({ brand: 'claude', transcriptPaths: [claudeFile] })
    expect(claudeDigest.recentUserPrompts).toEqual(['Fix sidebar spacing'])
    expect(claudeDigest.recentAssistantOutputs).toEqual(['Fixed TreeItem layout.'])

    const codexFile = touch(
      join(tmp, 'codex.jsonl'),
      [
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '<environment_context>cwd</environment_context>' },
            ],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Audit handoff delivery' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Found 3 race conditions.' }],
          },
        }),
      ].join('\n')
    )
    const codexDigest = extractTranscriptDigest({ brand: 'codex', transcriptPaths: [codexFile] })
    expect(codexDigest.recentUserPrompts).toEqual(['Audit handoff delivery'])
    expect(codexDigest.recentAssistantOutputs).toEqual(['Found 3 race conditions.'])

    const agyFile = touch(
      join(tmp, 'transcript.jsonl'),
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>\nShip v0.2.2\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          response: 'Working on v0.2.2 handoff fixes.',
        }),
      ].join('\n')
    )
    const agyDigest = extractTranscriptDigest({ brand: 'agy', transcriptPaths: [agyFile] })
    expect(agyDigest.recentUserPrompts).toEqual(['Ship v0.2.2'])
    expect(agyDigest.recentAssistantOutputs).toEqual(['Working on v0.2.2 handoff fixes.'])

    const projectDir = join(tmp, 'project')
    mkdirSync(projectDir, { recursive: true })
    const artifact = createHandoffArtifact({
      projectRootDir: projectDir,
      taskId: 't-1',
      taskName: 'release-022',
      nodeId: 'n-boss',
      nodeName: 'boss',
      nodeRole: 'leader',
      previousCliLabel: 'Kimi Code',
      previousBrand: 'kimi',
      previousSessionId: 'session_123',
      nextCliLabel: 'Codex',
      transcriptPaths: [kimiWire],
      terminalRawHistory: '\u001b[32mAll unit tests passed\u001b[0m\r\n',
      handoffNote: '继续完成发布',
    })
    const md = readFileSync(artifact.handoffFilePath, 'utf8')
    expect(md).toContain('Kimi Code → Codex')
    expect(md).toContain('Kimi user prompt #7')
    expect(md).toContain('Kimi final reply')
    expect(artifact.frozenTerminalPath).not.toBeNull()
    expect(readFileSync(artifact.frozenTerminalPath ?? '', 'utf8')).toContain(
      'All unit tests passed'
    )
  })

  it('blocks handoff prompt injection during real Claude/AGY/Kimi trust and migration modals', () => {
    const claudeTrust = [
      'Quick safety check: Is this a project you created or one you trust?',
      ' ❯ No, exit',
      '   Yes, I trust this folder',
      ' Enter to confirm · Esc to cancel',
    ].join('\n')
    expect(detectInteractivePrompt(claudeTrust, { preRendered: true })?.label).toBe('信任目录确认')
    expect(isPromptReady(claudeTrust, PUBLIC_CLI_CAPABILITIES.claude, { preRendered: true })).toBe(
      false
    )

    const kimiTrust = [
      'Trust this project?',
      '↑↓ navigate · Enter select · Esc exit',
      ' ❯ Trust and continue',
    ].join('\n')
    expect(detectInteractivePrompt(kimiTrust, { preRendered: true })?.label).toBe('信任目录确认')
    expect(isPromptReady(kimiTrust, PUBLIC_CLI_CAPABILITIES.kimi, { preRendered: true })).toBe(
      false
    )

    const kimiMigration = [
      'Model migration available',
      '↑↓ navigate · Enter select · Esc cancel',
      ' ❯ Switch to new model',
    ].join('\n')
    expect(detectInteractivePrompt(kimiMigration, { preRendered: true })?.label).toBe(
      '模型迁移提示'
    )
    expect(isPromptReady(kimiMigration, PUBLIC_CLI_CAPABILITIES.kimi, { preRendered: true })).toBe(
      false
    )
  })

  it('never re-captures a predecessor session ID echoed in a handoff prompt', () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-capture-exclude-'))
    tempDirs.push(home)
    const cwd = join(home, 'workspace')
    mkdirSync(cwd, { recursive: true })

    const prevAgyUuid = '657496c3-8791-4ee8-9cf8-e87308c7f8af'
    const prevKimiId = 'session_11111111-2222-4333-8444-555555555555'
    const nextKimiId = 'session_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const nextAgyUuid = '99999999-8888-4777-8666-555555555555'

    // 1. Kimi echoing a predecessor bare UUID in prompt text must NOT capture it
    let kimiOutput = `- 前序 CLI：Antigravity CLI | Session: ${prevAgyUuid}\n- 前序会话：${prevAgyUuid}\n`
    const capturedKimi: string[] = []
    const ac1 = new AbortController()
    const h1 = startSessionCapture({
      spec: undefined,
      brand: 'kimi',
      preset: {
        id: 'kimi',
        base_preset_id: 'kimi',
        command: 'kimi',
        args: [],
        env: { HOME: home },
      },
      cwd,
      startedAt: Date.now(),
      getOutput: () => kimiOutput,
      signal: ac1.signal,
      excludeSessionIds: [prevAgyUuid, prevKimiId],
      onCapture: (id) => capturedKimi.push(id),
    })
    expect(h1.flushNow()).toBeNull()
    expect(capturedKimi).toEqual([])

    // Even if excluded Kimi session appears first in stdout, skip it and capture the real new one
    kimiOutput += `│  Session:   ${prevKimiId}  │\n│  Session:   ${nextKimiId}  │\n`
    expect(h1.flushNow()).toBe(nextKimiId)
    expect(capturedKimi).toEqual([nextKimiId])
    h1.stop()
    ac1.abort()

    // 2. AGY skips excluded predecessor --conversation=<prev> and captures later <next>
    const capturedAgy: string[] = []
    const ac2 = new AbortController()
    const h2 = startSessionCapture({
      spec: PUBLIC_CLI_CAPABILITIES.agy?.session_capture,
      brand: 'agy',
      cwd,
      startedAt: Date.now(),
      getOutput: () =>
        `Resuming from --conversation=${prevAgyUuid}\n\nResume with -c (or command below):\nagy --conversation=${nextAgyUuid}\n`,
      signal: ac2.signal,
      excludeSessionIds: [prevAgyUuid],
      onCapture: (id) => capturedAgy.push(id),
    })
    expect(h2.flushNow()).toBe(nextAgyUuid)
    expect(capturedAgy).toEqual([nextAgyUuid])
    h2.stop()
    ac2.abort()

    // 3. Short session ID badge strips common vendor prefixes (session_, ses_)
    expect(formatShortSessionId(nextKimiId)).toBe('aaaaaaaa')
    expect(formatShortSessionId('ses_9876543210abcdef')).toBe('98765432')
    expect(formatShortSessionId(prevAgyUuid)).toBe('657496c3')
  })
})
