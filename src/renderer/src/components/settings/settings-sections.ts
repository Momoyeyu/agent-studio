import type { RuntimeSyncFailure, SkillStatus } from '../../../../shared/types.ts'

export type SettingsSectionId =
  | 'general'
  | 'appearance'
  | 'terminal'
  | 'voice'
  | 'presets'
  | 'llm'
  | 'recovery'
  | 'archived-tasks'
  | 'about'

export interface SettingsSectionMeta {
  id: SettingsSectionId
  group: string | null
  label: string
  subtitle: string
  keywords: string[]
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: 'general',
    group: '偏好',
    label: '通用',
    subtitle: '管理全局协作 Skill 与 CLI 安装、桌面通知与默认视图',
    keywords: [
      'general',
      'skill',
      'agent-studio',
      '安装',
      '全局',
      '提醒',
      '通知',
      '桌面通知',
      '角标',
      'dock',
      'notification',
      '引导',
      '上手',
      '启动提示',
      '视图',
    ],
  },
  {
    id: 'appearance',
    group: '偏好',
    label: '外观',
    subtitle: '主题配色与面板布局偏好',
    keywords: [
      'appearance',
      'theme',
      'dark',
      'light',
      '深色',
      '浅色',
      '主题',
      '侧栏',
      '宽度',
      '关键结果',
    ],
  },
  {
    id: 'terminal',
    group: '偏好',
    label: '终端与快捷键',
    subtitle: '查看工作台、终端行编辑与 Agent CLI 的常用键位',
    keywords: [
      'terminal',
      'keyboard',
      'shortcut',
      'hotkey',
      '快捷键',
      '键位',
      '复制',
      '粘贴',
      '换行',
    ],
  },
  {
    id: 'voice',
    group: '偏好',
    label: '语音输入',
    subtitle: '本地离线语音识别与可选润色',
    keywords: ['voice', 'asr', 'speech', 'polish', '语音', '识别', '润色', '听写'],
  },
  {
    id: 'presets',
    group: 'Agent 与 CLI',
    label: 'CLI 预设与别名',
    subtitle: '查看内置 CLI 能力，管理自定义启动别名',
    keywords: [
      'preset',
      'alias',
      'cli',
      'command',
      'claude',
      'codex',
      'gemini',
      '别名',
      '命令',
      '启动参数',
    ],
  },
  {
    id: 'llm',
    group: 'Agent 与 CLI',
    label: '模型服务',
    subtitle: '配置你自己的 OpenAI 兼容模型服务',
    keywords: ['llm', 'byok', 'api', 'key', 'openai', 'base url', 'model', '模型', '接口', '密钥'],
  },
  {
    id: 'recovery',
    group: 'Agent 与 CLI',
    label: '启动与恢复',
    subtitle: '应用重启后的会话恢复、中断续跑与空闲自动休眠',
    keywords: [
      'recovery',
      'startup',
      'restore',
      'continue',
      'sleep',
      '恢复',
      '续跑',
      '中断',
      '重试',
      '休眠',
      '自动休眠',
      '空闲',
    ],
  },
  {
    id: 'archived-tasks',
    group: '偏好',
    label: '已归档任务',
    subtitle: '将已归档的任务恢复到原分组',
    keywords: ['archive', '归档', '任务', '恢复任务'],
  },
  {
    id: 'about',
    group: null,
    label: '关于',
    subtitle: '版本信息、开源许可与问题反馈',
    keywords: ['about', 'version', 'license', 'mit', 'github', '版本', '许可', '反馈', '内核'],
  },
]

export const SETTINGS_SECTION_IDS: readonly SettingsSectionId[] = SETTINGS_SECTIONS.map((s) => s.id)

// Light-theme text-faint is only ~2.7:1 on bg-panel; lift light captions to ink/55 (~3.4:1)
// so 11px Chinese labels stay legible while remaining subordinate to text-muted nav items.
export const SETTINGS_SIDEBAR_CLASSES = {
  group: 'mt-8 first:mt-2',
  groupLabel:
    'px-2.5 pt-0.5 pb-2 text-[11px] leading-4 font-normal tracking-[0.08em] text-faint [[data-theme=light]_&]:text-ink/55 select-none',
  groupItems: 'space-y-0.5',
  ungrouped: 'mt-8 space-y-0.5 border-t border-line pt-3',
  navItem:
    'flex h-8 w-full cursor-default items-center rounded-[var(--as-radius-sm)] px-2.5 text-left text-[13.5px] leading-5 font-normal transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-focus-ring',
  navItemActive: 'bg-selected font-medium text-ink',
  navItemInactive: 'text-muted hover:bg-fill-1 hover:text-ink',
} as const

