import { describe, expect, it } from 'vitest'
import {
  allowedArguments,
  catalogEffortValues,
  changedLaunchFields,
  customCommandHint,
  DEFAULT_NATIVE_DRAFT,
  formatNativeCommandError,
  formatNativeLaunchError,
  isNativeCommandBlock,
  launchStateText,
  launchSyntaxText,
  linePersistence,
  NATIVE_COMMAND_BLOCK_TEXT,
  NATIVE_COMMAND_ERROR_TEXT,
  NATIVE_LAUNCH_ERROR_TEXT,
  NATIVE_ORIGIN_LABEL,
  NATIVE_SOURCE_LABEL,
  NATIVE_STATUS_META,
  type NativeLaunchDraft,
  type NativeLaunchSupport,
  nativeBlockText,
  nativeDraftOf,
  nativeLaunchSupport,
  nativeResultReasonText,
  newNodeLaunchFields,
  persistenceText,
  resolvePresetBrand,
  resultEvidence,
  type SwarmChoice,
  sessionOnlyRoute,
  sideEffectTexts,
  slashLineError,
  swarmChoice,
  swarmValue,
  unavailableTexts,
} from '../../src/renderer/src/native-controls-view.ts'
import { CLAUDE_NATIVE, CODEX_NATIVE, KIMI_NATIVE } from '../../src/shared/native-capabilities.ts'
import {
  NATIVE_COMMAND_BLOCKS,
  NATIVE_COMMAND_MAX_BYTES,
  type NativeCatalog,
  type NativeCommandOrigin,
  type NativeCommandStatus,
  type NativeLaunchControl,
  parseNativeCommandLine,
} from '../../src/shared/native-controls.ts'

const CJK = /[\u4e00-\u9fff]/
const ALL_LAUNCH: NativeLaunchSupport = { effort: true, swarm: true }
const CLAUDE_LAUNCH = nativeLaunchSupport('claude')
const KIMI_LAUNCH = nativeLaunchSupport('kimi')
const GEMINI_LAUNCH = nativeLaunchSupport('gemini')
const SWARM_UNSUPPORTED = 'CLI 不接受该命令的这些参数（/swarm 仅接受 on 或 off）'
const NOT_OBSERVED = 'Not observed yet; `studio commands <target> --observe` reads the CLI palette.'

const link = (id: string, base_preset_id: string | null = null) => ({ id, base_preset_id })
const draft = (effort = '', swarm: SwarmChoice = 'default') => ({ effort, swarm })

const launchControl = (
  syntax: string,
  values: string[] | null = null,
  source: NativeLaunchControl['source'] = 'capability'
): NativeLaunchControl => ({ syntax, values, source })

const emptyLaunch = (patch: Partial<NativeCatalog['launch']> = {}): NativeCatalog['launch'] => ({
  model: null,
  effort: null,
  swarm: null,
  ...patch,
})

const commandInfo = (name: string, persistence: string | null = null) => ({
  name,
  argument_hint: null,
  description: null,
  origin: 'capability' as const,
  persistence,
})

const codedError = (code: string) => Object.assign(new Error('English kernel detail'), { code })

const persistentEffect = (brand: 'claude' | 'codex', index: number): string => {
  const native = brand === 'claude' ? CLAUDE_NATIVE : CODEX_NATIVE
  const effect = native.persistent_commands?.[index]?.effect
  if (!effect) throw new Error(`missing persistent effect for ${brand}[${index}]`)
  return effect
}

const unavailableRows = (observed: boolean, items: Array<[string, string]>) => {
  const unavailable = items.map(([what, reason]) => ({ what, reason }))
  return unavailableTexts({ unavailable }, observed)
}

