import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import {
  applyNativeLaunch,
  nextLaunchOptions,
  rememberEffortLevels,
  validateNativeLaunch,
  withoutOption,
} from '../../src/kernel/native-launch.ts'
import { buildNodeLaunch } from '../../src/kernel/presets.ts'
import { isNativeLaunchValue, parseNativeCommandLine } from '../../src/shared/native-controls.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const dbs: StudioDb[] = []
const dirs: string[] = []

afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const errorCode = (run: () => void): string | null => {
  try {
    run()
    return null
  } catch (error) {
    return (error as { code?: string }).code ?? 'uncoded'
  }
}

describe('native command lines', () => {
  it('splits one slash line into a name and a verbatim tail', () => {
    expect(parseNativeCommandLine('/model gpt-x --reasoning=xhigh --speed=fast')).toEqual({
      name: '/model',
      tail: 'gpt-x --reasoning=xhigh --speed=fast',
    })
    expect(parseNativeCommandLine('/plugin:skill  two  spaces')).toEqual({
      name: '/plugin:skill',
      tail: ' two  spaces',
    })
    expect(parseNativeCommandLine('/status')).toEqual({ name: '/status', tail: '' })
    expect(parseNativeCommandLine('/model x y')).toEqual({ name: '/model', tail: 'x y' })
  })

  it('rejects anything that is not exactly one clean slash command line', () => {
    const rejected = [
      '',
      'model x',
      '/',
      ' /model x',
      '/model x ',
      '/model x\n/effort max',
      '/model x\r',
      '/model \u001b[31mx',
      '/model\tx',
      '/model x\u2028y',
      '/model \u0085x',
      '/-flag',
      `/model ${'x'.repeat(520)}`,
    ]
    for (const line of rejected)
      expect(parseNativeCommandLine(line), JSON.stringify(line)).toBeNull()
  })

  it('accepts only single safe tokens as launch values', () => {
    expect(isNativeLaunchValue('xhigh')).toBe(true)
    expect(isNativeLaunchValue('max')).toBe(true)
    for (const value of ['', 'High', 'a=b', 'x y', '-c', 'x'.repeat(40)]) {
      expect(isNativeLaunchValue(value)).toBe(false)
    }
  })
})

