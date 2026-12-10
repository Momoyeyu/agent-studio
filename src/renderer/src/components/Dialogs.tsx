import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  FileText,
  FolderOpen,
  Link2,
  Loader2,
  Plus,
  RotateCw,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  Button,
  Combobox,
  type ComboboxOption,
  cn,
  Field,
  IconButton,
  Input,
  Modal,
  SegmentedControl,
  Select,
  Switch,
  Textarea,
  useToast,
} from '@/ui'
import {
  findResidualSessionResume,
  stripSessionResumeArgs,
} from '../../../shared/handoff-command.ts'
import {
  formatShortSessionId,
  PUBLIC_CLI_CAPABILITIES,
  permissionModesForPreset,
  preferredPermissionMode,
  splitCommandLine,
} from '../../../shared/presets.ts'
import type {
  AgentNode,
  CommandPreset,
  DiscoveredModel,
  NodeHandoffState,
  NodeRole,
  PermissionMode,
  RecoverySettings,
  SkillStatus,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { AppTheme } from '../theme.ts'
import { BrandMark, CliIcon } from './icons.tsx'

export { ConfirmDialog, Modal } from '@/ui'

const errorMessage = (err: unknown) => {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim()
}

const FormError = ({ message }: { message: string }) => {
  if (!message) return null
  return (
    <p role="alert" className="rounded-as-sm bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger">
      {message}
    </p>
  )
}

export const PresetPicker = ({
  id,
  presets,
  value,
  onChange,
}: {
  id?: string
  presets: CommandPreset[]
  value: string
  onChange: (id: string) => void
}) => {
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  const builtins = presets.filter((p) => p.is_builtin)
  const aliases = presets.filter((p) => !p.is_builtin)
  const ordered = [...builtins, ...aliases]
  const selectedValue = ordered.some((p) => p.id === value) ? value : (ordered[0]?.id ?? '')

  const move = (currentId: string, delta: number) => {
    if (ordered.length === 0) return
    const idx = Math.max(
      0,
      ordered.findIndex((p) => p.id === currentId)
    )
    const next = ordered[(idx + delta + ordered.length) % ordered.length]
    if (!next) return
    onChange(next.id)
    itemRefs.current.get(next.id)?.focus()
  }

  const renderButton = (preset: CommandPreset) => {
    const selected = preset.id === selectedValue
    const commandLine = [preset.command, ...preset.args].join(' ')
    return (
      // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup picker uses roving radio buttons
      <button
        key={preset.id}
        ref={(el) => {
          if (el) itemRefs.current.set(preset.id, el)
          else itemRefs.current.delete(preset.id)
        }}
        type="button"
        role="radio"
        aria-checked={selected}
        tabIndex={selected ? 0 : -1}
        title={preset.is_builtin ? preset.display_name : `${preset.display_name} · ${commandLine}`}
        onClick={() => onChange(preset.id)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault()
            move(preset.id, 1)
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault()
            move(preset.id, -1)
          }
        }}
        className={cn(
          'relative flex min-h-[42px] cursor-default items-center gap-2 rounded-[var(--as-radius-sm)] border px-3 text-left text-[13.5px] font-medium transition-colors outline-none select-none',
          'focus-visible:ring-2 focus-visible:ring-focus-ring',
          selected
            ? 'border-accent bg-accent-soft text-ink shadow-xs'
            : 'border-line bg-app text-muted hover:border-line-strong hover:bg-fill-1 hover:text-ink'
        )}
      >
        <CliIcon presetId={preset.id} presets={presets} size={20} />
        <span className="min-w-0 flex-1 truncate">{preset.display_name}</span>
        {selected && (
          <Check
            size={11}
            strokeWidth={2.5}
            aria-hidden="true"
            className="absolute top-1 right-1 text-accent"
          />
        )}
      </button>
    )
  }

  return (
    <div id={id} role="radiogroup" aria-label="CLI" className="space-y-2">
      <div className="grid grid-cols-3 gap-2">{builtins.map(renderButton)}</div>
      {aliases.length > 0 && (
        <>
          <p className="pt-1 text-[12px] font-medium text-faint select-none">自定义 Alias</p>
          <div className="as-scroll grid max-h-[144px] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
            {aliases.map(renderButton)}
          </div>
        </>
      )}
    </div>
  )
}

interface DiscoveredModelMetadata {
  label?: string
  description?: string
}

const toModelOption = (model: DiscoveredModel): ComboboxOption => {
  const meta = model as DiscoveredModel & DiscoveredModelMetadata
  const label = typeof meta.label === 'string' && meta.label.trim() ? meta.label.trim() : undefined
  const description =
    typeof meta.description === 'string' && meta.description.trim()
      ? meta.description.trim()
      : undefined
  const source = String(model.source)
  const tag =
    source === 'config' || source === 'recent' || source === 'builtin' ? source : 'builtin'
  return { value: model.id, label, description, tag }
}

export const ModelCombobox = ({
  id,
  presetId,
  value,
  onChange,
  disabled = false,
}: {
  id?: string
  presetId: string
  value: string
  onChange: (model: string) => void
  disabled?: boolean
}) => {
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [defaultModel, setDefaultModel] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    if (!presetId) {
      setModels([])
      setDefaultModel(null)
      return
    }
    api
      .listModels(presetId)
      .then((res) => {
        if (cancelled) return
        setModels(res.models)
        setDefaultModel(res.default_model)
      })
      .catch(() => {
        if (cancelled) return
        setModels([])
        setDefaultModel(null)
      })
    return () => {
      cancelled = true
    }
  }, [presetId])

  const options = useMemo(() => models.map(toModelOption), [models])

  return (
    <Field label="模型" htmlFor={id}>
      <Combobox
        id={id}
        aria-label="模型"
        placeholder={defaultModel || '默认模型'}
        value={value}
        onChange={onChange}
        options={options}
        disabled={disabled}
        allowCustom
        customTag="custom"
        countLabel="models"
        emptyMessage="输入自定义模型 ID"
      />
    </Field>
  )
}