describe('preset brand and launch support', () => {
  it('resolves built-ins, aliases, alias chains, missing bases and terminates on cycles', () => {
    const presets = [
      link('claude'),
      link('work-claude', 'claude'),
      link('review-claude', 'work-claude'),
      link('team-kimi', 'kimi'),
    ]
    expect(resolvePresetBrand(presets, 'claude')).toBe('claude')
    expect(resolvePresetBrand(presets, 'work-claude')).toBe('claude')
    expect(resolvePresetBrand(presets, 'review-claude')).toBe('claude')
    expect(resolvePresetBrand(presets, 'team-kimi')).toBe('kimi')
    expect(resolvePresetBrand(presets, 'codex')).toBe('codex')
    const cycle = [link('loop-a', 'loop-b'), link('loop-b', 'loop-a'), link('self', 'self')]
    expect(resolvePresetBrand(cycle, 'loop-a')).toBe('loop-a')
    expect(resolvePresetBrand(cycle, 'loop-b')).toBe('loop-b')
    expect(resolvePresetBrand(cycle, 'self')).toBe('self')
  })

  it('reports launch support per brand and lists only supported options in the hint', () => {
    expect(nativeLaunchSupport('claude')).toEqual({ effort: true, swarm: false })
    expect(nativeLaunchSupport('codex')).toEqual({ effort: true, swarm: false })
    expect(nativeLaunchSupport('kimi')).toEqual({ effort: false, swarm: true })
    expect(nativeLaunchSupport('gemini')).toEqual({ effort: false, swarm: false })
    expect(nativeLaunchSupport('custom-cli')).toEqual({ effort: false, swarm: false })
    const claude = customCommandHint(CLAUDE_LAUNCH)
    const kimi = customCommandHint(KIMI_LAUNCH)
    const gemini = customCommandHint(GEMINI_LAUNCH)
    expect(claude).toBe('使用自定义启动指令时，权限模式、模型、推理强度与 Session ID 由指令决定')
    expect(claude).not.toContain('Swarm')
    expect(kimi).toContain('权限模式、模型、Swarm')
    expect(kimi).not.toContain('推理强度')
    expect(gemini).toBe('使用自定义启动指令时，权限模式、模型与 Session ID 由指令决定')
    expect(gemini).not.toMatch(/推理强度|Swarm/)
    for (const hint of [claude, kimi, gemini]) expect(hint).toContain('Session ID')
  })
})

describe('launch draft and launch fields', () => {
  it('round trips swarm choices and trims effort in nativeDraftOf', () => {
    const choices: SwarmChoice[] = ['default', 'on', 'off']
    expect(choices.map((choice) => swarmChoice(swarmValue(choice)))).toEqual(choices)
    const flags = [true, false, null, undefined]
    expect(flags.map(swarmChoice)).toEqual(['on', 'off', 'default', 'default'])
    expect(flags.map((value) => swarmValue(swarmChoice(value)))).toEqual([true, false, null, null])
    const defaults = [DEFAULT_NATIVE_DRAFT, DEFAULT_NATIVE_DRAFT]
    expect([null, undefined].map(nativeDraftOf)).toEqual(defaults)
    expect(nativeDraftOf({ effort: '  high  ', swarm: false })).toEqual(draft('high', 'off'))
    expect(nativeDraftOf({ effort: '   ', swarm: null })).toEqual(DEFAULT_NATIVE_DRAFT)
  })

  it('newNodeLaunchFields keeps explicit supported values and drops the rest', () => {
    const trimmed = draft(' xhigh ', 'on')
    expect(newNodeLaunchFields(DEFAULT_NATIVE_DRAFT, ALL_LAUNCH, false)).toEqual({})
    expect(newNodeLaunchFields(draft('   '), ALL_LAUNCH, false)).toEqual({})
    expect(newNodeLaunchFields(trimmed, CLAUDE_LAUNCH, false)).toEqual({ effort: 'xhigh' })
    expect(newNodeLaunchFields(draft('high', 'on'), KIMI_LAUNCH, false)).toEqual({ swarm: true })
    expect(newNodeLaunchFields(draft('', 'off'), KIMI_LAUNCH, false)).toEqual({ swarm: false })
    expect(newNodeLaunchFields(draft('low', 'on'), GEMINI_LAUNCH, false)).toEqual({})
    expect(newNodeLaunchFields(draft('high', 'on'), ALL_LAUNCH, true)).toEqual({})
  })

  it('changedLaunchFields emits only diffs, clears with null and honors support', () => {
    const baseline = draft('high', 'on')
    const diff = (next: NativeLaunchDraft, support = ALL_LAUNCH, custom = false) =>
      changedLaunchFields(next, baseline, support, custom)
    expect(diff(draft(' high ', 'on'))).toEqual({})
    expect(diff(draft(' low ', 'on'))).toEqual({ effort: 'low' })
    expect(diff(draft('high', 'off'))).toEqual({ swarm: false })
    expect(diff(draft('   ', 'default'))).toEqual({ effort: null, swarm: null })
    expect(diff(draft('', 'on'))).toEqual({ effort: null })
    expect(diff(draft('high', 'default'))).toEqual({ swarm: null })
    expect(diff(draft('', 'default'), GEMINI_LAUNCH)).toEqual({})
    expect(diff(draft('', 'default'), ALL_LAUNCH, true)).toEqual({})
    const fromDefault = (support: NativeLaunchSupport) =>
      changedLaunchFields(draft('low', 'on'), DEFAULT_NATIVE_DRAFT, support, false)
    expect(fromDefault(CLAUDE_LAUNCH)).toEqual({ effort: 'low' })
    expect(fromDefault(KIMI_LAUNCH)).toEqual({ swarm: true })
    expect(fromDefault(GEMINI_LAUNCH)).toEqual({})
  })

  it('catalogEffortValues requires the same brand and a non-empty list', () => {
    const withEffort = (effort: NativeLaunchControl | null) => ({
      brand: 'claude',
      launch: emptyLaunch({ effort }),
    })
    const listed = launchControl('--effort <level>', ['low', 'high'], 'help')
    const found = catalogEffortValues(withEffort(listed), 'claude')
    expect(found).toEqual({ values: ['low', 'high'], source: 'help' })
    expect(catalogEffortValues(withEffort(listed), 'codex')).toBeNull()
    const empty = launchControl('--effort', [])
    const unverified = launchControl('--effort', null)
    expect(catalogEffortValues(withEffort(empty), 'claude')).toBeNull()
    expect(catalogEffortValues(withEffort(unverified), 'claude')).toBeNull()
    expect(catalogEffortValues(withEffort(null), 'claude')).toBeNull()
    expect(catalogEffortValues(null, 'claude')).toBeNull()
  })
})

