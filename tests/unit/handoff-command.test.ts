import { describe, expect, it } from 'vitest'
import {
  findResidualSessionResume,
  stripSessionResumeArgs,
} from '../../src/shared/handoff-command.ts'

const UUID = '11111111-2222-4333-8444-555555555555'

describe('stripSessionResumeArgs', () => {
  it('strips Claude / Gemini / Qwen --resume flags with separate, inline, or missing values', () => {
    expect(stripSessionResumeArgs(`claude --resume ${UUID}`)).toEqual({
      command: 'claude',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`gemini --resume=${UUID} --yolo`)).toEqual({
      command: 'gemini --yolo',
      stripped: true,
    })
    expect(stripSessionResumeArgs('qwen --resume --approval-mode yolo')).toEqual({
      command: 'qwen --approval-mode yolo',
      stripped: true,
    })
    expect(stripSessionResumeArgs('gemini --resume')).toEqual({
      command: 'gemini',
      stripped: true,
    })
  })

  it('strips Antigravity --conversation and Kimi / OpenCode --session flags', () => {
    expect(stripSessionResumeArgs(`agy --conversation=${UUID} --mode auto`)).toEqual({
      command: 'agy --mode auto',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`agy --conversation ${UUID}`)).toEqual({
      command: 'agy',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`kimi --session session_${UUID} --auto`)).toEqual({
      command: 'kimi --auto',
      stripped: true,
    })
    expect(stripSessionResumeArgs('opencode --session=ses_9876543210abcdef')).toEqual({
      command: 'opencode',
      stripped: true,
    })
  })

  it('strips --continue, -c, and --last while keeping permission and model flags', () => {
    expect(stripSessionResumeArgs('claude -c --dangerously-skip-permissions')).toEqual({
      command: 'claude --dangerously-skip-permissions',
      stripped: true,
    })
    expect(stripSessionResumeArgs('claude --continue --model sonnet')).toEqual({
      command: 'claude --model sonnet',
      stripped: true,
    })
    expect(stripSessionResumeArgs('gemini --last')).toEqual({
      command: 'gemini',
      stripped: true,
    })
  })

  it('strips Codex resume subcommands with IDs, --last, or bare resume', () => {
    expect(stripSessionResumeArgs(`codex resume ${UUID}`)).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(
      stripSessionResumeArgs(`codex --model gpt-5 resume ${UUID} --sandbox workspace-write`)
    ).toEqual({
      command: 'codex --model gpt-5 --sandbox workspace-write',
      stripped: true,
    })
    expect(stripSessionResumeArgs('codex resume --last')).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs('codex resume')).toEqual({
      command: 'codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`/usr/local/bin/codex resume ${UUID}`)).toEqual({
      command: '/usr/local/bin/codex',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`wrapper resume ${UUID}`)).toEqual({
      command: 'wrapper',
      stripped: true,
    })
  })

  it('strips -r only when its value clearly looks like a session ID', () => {
    expect(stripSessionResumeArgs(`kimi -r session_${UUID}`)).toEqual({
      command: 'kimi',
      stripped: true,
    })
    expect(stripSessionResumeArgs(`tool -r=${UUID} --verbose`)).toEqual({
      command: 'tool --verbose',
      stripped: true,
    })
    expect(stripSessionResumeArgs('rm -r ./build')).toEqual({
      command: 'rm -r ./build',
      stripped: false,
    })
    expect(stripSessionResumeArgs('pnpm -r test')).toEqual({
      command: 'pnpm -r test',
      stripped: false,
    })
  })

  it('preserves quotes and unrelated arguments verbatim', () => {
    expect(
      stripSessionResumeArgs(
        `claude --model "claude opus 4.5" --resume '${UUID}' --dangerously-skip-permissions`
      )
    ).toEqual({
      command: 'claude --model "claude opus 4.5" --dangerously-skip-permissions',
      stripped: true,
    })
    expect(
      stripSessionResumeArgs(
        `FOO=bar env BAZ="hello world" claude -c --append-system-prompt 'hi there'`
      )
    ).toEqual({
      command: `FOO=bar env BAZ="hello world" claude --append-system-prompt 'hi there'`,
      stripped: true,
    })
  })

  it('does not mangle shell -c scripts, quoted prompts, or arguments after -- or command separators', () => {
    const shellCmd = 'bash -c "claude --resume abc"'
    expect(stripSessionResumeArgs(shellCmd)).toEqual({ command: shellCmd, stripped: false })

    const quotedPrompt = 'claude "please resume the task" --model sonnet'
    expect(stripSessionResumeArgs(quotedPrompt)).toEqual({
      command: quotedPrompt,
      stripped: false,
    })

    expect(stripSessionResumeArgs('mycli -- --resume foo')).toEqual({
      command: 'mycli -- --resume foo',
      stripped: false,
    })

    expect(stripSessionResumeArgs(`claude --resume ${UUID} && echo --continue`)).toEqual({
      command: 'claude && echo --continue',
      stripped: true,
    })
  })

  it('returns clean output unchanged when no session resume args exist', () => {
    expect(stripSessionResumeArgs('  claude --model sonnet  ')).toEqual({
      command: 'claude --model sonnet',
      stripped: false,
    })
    expect(stripSessionResumeArgs('   ')).toEqual({ command: '', stripped: false })
  })
})

describe('findResidualSessionResume', () => {
  it('reports ambiguous -r values that were intentionally preserved', () => {
    expect(findResidualSessionResume('kimi -r sess-1')).toEqual({
      flag: '-r',
      sessionId: 'sess-1',
      strippable: false,
    })
    expect(findResidualSessionResume('claude --model sonnet')).toBeNull()
  })
})