export const ProjectDialog = ({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
}) => {
  const formId = useId()
  const nameId = useId()
  const dirId = useId()
  const [name, setName] = useState('')
  const [dir, setDir] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const pick = async () => {
    const res = await api.pickDirectory({ title: '选择项目根目录' })
    if (!res.canceled && res.path) {
      setDir(res.path)
      if (!name) setName(res.path.split('/').filter(Boolean).at(-1) ?? '')
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || !dir) return
    setBusy(true)
    setError('')
    try {
      await api.createProject({ name: name.trim(), root_dir: dir })
      onOpenChange(false)
      setName('')
      setDir('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建项目"
      description="关联一个本地目录以组织 Agent 团队与任务。"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!name.trim() || !dir}>
            创建项目
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <Field label="项目名称" htmlFor={nameId} required>
          <Input
            id={nameId}
            placeholder="项目名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="根目录" htmlFor={dirId} required>
          <div className="flex gap-2.5">
            <Input
              id={dirId}
              placeholder="项目根目录"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
            />
            <Button variant="secondary" onClick={() => void pick()} aria-label="选择目录">
              <FolderOpen />
              浏览
            </Button>
          </div>
        </Field>
        <FormError message={error} />
      </form>
    </Modal>
  )
}

const buildResumeExample = (preset: CommandPreset | undefined): string => {
  if (!preset) return 'claude --resume <session-id>'
  const rootId = preset.base_preset_id ?? preset.id
  const caps = PUBLIC_CLI_CAPABILITIES[rootId]
  const launchBase = [preset.command, ...preset.args].join(' ').trim() || preset.command
  const resumeTokens = caps?.resume_args?.('<session-id>') ?? ['--resume', '<session-id>']
  return `${launchBase} ${resumeTokens.join(' ')}`
}

const StartupCommandSection = ({
  id,
  preset,
  value,
  onChange,
}: {
  id: string
  preset: CommandPreset | undefined
  value: string
  onChange: (value: string) => void
}) => {
  const [expanded, setExpanded] = useState(Boolean(value.trim()))
  const clean = value.trim()
  const example = useMemo(() => buildResumeExample(preset), [preset])

  useEffect(() => {
    if (clean) setExpanded(true)
  }, [clean])

  return (
    <div className="rounded-[var(--as-radius-md)] border border-line bg-fill-1/60">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--as-radius-md)] px-3.5 py-2.5 text-left transition-colors outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <ChevronDown
          size={15}
          strokeWidth={1.9}
          aria-hidden="true"
          className={cn(
            'shrink-0 text-muted transition-transform duration-150',
            !expanded && '-rotate-90'
          )}
        />
        <span className="text-[13px] font-medium text-ink">高级</span>
      </button>

      {expanded && (
        <div className="border-t border-line px-3.5 py-3">
          <Field label="自定义启动指令" htmlFor={id}>
            <div className="flex items-center gap-2">
              <Input
                id={id}
                aria-label="自定义启动指令"
                placeholder={example}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                spellCheck={false}
                className="flex-1 font-mono text-[13px]"
              />
              {clean && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onChange('')}
                  className="shrink-0 text-muted"
                >
                  清除
                </Button>
              )}
            </div>
          </Field>
        </div>
      )}
    </div>
  )
}

const SessionIdField = ({
  id,
  label,
  preset,
  value,
  onChange,
  disabled = false,
}: {
  id?: string
  label: string
  preset: CommandPreset | undefined
  value: string
  onChange: (value: string) => void
  disabled?: boolean
}) => {
  const rootId = preset?.base_preset_id ?? preset?.id
  const caps = rootId ? PUBLIC_CLI_CAPABILITIES[rootId] : undefined
  const resumePreview = caps?.resume_args?.(value.trim() || '<session-id>').join(' ')

  return (
    <Field
      label={label}
      htmlFor={id}
      hint={
        resumePreview ? (
          <span title={resumePreview} className="break-all font-mono text-[11.5px]">
            启动参数：{resumePreview}
          </span>
        ) : (
          '当前 CLI 未配置会话恢复参数'
        )
      }
    >
      <Input
        id={id}
        aria-label={label}
        spellCheck={false}
        placeholder="留空开启新会话"
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        className="font-mono text-[13px]"
      />
    </Field>
  )
}