describe('error formatting', () => {
  it.each([
    ['custom_command', '自定义启动指令自带启动参数，不能再设置推理强度或 Swarm'],
    ['unsupported', '所选 CLI 不支持该启动选项'],
    ['invalid_value', '推理强度须以小写字母开头，只含小写字母、数字、- 或 _'],
    ['unsupported_value', '所选 CLI 或模型不支持该推理强度'],
    ['future_reason', '启动选项无效'],
  ])('formatNativeLaunchError maps native_launch.%s to exact Chinese', (reason, text) => {
    expect(formatNativeLaunchError(codedError(`native_launch.${reason}`))).toBe(text)
    expect(formatNativeLaunchError({ code: `native_launch.${reason}` })).toBe(text)
  })

  it('formatNativeLaunchError returns null for errors without the native_launch. prefix', () => {
    const reasons = Object.keys(NATIVE_LAUNCH_ERROR_TEXT).sort().join()
    expect(reasons).toBe('custom_command,invalid_value,unsupported,unsupported_value')
    const nonLaunch = [new Error('native_launch.unsupported'), codedError('native_command.other')]
    const others = [...nonLaunch, 'native_launch.unsupported', { code: 42 }, null, undefined]
    for (const error of others) expect(formatNativeLaunchError(error)).toBeNull()
  })

  it.each([
    ['native_command.permission', '无权向该 Agent 发送原生命令'],
    ['native_command.invalid_line', '原生命令须是以 / 开头的单行命令，且不含控制字符'],
    ['native_command.not_found', '找不到该 Agent，它可能已被删除'],
    ['pasted_before_blocker', '命令已粘贴但未提交，请检查终端'],
    ['native_command.timeout', '原生命令未发送'],
  ])('formatNativeCommandError maps %s to Chinese', (code, text) => {
    expect(formatNativeCommandError(codedError(code))).toBe(text)
    expect(formatNativeCommandError({ code })).toBe(text)
  })

  it('formatNativeCommandError keeps a localized prefix for uncoded and empty errors', () => {
    const keys = Object.keys(NATIVE_COMMAND_ERROR_TEXT).sort().join()
    expect(keys).toBe('invalid_line,not_found,permission')
    const uncoded = new Error('  connection reset  ')
    expect(formatNativeCommandError(uncoded)).toBe('原生命令未发送：connection reset')
    for (const empty of [new Error('   '), null, undefined, '']) {
      expect(formatNativeCommandError(empty)).toBe('原生命令未发送，请稍后重试')
    }
  })
})