describe('launch option composition', () => {
  const claude = PUBLIC_CLI_CAPABILITIES.claude ?? null
  const codex = PUBLIC_CLI_CAPABILITIES.codex ?? null
  const kimi = PUBLIC_CLI_CAPABILITIES.kimi ?? null

  it('replaces every spelling of an option, and only the same config key', () => {
    expect(withoutOption(['--effort', 'low', '--effort=high', '-x'], { flag: '--effort' })).toEqual(
      ['-x']
    )
    const spec = { flag: '--config', key: 'model_reasoning_effort', aliases: ['-c'] }
    expect(
      withoutOption(
        ['-c', 'model_reasoning_effort=low', '-c', 'other=1', '--config=model_reasoning_effort=x'],
        spec
      )
    ).toEqual(['-c', 'other=1'])
    const modelSpec = { flag: '--config', key: 'model', aliases: ['-c'] }
    expect(
      withoutOption(
        [
          '-c',
          'model_reasoning_effort=low',
          '-c',
          'model = legacy',
          '--config=model=o3',
          '-c',
          'model_provider=x',
        ],
        modelSpec
      )
    ).toEqual(['-c', 'model_reasoning_effort=low', '-c', 'model_provider=x'])
  })

  it('makes intentional node values win over preset options without duplicates', () => {
    const fresh = applyNativeLaunch(['--model', 'preset-model', '--effort', 'low'], {}, claude, {
      model: 'node-model',
      effort: 'max',
      swarm: null,
    })
    expect(fresh.args).toEqual(['--model', 'node-model', '--effort', 'max'])
    const resumed = applyNativeLaunch(['--model', 'preset-model'], {}, claude, {
      model: 'node-model',
      effort: 'max',
      swarm: null,
    })
    expect(resumed.args).toEqual(['--model', 'node-model', '--effort', 'max'])
    const codexArgs = applyNativeLaunch(
      ['-m', 'a', '-c', 'model_reasoning_effort=low'],
      {},
      codex,
      { model: 'b', effort: 'xhigh', swarm: null }
    )
    expect(codexArgs.args).toEqual(['--model', 'b', '--config', 'model_reasoning_effort=xhigh'])
  })

  it('lets an explicit node model displace alias model flags, keeping preset flags when unset', () => {
    const node = { model: 'target', effort: null, swarm: null }
    const cases: Array<[typeof claude, string[], string[]]> = [
      [claude, ['--model', 'legacy', '--verbose'], ['--verbose']],
      [codex, ['-m', 'legacy', '--verbose'], ['--verbose']],
      [codex, ['--model=legacy', '--verbose'], ['--verbose']],
      [codex, ['-c', 'model=legacy', '--verbose'], ['--verbose']],
      [codex, ['--config', 'model = legacy', '--verbose'], ['--verbose']],
      [codex, ['--config=model=legacy', '-c', 'tui.theme=x'], ['-c', 'tui.theme=x']],
    ]
    for (const [capabilities, preset, untouched] of cases) {
      expect(applyNativeLaunch(preset, {}, capabilities, node).args).toEqual([
        ...untouched,
        '--model',
        'target',
      ])
      const unset = { model: null, effort: null, swarm: null }
      expect(applyNativeLaunch(preset, {}, capabilities, unset).args).toEqual([...preset])
    }
    const tail = ['--', '--model', 'literal']
    expect(applyNativeLaunch(tail, {}, claude, node).args).toEqual([
      '--model',
      'target',
      '--',
      '--model',
      'literal',
    ])
  })

  it('keeps options before a preset end-of-options marker and its tail verbatim', () => {
    const preset = ['--verbose', '--', '--effort', 'literal']
    const launch = applyNativeLaunch(preset, {}, claude, {
      model: 'm',
      effort: 'max',
      swarm: null,
    })
    expect(launch.args).toEqual([
      '--verbose',
      '--model',
      'm',
      '--effort',
      'max',
      '--',
      '--effort',
      'literal',
    ])
  })

  it('sets the swarm environment only for an explicit choice on a CLI that has one', () => {
    const base = { KIMI_CODE_SWARM: 'preset' }
    expect(
      applyNativeLaunch([], base, kimi, { model: null, effort: null, swarm: true }).env
    ).toEqual({ KIMI_CODE_SWARM: '1' })
    expect(
      applyNativeLaunch([], base, kimi, { model: null, effort: null, swarm: false }).env
    ).toEqual({ KIMI_CODE_SWARM: '0' })
    expect(
      applyNativeLaunch([], base, kimi, { model: null, effort: null, swarm: null }).env
    ).toEqual(base)
    expect(
      applyNativeLaunch([], {}, claude, { model: null, effort: null, swarm: true }).env
    ).toEqual({})
  })

  it('builds real launch vectors, keeping Codex model and effort before resume', () => {
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'studio-native-launch-')))
    dirs.push(cwd)
    const node = {
      preset_id: 'codex',
      model: 'gpt-x',
      mode: 'default' as const,
      session_id: '11111111-2222-4333-8444-555555555555',
      effort: 'high',
      swarm: null,
      startup_command: null,
    }
    const resumed = buildNodeLaunch(db, node, { resume: true })
    expect(resumed.args).toEqual([
      '--model',
      'gpt-x',
      '--config',
      'model_reasoning_effort=high',
      'resume',
      '11111111-2222-4333-8444-555555555555',
    ])
    const fresh = buildNodeLaunch(db, { ...node, session_id: null })
    expect(fresh.args).toEqual(['--model', 'gpt-x', '--config', 'model_reasoning_effort=high'])
    const swarm = buildNodeLaunch(db, { ...node, preset_id: 'kimi', effort: null, swarm: true })
    expect(swarm.env.KIMI_CODE_SWARM).toBe('1')
  })
})