export const TaskDialog = ({
  open,
  onOpenChange,
  presets,
  onCreate,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  presets: CommandPreset[]
  onCreate: (input: {
    name: string
    root_name: string
    preset_id: string
    mode: PermissionMode
    model: string | null
    startup_command: string | null
    session_id: string | null
  }) => Promise<void>
}) => {
  const formId = useId()
  const nameId = useId()
  const rootNameId = useId()
  const presetSelectId = useId()
  const modelId = useId()
  const sessionInputId = useId()
  const startupCmdId = useId()
  const defaultPreset = presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'
  const [name, setName] = useState('')
  const [rootName, setRootName] = useState('boss')
  const [presetId, setPresetId] = useState(defaultPreset)
  const [mode, setMode] = useState<PermissionMode>('auto')
  const [model, setModel] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [startupCommand, setStartupCommand] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const modeOptions = useMemo(() => permissionModesForPreset(selectedPreset), [selectedPreset])
  const usingCustomCommand = Boolean(startupCommand.trim())

  useEffect(() => {
    if (open) {
      setPresetId(defaultPreset)
      setRootName('boss')
      setSessionId('')
      setStartupCommand('')
      setError('')
    }
  }, [open, defaultPreset])

  useEffect(() => {
    if (!modeOptions.some((opt) => opt.id === mode)) {
      setMode(preferredPermissionMode(modeOptions).id)
    }
  }, [modeOptions, mode])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onCreate({
        name: name.trim(),
        root_name: rootName.trim() || 'boss',
        preset_id: presetId,
        mode: usingCustomCommand ? 'default' : mode,
        model: usingCustomCommand ? null : model.trim() || null,
        startup_command: startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : sessionId.trim() || null,
      })
      onOpenChange(false)
      setName('')
      setRootName('boss')
      setModel('')
      setSessionId('')
      setStartupCommand('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建任务"
      description="创建一个独立工作区，并由顶层 Boss（Leader）领导执行。"
      width="max-w-[540px]"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!name.trim()}>
            创建任务
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-2 gap-3.5">
          <Field label="任务名称" htmlFor={nameId} required>
            <Input
              id={nameId}
              placeholder="任务名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="顶层 Boss" htmlFor={rootNameId}>
            <Input
              id={rootNameId}
              placeholder="boss"
              value={rootName}
              onChange={(e) => setRootName(e.target.value)}
            />
          </Field>
        </div>
        <div className="space-y-4">
          <Field label="CLI" htmlFor={presetSelectId}>
            <PresetPicker
              id={presetSelectId}
              presets={presets}
              value={presetId}
              onChange={(id) => {
                setPresetId(id)
                setModel('')
              }}
            />
          </Field>
          <Field label="权限模式">
            <SegmentedControl
              aria-label="权限模式"
              options={modeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
              value={mode}
              onChange={setMode}
              disabled={usingCustomCommand}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3.5">
            <ModelCombobox
              id={modelId}
              presetId={presetId}
              value={model}
              onChange={setModel}
              disabled={usingCustomCommand}
            />
            <SessionIdField
              id={sessionInputId}
              label="Session ID（可选）"
              preset={selectedPreset}
              value={sessionId}
              onChange={setSessionId}
              disabled={usingCustomCommand}
            />
          </div>
          {usingCustomCommand && (
            <p className="text-[12px] text-muted">
              使用自定义启动指令时，权限模式、模型与 Session ID 由指令决定
            </p>
          )}
        </div>
        <StartupCommandSection
          id={startupCmdId}
          preset={selectedPreset}
          value={startupCommand}
          onChange={setStartupCommand}
        />
        <FormError message={error} />
      </form>
    </Modal>
  )
}