describe('command blocks and results', () => {
  it('has Chinese text for every NativeCommandBlock', () => {
    expect(Object.keys(NATIVE_COMMAND_BLOCK_TEXT).sort()).toEqual([...NATIVE_COMMAND_BLOCKS].sort())
    for (const reason of NATIVE_COMMAND_BLOCKS) {
      expect(isNativeCommandBlock(reason), reason).toBe(true)
      expect(NATIVE_COMMAND_BLOCK_TEXT[reason], reason).toMatch(CJK)
    }
    expect(['kernel_english_reason', null].map(isNativeCommandBlock)).toEqual([false, false])
  })

  it('nativeBlockText names allowed arguments and handles unknown brands or reasons', () => {
    const swarmArgs = KIMI_NATIVE.commands?.find((item) => item.name === '/swarm')?.arguments
    expect(allowedArguments('kimi', '/swarm')).toEqual(['on', 'off'])
    expect(allowedArguments('kimi', '/swarm')).toEqual(swarmArgs)
    expect(allowedArguments('claude', '/model')).toBeNull()
    expect(nativeBlockText('unsupported', 'kimi', '/swarm')).toBe(SWARM_UNSUPPORTED)
    const nonPublic = '该 Agent 不是受支持的公开 CLI，不能发送原生命令'
    expect(nativeBlockText('unsupported', 'my-wrapper', '/swarm')).toBe(nonPublic)
    expect(nativeBlockText('busy', 'kimi', '/swarm')).toBe(NATIVE_COMMAND_BLOCK_TEXT.busy)
    const block = (reason: string | null) => nativeBlockText(reason, 'kimi', '/swarm')
    expect(['kernel_english_reason', null].map(block)).toEqual(['命令未发送', '命令未发送'])
    const blockedSwarm = { status: 'blocked' as const, reason: 'unsupported', command: '/swarm' }
    expect(nativeResultReasonText(blockedSwarm, 'kimi')).toBe(SWARM_UNSUPPORTED)
  })

  it.each<[NativeCommandStatus, string | null, string, string | null]>([
    ['blocked', 'draft_pending', 'claude', '该 Agent 有未发送的输入，请先发送或清空'],
    ['awaiting_input', null, 'kimi', '请在终端中作答，Studio 不会自动选择或确认'],
    ['sent', 'process_replaced', 'claude', '发送后 CLI 进程已被替换，之后的输出不归属于这条命令'],
    [
      'awaiting_input',
      'pasted_before_blocker',
      'claude',
      '命令已进入 CLI 输入框但未提交，请在终端清除它或先回答 CLI',
    ],
    ['rejected', 'Unknown command: /foo', 'claude', '命令被 CLI 拒绝，详见下方 CLI 输出'],
    ['sent', null, 'codex', '已输入命令，屏幕上尚未看到生效确认'],
    ['applied', null, 'codex', null],
  ])('nativeResultReasonText explains %s (%s)', (status, reason, brand, text) => {
    expect(nativeResultReasonText({ status, reason, command: '/model' }, brand)).toBe(text)
  })

  it('labels every status, command origin and launch source in Chinese', () => {
    const origins: NativeCommandOrigin[] = ['capability', 'help', 'observed']
    const sources: NativeLaunchControl['source'][] = ['capability', 'help', 'catalog']
    const statuses = Object.keys(NATIVE_STATUS_META).sort().join()
    expect(statuses).toBe('applied,awaiting_input,blocked,rejected,sent')
    for (const { label } of Object.values(NATIVE_STATUS_META)) expect(label).toMatch(CJK)
    for (const origin of origins) expect(NATIVE_ORIGIN_LABEL[origin]).toMatch(CJK)
    for (const source of sources) expect(NATIVE_SOURCE_LABEL[source]).toMatch(CJK)
    expect(NATIVE_STATUS_META.applied.tone).toBe('success')
    expect(NATIVE_STATUS_META.rejected.tone).toBe('danger')
  })
})