describe('continue flags per CLI', () => {
  const session = '11111111-2222-4333-8444-555555555555'
  const withPreset = (id: string, base: string, args: string[]) => {
    const db = new StudioDb(':memory:')
    dbs.push(db)
    db.upsertPreset({ id, base_preset_id: base, display_name: id, command: base, args })
    return db
  }

  it('keeps Codex `-c key=value` overrides on resume, beside explicit launch options', () => {
    const presetArgs = [
      '-c',
      'model_reasoning_effort=low',
      '-c',
      'tui.theme=x',
      '-m',
      'preset-model',
    ]
    const db = withPreset('codex-alias', 'codex', presetArgs)
    const node = {
      preset_id: 'codex-alias',
      model: 'gpt-x',
      mode: 'default' as const,
      session_id: session,
      effort: 'high',
      swarm: null,
      startup_command: null,
    }
    expect(buildNodeLaunch(db, node, { resume: true }).args).toEqual([
      '-c',
      'tui.theme=x',
      '--model',
      'gpt-x',
      '--config',
      'model_reasoning_effort=high',
      'resume',
      session,
    ])
    const configModel = withPreset('codex-config-model', 'codex', [
      '-c',
      'model=legacy',
      '--config',
      'model = spaced',
      '-c',
      'tui.theme=x',
    ])
    expect(
      buildNodeLaunch(configModel, { ...node, preset_id: 'codex-config-model' }, { resume: true })
        .args
    ).toEqual([
      '-c',
      'tui.theme=x',
      '--model',
      'gpt-x',
      '--config',
      'model_reasoning_effort=high',
      'resume',
      session,
    ])
    expect(
      buildNodeLaunch(
        configModel,
        {
          ...node,
          preset_id: 'codex-config-model',
          model: null,
          effort: null,
        },
        { resume: true }
      ).args
    ).toEqual([
      '-c',
      'model=legacy',
      '--config',
      'model = spaced',
      '-c',
      'tui.theme=x',
      'resume',
      session,
    ])
    const presetOnly = { ...node, model: null, effort: null }
    expect(buildNodeLaunch(db, presetOnly, { resume: true }).args).toEqual([
      ...presetArgs,
      'resume',
      session,
    ])
  })

  it('places resume and session arguments before a preset end-of-options marker', () => {
    const codexDb = withPreset('codex-tail', 'codex', ['--verbose', '--', 'prompt'])
    const resumed = buildNodeLaunch(
      codexDb,
      {
        preset_id: 'codex-tail',
        model: null,
        mode: 'default' as const,
        session_id: session,
        effort: null,
        swarm: null,
        startup_command: null,
      },
      { resume: true }
    )
    expect(resumed.args).toEqual(['--verbose', 'resume', session, '--', 'prompt'])
    const claudeDb = withPreset('claude-tail', 'claude', ['--', 'prompt'])
    const fresh = buildNodeLaunch(claudeDb, {
      preset_id: 'claude-tail',
      model: null,
      mode: 'default' as const,
      session_id: null,
      effort: null,
      swarm: null,
      startup_command: null,
    })
    expect(fresh.args.slice(0, 2)).toEqual(['--session-id', fresh.freshSessionId])
    expect(fresh.args.slice(-2)).toEqual(['--', 'prompt'])
  })

  it("still treats Claude's `-c` as continue and pins the tracked session instead", () => {
    const db = withPreset('claude-alias', 'claude', ['-c', '--verbose'])
    const node = {
      preset_id: 'claude-alias',
      model: null,
      mode: 'default' as const,
      session_id: session,
      effort: null,
      swarm: null,
      startup_command: null,
    }
    expect(buildNodeLaunch(db, node, { resume: true }).args).toEqual([
      '--verbose',
      '--resume',
      session,
    ])
  })
})

describe('launch option validation', () => {
  it('gates unsupported, malformed and unlisted values before any side effect', () => {
    expect(errorCode(() => validateNativeLaunch('claude', null, { effort: 'max' }))).toBeNull()
    expect(errorCode(() => validateNativeLaunch('claude', 'claude --x', { effort: 'max' }))).toBe(
      'native_launch.custom_command'
    )
    expect(errorCode(() => validateNativeLaunch('kimi', null, { effort: 'max' }))).toBe(
      'native_launch.unsupported'
    )
    expect(errorCode(() => validateNativeLaunch('claude', null, { swarm: false }))).toBe(
      'native_launch.unsupported'
    )
    expect(errorCode(() => validateNativeLaunch('claude', null, { effort: 'Max!' }))).toBe(
      'native_launch.invalid_value'
    )
    rememberEffortLevels('codex', 'gpt-narrow', ['low', 'high'])
    expect(
      errorCode(() => validateNativeLaunch('codex', null, { effort: 'max' }, 'gpt-narrow'))
    ).toBe('native_launch.unsupported_value')
    expect(
      errorCode(() => validateNativeLaunch('codex', null, { effort: 'high' }, 'gpt-narrow'))
    ).toBeNull()
    expect(errorCode(() => validateNativeLaunch('kimi', null, { swarm: true }))).toBeNull()
    expect(errorCode(() => validateNativeLaunch('claude', null, {}))).toBeNull()
  })

  it('inherits options on the same CLI, resets them on another and clears on null', () => {
    const previous = { effort: 'max', swarm: true }
    expect(nextLaunchOptions({}, previous, true)).toEqual({ effort: 'max', swarm: true })
    expect(nextLaunchOptions({}, previous, false)).toEqual({ effort: null, swarm: null })
    expect(nextLaunchOptions({ effort: null, swarm: null }, previous, true)).toEqual({
      effort: null,
      swarm: null,
    })
    expect(nextLaunchOptions({ effort: ' low ' }, previous, false)).toEqual({
      effort: 'low',
      swarm: null,
    })
  })
})