export const isSettingsSectionId = (value: unknown): value is SettingsSectionId =>
  typeof value === 'string' && (SETTINGS_SECTION_IDS as readonly string[]).includes(value)

export const getSettingsSection = (id: SettingsSectionId): SettingsSectionMeta =>
  SETTINGS_SECTIONS.find((s) => s.id === id) ?? {
    id,
    group: null,
    label: id,
    subtitle: '',
    keywords: [],
  }

export const filterSettingsSections = (query: string): SettingsSectionMeta[] => {
  const q = query.trim().toLowerCase()
  if (!q) return [...SETTINGS_SECTIONS]
  return SETTINGS_SECTIONS.filter((section) => {
    if (section.label.toLowerCase().includes(q)) return true
    return section.keywords.some((keyword) => keyword.toLowerCase().includes(q))
  })
}

export const SKILL_PROMPT_DISMISSED_KEY = 'agent-studio-skill-prompt-dismissed'

export const isSkillStartupPromptEnabled = (raw: string | null): boolean => raw !== '1'

export const serializeSkillStartupPromptEnabled = (enabled: boolean): string =>
  enabled ? '0' : '1'

export {
  type AliasFormState,
  type AliasFormValidation,
  aliasFormFromPreset,
  createEmptyAliasForm,
  isAliasFormDirty,
  validateAliasForm,
} from './settings-alias-form.ts'

export {
  formatSkillHashLabel,
  groupSkillInstallTargets,
  type SkillInstallDirectoryRow,
  type SkillInstallDirectoryState,
  type SkillInstallTargetsSummary,
  shortenHomePath,
} from './skill-install-targets.ts'

export const SKILL_INSTALL_COMMAND = 'studio skill install'

export const hasSkillSyncFailure = (skillStatus: SkillStatus | null | undefined): boolean =>
  Boolean(
    skillStatus &&
      (skillStatus.sync_errors.length > 0 ||
        skillStatus.cli_shim.failures.length > 0 ||
        !skillStatus.cli_shim.up_to_date)
  )

export const isSkillSyncHealthy = (skillStatus: SkillStatus | null | undefined): boolean =>
  Boolean(
    skillStatus?.up_to_date &&
      skillStatus.cli_shim.up_to_date &&
      skillStatus.sync_errors.length === 0 &&
      skillStatus.cli_shim.failures.length === 0
  )

export const collectSkillSyncFailures = (
  skillStatus: SkillStatus | null | undefined
): RuntimeSyncFailure[] => {
  if (!skillStatus) return []
  const seen = new Set<string>()
  const failures: RuntimeSyncFailure[] = []
  for (const failure of [...skillStatus.sync_errors, ...skillStatus.cli_shim.failures]) {
    const key = `${failure.path}\0${failure.error}`
    if (seen.has(key)) continue
    seen.add(key)
    failures.push(failure)
  }
  if (failures.length === 0 && !skillStatus.cli_shim.up_to_date) {
    failures.push({
      path: skillStatus.cli_shim.bin_dir,
      error: 'CLI shim 尚未同步到最新版本',
    })
  }
  return failures
}

export const formatRecoveryPhaseLabel = (
  phase: 'idle' | 'running' | 'completed' | 'cancelled' | null | undefined
): string => {
  switch (phase) {
    case 'running':
      return '正在恢复'
    case 'completed':
      return '已完成'
    case 'cancelled':
      return '已取消'
    default:
      return '空闲'
  }
}

export const DEFAULT_AUTO_SLEEP_IDLE_MINUTES = 10

export const normalizeAutoSleepIdleMinutes = (
  value: unknown,
  fallback = DEFAULT_AUTO_SLEEP_IDLE_MINUTES
): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback)

const DECIMAL_MINUTES_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)$/

export const parseAutoSleepMinutesInput = (raw: string): number | null => {
  const trimmed = raw.trim()
  if (!DECIMAL_MINUTES_PATTERN.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isFinite(value) ? value : null
}

export const formatAutoSleepIdleMinutes = (value: unknown): string =>
  String(normalizeAutoSleepIdleMinutes(value))

export interface AutoSleepMinutesCommit {
  minutes: number
  draft: string
  shouldSave: boolean
}

export const resolveAutoSleepMinutesCommit = (
  raw: string,
  current: unknown
): AutoSleepMinutesCommit => {
  const currentMinutes = normalizeAutoSleepIdleMinutes(current)
  const parsed = parseAutoSleepMinutesInput(raw)
  if (parsed === null) {
    return {
      minutes: currentMinutes,
      draft: formatAutoSleepIdleMinutes(currentMinutes),
      shouldSave: false,
    }
  }
  return {
    minutes: parsed,
    draft: formatAutoSleepIdleMinutes(parsed),
    shouldSave: parsed !== currentMinutes,
  }
}