describe('persistence, slash input and session-only routes', () => {
  it.each([
    ['claude', '/model', '可能把该模型保存为新 Claude Code 会话的默认值'],
    ['claude', '/effort', '可能把推理强度保存为新 Claude Code 会话的默认值'],
    ['codex', '/fast', '会把快速档位保存到 Codex 配置'],
    ['kimi', '/model', '在选择器中按 Enter 会保存到 Kimi 配置，按 Alt+S 仅对本会话生效'],
    ['gemini', '/model', '可能保存为该 CLI 的默认设置'],
    ['claude', '/compact', '可能保存为该 CLI 的默认设置'],
  ])('persistenceText(%s, %s)', (brand, name, text) => {
    expect(persistenceText(brand, name)).toBe(text)
  })

  it('sideEffectTexts maps capability effects to Chinese and keeps unknown ones verbatim', () => {
    const claudeEffort = persistentEffect('claude', 1)
    const codexFast = persistentEffect('codex', 0)
    const codexText = '会把快速档位保存到 Codex 配置'
    const unknown = 'Saved custom profile to user settings.'
    expect(sideEffectTexts('claude', [claudeEffort, unknown])).toEqual([
      { text: '可能把推理强度保存为新 Claude Code 会话的默认值', verbatim: false },
      { text: unknown, verbatim: true },
    ])
    expect(sideEffectTexts('codex', [codexFast])).toEqual([{ text: codexText, verbatim: false }])
    expect(sideEffectTexts('gemini', [codexFast])).toEqual([{ text: codexFast, verbatim: true }])
  })

  it('slashLineError validates slash input, UTF-8 byte limit and flag-like tails', () => {
    const invalidLine = '命令须为单行，名称只含字母、数字和 . _ : -，且不超过 512 字节'
    const maxLine = `/model ${'a'.repeat(NATIVE_COMMAND_MAX_BYTES - '/model '.length)}`
    const multibyte = `/model ${'模'.repeat(170)}`
    expect(multibyte.length).toBeLessThan(NATIVE_COMMAND_MAX_BYTES)
    const cases: Array<[string, string | null]> = [
      ['', null],
      ['/model gpt-5 --reasoning=xhigh', null],
      [maxLine, null],
      ['model opus', '原生命令以 / 开头'],
      ['/model\nopus', invalidLine],
      ['/model opus\r', invalidLine],
      ['/model \u0007opus', invalidLine],
      ['/model\u007f', invalidLine],
      [`${maxLine}a`, invalidLine],
      [multibyte, invalidLine],
    ]
    for (const [line, expected] of cases) expect(slashLineError(line), line).toBe(expected)
    const flagged = parseNativeCommandLine('/model gpt-5 --reasoning=xhigh')
    expect(flagged).toEqual({ name: '/model', tail: 'gpt-5 --reasoning=xhigh' })
  })

  it('linePersistence and sessionOnlyRoute depend on catalog entries', () => {
    const effect = persistentEffect('claude', 0)
    const model = launchControl('--model <model>')
    const effort = launchControl('--effort <level>', ['low', 'high'])
    const launch = emptyLaunch({ model, effort })
    const catalog = { commands: [commandInfo('/model', effect), commandInfo('/status')], launch }
    expect(linePersistence(catalog, '/model claude-opus-4-6')).toEqual({ name: '/model', effect })
    for (const line of ['/status', '/unknown', 'model opus']) {
      expect(linePersistence(catalog, line), line).toBeNull()
    }
    expect(linePersistence(null, '/model opus')).toBeNull()
    const modelRoute = sessionOnlyRoute(catalog, '/model')
    const effortRoute = sessionOnlyRoute(catalog, '/effort')
    expect(modelRoute).toEqual({ label: '模型', syntax: '--model <model>' })
    expect(effortRoute).toEqual({ label: '推理强度', syntax: '--effort <level>' })
    expect(sessionOnlyRoute({ launch: emptyLaunch() }, '/model')).toBeNull()
    expect(sessionOnlyRoute(null, '/effort')).toBeNull()
    expect(sessionOnlyRoute(catalog, '/fast')).toBeNull()
  })
})