export const RecruitDialog = ({
  parentName,
  presets,
  defaultPresetId,
  onClose,
  onSubmit,
}: {
  parentName: string
  presets: CommandPreset[]
  defaultPresetId: string
  onClose: () => void
  onSubmit: (input: {
    name: string
    preset_id: string
    role: NodeRole
    mode: PermissionMode
    model: string | null
    startup_command: string | null
    session_id: string | null
    brief: string | null
  }) => Promise<void>
}) => {
  const formId = useId()
  const nameId = useId()
  const presetSelectId = useId()
  const modelId = useId()
  const sessionInputId = useId()
  const startupCmdId = useId()
  const briefId = useId()
  const [name, setName] = useState('')
  const [presetId, setPresetId] = useState(defaultPresetId)
  const [role, setRole] = useState<NodeRole>('worker')
  const [mode, setMode] = useState<PermissionMode>('full-access')
  const [model, setModel] = useState('')
  const [sessionId, setSessionId] = useState('')
  const [startupCommand, setStartupCommand] = useState('')
  const [brief, setBrief] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const modeOptions = useMemo(() => permissionModesForPreset(selectedPreset), [selectedPreset])
  const usingCustomCommand = Boolean(startupCommand.trim())

  useEffect(() => {
    setPresetId(defaultPresetId)
  }, [defaultPresetId])

  useEffect(() => {
    if (!modeOptions.some((opt) => opt.id === mode)) {
      setMode(preferredPermissionMode(modeOptions).id)
    }
  }, [modeOptions, mode])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit({
        name: name.trim(),
        preset_id: presetId,
        role,
        mode: usingCustomCommand ? 'default' : mode,
        model: usingCustomCommand ? null : model.trim() || null,
        startup_command: startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : sessionId.trim() || null,
        brief: brief.trim() || null,
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title="招聘 Agent"
      description={`由 ${parentName} 直接领导与协作。`}
      width="max-w-[540px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={!name.trim()}>
            招聘
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-2 gap-3.5">
          <Field label="名称" htmlFor={nameId} required>
            <Input
              id={nameId}
              placeholder="名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="角色">
            <SegmentedControl
              aria-label="角色"
              options={[
                { value: 'worker', label: 'Worker' },
                { value: 'leader', label: 'Leader' },
              ]}
              value={role}
              onChange={(v) => setRole(v as NodeRole)}
            />
          </Field>
        </div>
        <div className="space-y-4">
          <Field label="CLI" htmlFor={presetSelectId}>
            <PresetPicker
              id={presetSelectId}
              presets={presets}
              value={presetId}
              onChange={(id) => {
                setPresetId(id)
                setModel('')
              }}
            />
          </Field>
          <Field label="权限模式">
            <SegmentedControl
              aria-label="权限模式"
              options={modeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
              value={mode}
              onChange={setMode}
              disabled={usingCustomCommand}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3.5">
            <ModelCombobox
              id={modelId}
              presetId={presetId}
              value={model}
              onChange={setModel}
              disabled={usingCustomCommand}
            />
            <SessionIdField
              id={sessionInputId}
              label="Session ID（可选）"
              preset={selectedPreset}
              value={sessionId}
              onChange={setSessionId}
              disabled={usingCustomCommand}
            />
          </div>
          {usingCustomCommand && (
            <p className="text-[12px] text-muted">
              使用自定义启动指令时，权限模式、模型与 Session ID 由指令决定
            </p>
          )}
        </div>
        <StartupCommandSection
          id={startupCmdId}
          preset={selectedPreset}
          value={startupCommand}
          onChange={setStartupCommand}
        />
        <Field label="初始任务" htmlFor={briefId}>
          <Textarea
            id={briefId}
            placeholder="初始任务"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </Field>
        <FormError message={error} />
      </form>
    </Modal>
  )
}

export const HireDialog = RecruitDialog

export const SkillSetupDialog = ({
  open,
  status,
  onOpenChange,
  onInstalled,
  onDismissForever,
}: {
  open: boolean
  status: SkillStatus | null
  onOpenChange: (v: boolean) => void
  onInstalled: (next: SkillStatus) => void
  onDismissForever: () => void
}) => {
  const toast = useToast()
  const [installing, setInstalling] = useState(false)
  const [error, setError] = useState('')

  const handleInstall = async () => {
    if (installing) return
    setInstalling(true)
    setError('')
    try {
      await api.installSkill()
      const refreshed = await api.getSkillStatus()
      onInstalled(refreshed)
      toast.success('已全局安装 /agent-studio Skill')
      onOpenChange(false)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setInstalling(false)
    }
  }

  const targets = status?.targets ?? []
  const installedSet = new Set(status?.installed_paths ?? [])

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="全局安装 /agent-studio Skill"
      description="检测到本机尚未完整安装全局 agent-studio Skill。安装后，各个 CLI Agent 才能自动识别团队协作命令与组织规范。"
      width="max-w-[540px]"
      footer={
        <div className="flex w-full items-center justify-between gap-3">
          <button
            type="button"
            onClick={onDismissForever}
            className="cursor-pointer text-[12.5px] text-faint transition-colors hover:text-muted"
          >
            不再提示
          </button>
          <div className="flex items-center gap-2.5">
            <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={installing}>
              稍后安装
            </Button>
            <Button onClick={() => void handleInstall()} loading={installing}>
              <Sparkles />
              一键全局安装 Skill
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3.5 rounded-[var(--as-radius-md)] border border-line bg-fill-1 p-3.5">
          <BrandMark size={34} className="mt-0.5" />
          <p className="text-[13px] leading-relaxed text-muted">
            Agent Studio 坚持零隐藏 Prompt 注入。将{' '}
            <code className="font-mono text-ink">/agent-studio</code> Skill 安装到全局目录后，Claude
            Code、Codex、Gemini、Kimi、Antigravity 等 CLI 均可在终端内直接使用{' '}
            <code className="font-mono text-ink">studio</code> 招募、审查与汇报。
          </p>
        </div>

        {targets.length > 0 && (
          <div className="space-y-1.5">
            <p className="text-[12px] font-medium text-muted">将同步写入以下全局路径</p>
            <ul className="space-y-1 rounded-[var(--as-radius-sm)] border border-line bg-app p-2.5 font-mono text-[12px]">
              {targets.map((target) => {
                const ok = installedSet.has(target)
                const short = target.replace(/^\/(?:Users|home)\/[^/]+/, '~')
                return (
                  <li key={target} className="flex items-center justify-between gap-2 px-1 py-0.5">
                    <span className="truncate text-ink/85">{short}</span>
                    <span
                      className={cn(
                        'shrink-0 rounded-full px-2 py-0.5 font-sans text-[11px] font-medium',
                        ok ? 'bg-success-soft text-success' : 'bg-fill-2 text-muted'
                      )}
                    >
                      {ok ? '已安装' : '待安装'}
                    </span>
                  </li>
                )
              })}
            </ul>
          </div>
        )}

        <FormError message={error} />
      </div>
    </Modal>
  )
}

export const SettingsDialog = ({
  open,
  onOpenChange,
  presets,
  theme,
  onThemeChange,
  skillStatus,
  onSkillStatusChange,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  presets: CommandPreset[]
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
  skillStatus: SkillStatus | null
  onSkillStatusChange: (status: SkillStatus) => void
}) => {
  const toast = useToast()
  const formId = useId()
  const aliasIdField = useId()
  const displayNameField = useId()
  const basePresetField = useId()
  const commandField = useId()
  const [id, setId] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [baseId, setBaseId] = useState('codex')
  const [command, setCommand] = useState('')
  const [error, setError] = useState('')
  const [installingSkill, setInstallingSkill] = useState(false)
  const [busy, setBusy] = useState(false)
  const [recoverySettings, setRecoverySettings] = useState<RecoverySettings>({
    auto_restore_on_startup: true,
    auto_continue_interrupted: true,
  })
  const [savingRecoveryKey, setSavingRecoveryKey] = useState<keyof RecoverySettings | null>(null)

  const skillInstalled = Boolean(skillStatus?.installed)

  useEffect(() => {
    if (!open) return
    void api
      .getSkillStatus()
      .then(onSkillStatusChange)
      .catch(() => {})
  }, [open, onSkillStatusChange])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    void api
      .getSettings()
      .then((settings) => {
        if (!cancelled && settings) setRecoverySettings(settings)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open])

  const updateRecoverySetting = async (key: keyof RecoverySettings, checked: boolean) => {
    if (savingRecoveryKey) return
    const previous = recoverySettings
    setRecoverySettings({ ...previous, [key]: checked })
    setSavingRecoveryKey(key)
    try {
      const saved = await api.updateSettings({ [key]: checked })
      if (saved && typeof saved.auto_restore_on_startup === 'boolean') {
        setRecoverySettings(saved)
      }
      toast.success('启动与恢复设置已保存')
    } catch (err) {
      setRecoverySettings(previous)
      toast.error(`保存失败：${errorMessage(err)}`)
    } finally {
      setSavingRecoveryKey(null)
    }
  }

  const saveAlias = async (e: React.FormEvent) => {
    e.preventDefault()
    const [cmd, ...args] = splitCommandLine(command)
    if (!id.trim() || !cmd || busy) return
    setBusy(true)
    setError('')
    try {
      await api.upsertPreset({
        id: id.trim(),
        display_name: displayName.trim() || id.trim(),
        base_preset_id: baseId || null,
        command: cmd,
        args,
      })
      setId('')
      setDisplayName('')
      setCommand('')
      toast.success('CLI Alias 已保存')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const installSkill = async () => {
    if (installingSkill) return
    setInstallingSkill(true)
    try {
      await api.installSkill()
      const refreshed = await api.getSkillStatus()
      onSkillStatusChange(refreshed)
      toast.success('/agent-studio Skill 已全局安装到各 CLI')
    } catch (err) {
      toast.error(errorMessage(err))
    } finally {
      setInstallingSkill(false)
    }
  }

  const removePreset = async (presetId: string) => {
    try {
      await api.deletePreset(presetId)
      toast.success(`已删除 Alias ${presetId}`)
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="设置"
      description="管理外观、启动恢复、全局协作 Skill 与自定义 CLI Alias。"
      width="max-w-[620px]"
    >
      <div className="space-y-6">
        <section className="space-y-2.5">
          <h3 className="text-[12px] font-medium tracking-wider text-muted uppercase">通用</h3>
          <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-app px-4 py-3.5">
            <div className="min-w-0">
              <p className="text-[14px] font-medium text-ink">外观</p>
              <p className="mt-0.5 text-[13px] text-muted">在深色与浅色主题之间切换</p>
            </div>
            <Switch
              checked={theme === 'light'}
              onCheckedChange={(light) => onThemeChange(light ? 'light' : 'dark')}
              label="浅色模式"
              className="shrink-0 gap-3"
            />
          </div>
          <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-app px-4 py-3.5">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <p className="text-[14px] font-medium text-ink">/agent-studio 全局 Skill</p>
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-[11px] font-medium',
                    skillInstalled ? 'bg-success-soft text-success' : 'bg-danger-soft text-danger'
                  )}
                >
                  {skillInstalled
                    ? skillStatus?.up_to_date
                      ? '已全局安装'
                      : '可更新'
                    : '未完整安装'}
                </span>
              </div>
              <p className="mt-0.5 text-[13px] text-muted">
                安装到 ~/.agents、~/.claude、~/.codex、~/.gemini 全局目录
              </p>
            </div>
            <Button
              variant={skillInstalled ? 'secondary' : 'primary'}
              size="sm"
              loading={installingSkill}
              className="shrink-0"
              onClick={() => void installSkill()}
            >
              {skillInstalled ? <Check /> : <Sparkles />}
              {skillInstalled ? '重新安装' : '一键全局安装'}
            </Button>
          </div>
        </section>

        <section className="space-y-2.5">
          <h3 className="text-[12px] font-medium tracking-wider text-muted uppercase">
            启动与恢复
          </h3>
          <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-app px-4 py-3.5">
            <div className="min-w-0">
              <label
                htmlFor="setting-auto-restore"
                className="block cursor-default text-[14px] font-medium text-ink"
              >
                应用启动时自动恢复上次运行中的 Agent
              </label>
              <p className="mt-0.5 text-[13px] text-muted">
                重新打开应用时自动拉起上次退出前仍在运行的 Agent 会话
              </p>
            </div>
            <Switch
              id="setting-auto-restore"
              data-testid="setting-auto-restore"
              checked={recoverySettings.auto_restore_on_startup}
              disabled={savingRecoveryKey !== null}
              onCheckedChange={(checked) =>
                void updateRecoverySetting('auto_restore_on_startup', checked)
              }
            />
          </div>
          <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-app px-4 py-3.5">
            <div className="min-w-0">
              <label
                htmlFor="setting-auto-continue"
                className="block cursor-default text-[14px] font-medium text-ink"
              >
                对中断时正在执行任务的 Agent 自动发送 continue 续跑
              </label>
              <p className="mt-0.5 text-[13px] text-muted">
                启动自动恢复或手动重试失败项时生效，向中断前正在工作的 Agent 发送 continue
                接续未完成的回复
              </p>
            </div>
            <Switch
              id="setting-auto-continue"
              data-testid="setting-auto-continue"
              checked={recoverySettings.auto_continue_interrupted}
              disabled={savingRecoveryKey !== null}
              onCheckedChange={(checked) =>
                void updateRecoverySetting('auto_continue_interrupted', checked)
              }
            />
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="text-[12px] font-medium tracking-wider text-muted uppercase">CLI Alias</h3>
          <div className="as-scroll max-h-[216px] space-y-1.5 overflow-y-auto pr-0.5">
            {presets.map((p) => (
              <div
                key={p.id}
                className="group flex min-h-[44px] items-center justify-between gap-3 rounded-[var(--as-radius-sm)] border border-line bg-app px-3.5 py-2.5"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <CliIcon presetId={p.id} presets={presets} size={20} />
                  <span className="shrink-0 text-[14px] font-medium text-ink">
                    {p.display_name}
                  </span>
                  <span className="truncate font-mono text-[12px] text-muted">
                    {[p.command, ...p.args].join(' ')}
                  </span>
                  {p.base_preset_id && (
                    <span className="shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-[11px] text-muted">
                      继承 {p.base_preset_id}
                    </span>
                  )}
                </div>
                {!p.is_builtin && (
                  <IconButton
                    size="sm"
                    tooltip={`删除 ${p.id}`}
                    onClick={() => void removePreset(p.id)}
                    className="-my-1 shrink-0 hover:text-danger"
                  >
                    <Trash2 />
                  </IconButton>
                )}
              </div>
            ))}
          </div>

          <form
            id={formId}
            onSubmit={saveAlias}
            className="grid grid-cols-2 gap-3.5 rounded-[var(--as-radius-md)] border border-line bg-fill-1 p-4"
          >
            <Field label="Alias ID" htmlFor={aliasIdField} required>
              <Input
                id={aliasIdField}
                placeholder="Alias ID"
                value={id}
                onChange={(e) => setId(e.target.value)}
              />
            </Field>
            <Field label="显示名称" htmlFor={displayNameField}>
              <Input
                id={displayNameField}
                placeholder="显示名称"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
              />
            </Field>
            <Field label="继承预设" htmlFor={basePresetField}>
              <Select
                id={basePresetField}
                value={baseId}
                onChange={(e) => setBaseId(e.target.value)}
              >
                <option value="">不继承（纯命令）</option>
                {presets
                  .filter((p) => !p.base_preset_id)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      继承：{p.display_name}
                    </option>
                  ))}
              </Select>
            </Field>
            <Field label="启动命令" htmlFor={commandField} required>
              <Input
                id={commandField}
                placeholder="启动命令"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
              />
            </Field>
            <div className="col-span-2 flex justify-end pt-1">
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                loading={busy}
                disabled={!id.trim() || !command.trim()}
              >
                <Plus /> 保存 Alias
              </Button>
            </div>
          </form>
        </section>
        <FormError message={error} />
      </div>
    </Modal>
  )
}

export const SwitchAgentDialog = ({
  node,
  presets,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: {
    preset_id: string
    model: string | null
    mode: PermissionMode
    startup_command: string | null
    session_id: string | null
    handoff: boolean
    handoff_note: string | null
    restart: boolean
  }) => Promise<void>
}) => {
  const formId = useId()
  const presetSelectId = useId()
  const modelId = useId()
  const sessionInputId = useId()
  const startupCmdId = useId()
  const handoffSwitchId = useId()
  const handoffNoteId = useId()

  const fallbackPreset = presets.some((p) => p.id === node.preset_id)
    ? node.preset_id
    : (presets[0]?.id ?? 'claude')
  const [presetId, setPresetId] = useState(fallbackPreset)
  const [mode, setMode] = useState<PermissionMode>(node.mode)
  const [model, setModel] = useState(node.model ?? '')
  const [startupCommand, setStartupCommand] = useState(node.startup_command ?? '')
  const [sessionId, setSessionId] = useState(node.session_id ?? '')
  const [handoff, setHandoff] = useState(false)
  const [handoffNote, setHandoffNote] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const currentPreset = useMemo(
    () => presets.find((p) => p.id === node.preset_id),
    [presets, node.preset_id]
  )
  const selectedPreset = useMemo(() => presets.find((p) => p.id === presetId), [presets, presetId])
  const modeOptions = useMemo(() => permissionModesForPreset(selectedPreset), [selectedPreset])
  const usingCustomCommand = Boolean(startupCommand.trim())

  useEffect(() => {
    if (!modeOptions.some((opt) => opt.id === mode)) {
      setMode(preferredPermissionMode(modeOptions).id)
    }
  }, [modeOptions, mode])

  const currentSessionId = node.session_id?.trim() || null
  const currentStartupCmd = node.startup_command?.trim() || null
  const targetSessionId = sessionId.trim() || null
  const targetStartupCmd = startupCommand.trim() || null

  const strippedHandoffCmd = useMemo(
    () => (handoff && usingCustomCommand ? stripSessionResumeArgs(startupCommand) : null),
    [handoff, usingCustomCommand, startupCommand]
  )

  const handoffBoundaryError = useMemo(() => {
    if (!handoff) return ''
    if (!usingCustomCommand && currentSessionId && targetSessionId === currentSessionId) {
      return '不能向同一个会话接力：目标 Session ID 与当前会话相同，请留空开启全新会话或填入其他会话。'
    }
    if (usingCustomCommand && targetStartupCmd) {
      const cleaned = stripSessionResumeArgs(targetStartupCmd)
      const residual = cleaned.command ? findResidualSessionResume(cleaned.command) : null
      if (currentSessionId && residual?.sessionId === currentSessionId) {
        return '不能向同一个会话接力：自定义启动指令仍包含指向前序会话的恢复参数，请移除该参数以开启全新会话。'
      }
      if (
        cleaned.command &&
        selectedPreset?.id === node.preset_id &&
        /(?:^|\s)(?:--continue|-c|--last)(?=["']?(?:\s|$))/.test(cleaned.command)
      ) {
        return '自定义启动指令仍包含无法自动移除的 --continue / --last 参数，请移除该参数以开启全新会话。'
      }
      if (currentStartupCmd && targetStartupCmd === currentStartupCmd && residual) {
        return `自定义启动指令中的 ${residual.flag} 参数无法安全自动移除，请手动移除会话恢复参数或改用预设开启全新会话。`
      }
    }
    return ''
  }, [
    handoff,
    usingCustomCommand,
    currentSessionId,
    targetSessionId,
    currentStartupCmd,
    targetStartupCmd,
    selectedPreset?.id,
    node.preset_id,
  ])

  const handlePresetChange = (nextId: string) => {
    setPresetId(nextId)
    setModel('')
    setError('')
    if (nextId !== node.preset_id && currentSessionId && sessionId.trim() === currentSessionId) {
      setSessionId('')
    }
  }

  const handleHandoffChange = (next: boolean) => {
    setHandoff(next)
    setError('')
    if (next && currentSessionId && sessionId.trim() === currentSessionId) {
      setSessionId('')
    }
  }

  const runSubmit = async (restart: boolean) => {
    if (busy || handoffBoundaryError) return
    setBusy(true)
    setError('')
    try {
      await onSubmit({
        preset_id: presetId,
        model: usingCustomCommand ? null : model.trim() || null,
        mode: usingCustomCommand ? 'default' : mode,
        startup_command: targetStartupCmd,
        session_id: usingCustomCommand ? null : targetSessionId,
        handoff,
        handoff_note: handoff ? handoffNote.trim() || null : null,
        restart: handoff ? true : restart,
      })
      onClose()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  const currentCliTitle = node.startup_command
    ? node.startup_command
    : (currentPreset?.display_name ?? node.preset_id)

  return (
    <Modal
      open
      onOpenChange={(v) => !v && !busy && onClose()}
      title={`切换 / 接力 · ${node.name}`}
      width="max-w-[560px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          {!handoff && (
            <Button
              variant="secondary"
              onClick={() => void runSubmit(false)}
              loading={busy}
              disabled={Boolean(handoffBoundaryError)}
            >
              仅保存
            </Button>
          )}
          <Button
            type="submit"
            form={formId}
            loading={busy}
            disabled={Boolean(handoffBoundaryError)}
          >
            <ArrowLeftRight />
            {handoff ? '切换并接力' : '确认切换'}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault()
          void runSubmit(true)
        }}
        className="space-y-4"
      >
        <div className="flex flex-wrap items-center gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[12.5px] text-muted">
          <span className="text-faint select-none">当前</span>
          <CliIcon
            presetId={node.preset_id}
            presets={presets}
            startupCommand={node.startup_command}
            size={16}
          />
          <span className="max-w-[260px] truncate font-medium text-ink" title={currentCliTitle}>
            {currentCliTitle}
          </span>
          {!node.startup_command && node.model && (
            <span className="max-w-[160px] truncate rounded-full bg-fill-2 px-2 py-0.5 font-mono text-[11.5px] text-muted">
              {node.model}
            </span>
          )}
          {currentSessionId && (
            <span
              title={currentSessionId}
              className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-2 py-0.5 font-mono text-[11px] text-accent"
            >
              <Link2 size={11} strokeWidth={2} />
              {formatShortSessionId(currentSessionId)}
            </span>
          )}
        </div>

        <div className="space-y-3.5">
          <Field label="目标 CLI" htmlFor={presetSelectId}>
            <PresetPicker
              id={presetSelectId}
              presets={presets}
              value={presetId}
              onChange={handlePresetChange}
            />
          </Field>
          <Field label="权限模式">
            <SegmentedControl
              aria-label="权限模式"
              options={modeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
              value={mode}
              onChange={setMode}
              disabled={usingCustomCommand}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3.5">
            <ModelCombobox
              id={modelId}
              presetId={presetId}
              value={model}
              onChange={setModel}
              disabled={usingCustomCommand}
            />
            <SessionIdField
              id={sessionInputId}
              label="目标 Session ID"
              preset={selectedPreset}
              value={sessionId}
              disabled={usingCustomCommand}
              onChange={(v) => {
                setSessionId(v)
                setError('')
              }}
            />
          </div>
          {usingCustomCommand && (
            <p className="text-[12px] text-muted">
              使用自定义启动指令时，权限模式、模型与 Session ID 由指令决定
            </p>
          )}
        </div>

        <StartupCommandSection
          id={startupCmdId}
          preset={selectedPreset}
          value={startupCommand}
          onChange={(v) => {
            setStartupCommand(v)
            setError('')
          }}
        />
        {strippedHandoffCmd?.stripped && (
          <div className="-mt-2 space-y-1 px-1 text-[12px] text-muted">
            <p>接力启动时将自动移除会话恢复参数，以全新会话启动</p>
            {strippedHandoffCmd.command && (
              <p className="break-all font-mono text-[11.5px] text-faint">
                实际执行：{strippedHandoffCmd.command}
              </p>
            )}
          </div>
        )}

        <div
          className={cn(
            'space-y-3 rounded-[var(--as-radius-md)] border px-3.5 py-3 transition-colors',
            handoff ? 'border-accent/45 bg-accent-soft/35' : 'border-line bg-fill-1/50'
          )}
        >
          <div className="flex items-center justify-between gap-3">
            <label htmlFor={handoffSwitchId} className="min-w-0 flex-1 cursor-pointer select-none">
              <p className="text-[13.5px] font-medium text-ink">接力交接</p>
              <p className="mt-0.5 text-[12px] text-muted">
                {handoff
                  ? '启动后自动向新会话发送交接提示，引导其继承前序上下文，并在有未完成事项时继续。'
                  : '直接切换为目标 CLI 或会话，不携带前序会话上下文。'}
              </p>
            </label>
            <Switch id={handoffSwitchId} checked={handoff} onCheckedChange={handleHandoffChange} />
          </div>

          {handoff && (
            <Field label="交接备注（可选）" htmlFor={handoffNoteId}>
              <Input
                id={handoffNoteId}
                placeholder="例如：前序会话额度耗尽 / 触发 400 错误，需继续完成当前任务"
                value={handoffNote}
                onChange={(e) => setHandoffNote(e.target.value)}
              />
            </Field>
          )}
        </div>

        <FormError message={handoffBoundaryError || error} />
      </form>
    </Modal>
  )
}

const handoffStatusMeta: Record<NodeHandoffState['status'], { label: string; className: string }> =
  {
    starting: { label: '等待新会话就绪', className: 'bg-accent-soft text-accent' },
    waiting_user: { label: '等待终端确认', className: 'bg-fill-2 text-warning' },
    sending: { label: '正在发送接力提示', className: 'bg-accent-soft text-accent' },
    delivered: { label: '已送达新会话', className: 'bg-success-soft text-success' },
    failed: { label: '接力发送失败', className: 'bg-danger-soft text-danger' },
  }

export const HandoffDetailDialog = ({
  nodeName,
  handoff,
  onClose,
  onRetry,
}: {
  nodeName: string
  handoff: NodeHandoffState
  onClose: () => void
  onRetry: () => Promise<void>
}) => {
  const toast = useToast()
  const [retrying, setRetrying] = useState(false)
  const meta = handoffStatusMeta[handoff.status]

  const copyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(`已复制${label}`)
    } catch (err) {
      toast.error(errorMessage(err))
    }
  }

  const handleRetry = async () => {
    if (retrying) return
    setRetrying(true)
    try {
      await onRetry()
      onClose()
    } catch (err) {
      toast.error(errorMessage(err))
      setRetrying(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && onClose()}
      title={`接力交接详情 · ${nodeName}`}
      width="max-w-[600px]"
      footer={
        <>
          <Button variant="secondary" onClick={() => void copyText(handoff.prompt, '接力提示词')}>
            <Copy />
            复制提示词
          </Button>
          {(handoff.status === 'failed' || handoff.status === 'waiting_user') && (
            <Button onClick={() => void handleRetry()} loading={retrying}>
              <RotateCw />
              重试发送
            </Button>
          )}
          <Button variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[13px]">
          <div className="flex min-w-0 items-center gap-2 text-ink">
            <ArrowLeftRight size={14} className="shrink-0 text-muted" />
            <span className="truncate font-medium">
              {handoff.from_label} → {handoff.to_label}
            </span>
          </div>
          <span
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium',
              meta.className
            )}
          >
            {handoff.status === 'delivered' ? (
              <CheckCircle2 size={12} />
            ) : handoff.status === 'failed' || handoff.status === 'waiting_user' ? (
              <AlertCircle size={12} />
            ) : (
              <Loader2 size={12} className="animate-spin" />
            )}
            {meta.label}
          </span>
        </div>

        {handoff.reason && (
          <p
            className={cn(
              'rounded-[var(--as-radius-sm)] px-3.5 py-2.5 text-[12.5px]',
              handoff.status === 'failed' ? 'bg-danger-soft text-danger' : 'bg-fill-2 text-warning'
            )}
          >
            {handoff.reason}
          </p>
        )}

        <div className="space-y-2 text-[12.5px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted">前序 Session ID</span>
            <span className="font-mono text-ink">
              {handoff.previous_session_id ?? '尚未捕获（已通过日志/摘要交接）'}
            </span>
          </div>

          {handoff.handoff_file && (
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-muted">
                  <FileText size={13} />
                  工作区交接摘要文件
                </span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[11.5px]"
                  onClick={() => void copyText(handoff.handoff_file ?? '', '摘要路径')}
                >
                  <Copy />
                  复制路径
                </Button>
              </div>
              <div className="rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 font-mono text-[11.5px] break-all text-ink/90">
                {handoff.handoff_file}
              </div>
            </div>
          )}

          {handoff.transcript_paths.length > 0 && (
            <div className="space-y-1">
              <span className="text-muted">关联的原生会话记录</span>
              <div className="space-y-1 rounded-[var(--as-radius-xs)] border border-line bg-fill-1 px-2.5 py-1.5 font-mono text-[11.5px] break-all text-muted">
                {handoff.transcript_paths.map((file) => (
                  <div key={file}>{file}</div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="space-y-1.5">
          <span className="text-[12.5px] text-muted">发送给新会话的接力提示词</span>
          <pre className="max-h-[220px] overflow-auto rounded-[var(--as-radius-sm)] border border-line bg-terminal p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-ink/90 select-text">
            {handoff.prompt}
          </pre>
        </div>
      </div>
    </Modal>
  )
}