describe('unavailable sources and launch state', () => {
  it('unavailableTexts localizes rows, collapses duplicates and hides English reasons', () => {
    const helpFailed = 'The trusted CLI help could not be read.'
    const customFlags = 'A custom startup command keeps its own flags.'
    const noObserve = 'Live command observation is not available in this build.'
    const http503 = 'Unexpected HTTP 503 from catalog endpoint.'
    const otherNote = 'Another custom command note.'
    const before = unavailableRows(false, [
      ['live command list', 'busy'],
      ['live command list', NOT_OBSERVED],
      ['live command list', NOT_OBSERVED],
      ['CLI help', helpFailed],
      ['launch options', customFlags],
      ['launch options', otherNote],
      ['model catalog', http503],
    ])
    const rows = (items: typeof before) => items.map((row) => [row.kind, row.label, row.reason])
    expect(rows(before)).toEqual([
      ['live command list', '实时命令列表', NATIVE_COMMAND_BLOCK_TEXT.busy],
      ['live command list', '实时命令列表', '尚未观察，可点击观察命令列表读取'],
      ['CLI help', 'CLI 帮助', '暂时无法读取'],
      ['launch options', '启动选项', '自定义启动指令自带启动参数'],
      ['model catalog', '部分信息', '暂时无法读取'],
    ])
    expect(new Set(before.map((row) => row.key)).size).toBe(before.length)
    const after = unavailableRows(true, [['live command list', noObserve]])
    expect(rows(after)).toEqual([['live command list', '实时命令列表', '本次未能读取命令面板']])
    expect(after[0]?.key).toBe('live command list\u0000本次未能读取命令面板')
    const english = [NOT_OBSERVED, helpFailed, customFlags, noObserve, http503, otherNote]
    for (const row of [...before, ...after]) {
      expect(row.label).toMatch(CJK)
      expect(row.reason).toMatch(CJK)
      const shown = `${row.label}${row.reason}${row.key}`
      for (const detail of english) expect(shown).not.toContain(detail)
    }
  })

  it('shows only CLI screen lines as output, never a kernel note', () => {
    const lines = ['❯ /model', 'Set model to opus']
    const evidenceOf = (status: NativeCommandStatus, reason: string | null) =>
      resultEvidence({ status, reason, evidence: lines })
    expect(evidenceOf('applied', null)).toEqual(lines)
    expect(evidenceOf('awaiting_input', 'Select model')).toEqual(lines)
    expect(evidenceOf('blocked', 'busy')).toEqual([])
    expect(evidenceOf('awaiting_input', 'pasted_before_blocker')).toEqual([])
  })

  it('launchSyntaxText localizes the env swarm switch and keeps flags verbatim', () => {
    const swarm = launchControl(
      'launch environment KIMI_CODE_SWARM=1 (on) / KIMI_CODE_SWARM=0 (off)'
    )
    expect(launchSyntaxText('swarm', swarm, 'kimi')).toBe(
      '环境变量 KIMI_CODE_SWARM=1（开启）/ KIMI_CODE_SWARM=0（关闭）'
    )
    expect(launchSyntaxText('swarm', swarm, 'unknown-cli')).toBe(swarm.syntax)
    const effort = launchControl('--config model_reasoning_effort=<level>')
    expect(launchSyntaxText('effort', effort, 'codex')).toBe(effort.syntax)
  })

  it('launchStateText renders booleans, defaults and trimmed values', () => {
    expect(launchStateText(true)).toBe('开启')
    expect(launchStateText(false)).toBe('关闭')
    expect(launchStateText(null)).toBe('默认')
    expect(launchStateText(undefined)).toBe('默认')
    expect(launchStateText('   ')).toBe('默认')
    expect(launchStateText('  high  ')).toBe('high')
  })
})
