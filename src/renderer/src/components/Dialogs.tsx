import { Check, FolderOpen, Plus, Sparkles, Trash2 } from 'lucide-react'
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
  permissionModesForPreset,
  preferredPermissionMode,
  splitCommandLine,
} from '../../../shared/presets.ts'
import type {
  CommandPreset,
  DiscoveredModel,
  NodeRole,
  PermissionMode,
} from '../../../shared/types.ts'
import { api } from '../api.ts'
import type { AppTheme } from '../theme.ts'
import { CliIcon } from './icons.tsx'

export { ConfirmDialog, Modal } from '@/ui'

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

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
        <CliIcon
          presetId={preset.id}
          presets={presets}
          size={16}
          className={selected ? 'text-accent' : undefined}
        />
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
}: {
  id?: string
  presetId: string
  value: string
  onChange: (model: string) => void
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
    <Field
      label="模型"
      htmlFor={id}
      hint={
        defaultModel
          ? `留空使用默认模型 ${defaultModel}，或输入任意自定义模型 ID`
          : '留空使用 CLI 默认模型，或输入任意自定义模型 ID'
      }
    >
      <Combobox
        id={id}
        aria-label="模型"
        placeholder="默认模型"
        value={value}
        onChange={onChange}
        options={options}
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
  }) => Promise<void>
}) => {
  const formId = useId()
  const nameId = useId()
  const rootNameId = useId()
  const presetSelectId = useId()
  const modelId = useId()
  const defaultPreset = presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'
  const [name, setName] = useState('')
  const [rootName, setRootName] = useState('leader')
  const [presetId, setPresetId] = useState(defaultPreset)
  const [mode, setMode] = useState<PermissionMode>('auto')
  const [model, setModel] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const modeOptions = useMemo(
    () => permissionModesForPreset(presets.find((p) => p.id === presetId)),
    [presets, presetId]
  )

  useEffect(() => {
    if (open) {
      setPresetId(defaultPreset)
      setRootName('leader')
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
        root_name: rootName.trim() || 'leader',
        preset_id: presetId,
        mode,
        model: model.trim() || null,
      })
      onOpenChange(false)
      setName('')
      setRootName('leader')
      setModel('')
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
      description="创建一个独立工作区，并由主 Agent 领导执行。"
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
          <Field label="主 Agent" htmlFor={rootNameId}>
            <Input
              id={rootNameId}
              placeholder="主 Agent"
              value={rootName}
              onChange={(e) => setRootName(e.target.value)}
            />
          </Field>
        </div>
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
          />
        </Field>
        <ModelCombobox id={modelId} presetId={presetId} value={model} onChange={setModel} />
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
    brief: string | null
  }) => Promise<void>
}) => {
  const formId = useId()
  const nameId = useId()
  const presetSelectId = useId()
  const modelId = useId()
  const briefId = useId()
  const [name, setName] = useState('')
  const [presetId, setPresetId] = useState(defaultPresetId)
  const [role, setRole] = useState<NodeRole>('worker')
  const [mode, setMode] = useState<PermissionMode>('full-access')
  const [model, setModel] = useState('')
  const [brief, setBrief] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const modeOptions = useMemo(
    () => permissionModesForPreset(presets.find((p) => p.id === presetId)),
    [presets, presetId]
  )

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
        mode,
        model: model.trim() || null,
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
          />
        </Field>
        <ModelCombobox id={modelId} presetId={presetId} value={model} onChange={setModel} />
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

export const SettingsDialog = ({
  open,
  onOpenChange,
  presets,
  theme,
  onThemeChange,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  presets: CommandPreset[]
  theme: AppTheme
  onThemeChange: (theme: AppTheme) => void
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
  const [skillInstalled, setSkillInstalled] = useState(false)
  const [busy, setBusy] = useState(false)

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
    try {
      await api.installSkill()
      setSkillInstalled(true)
      toast.success('/agent-studio Skill 已安装到各 CLI')
    } catch (err) {
      toast.error(errorMessage(err))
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
      description="管理外观、协作 Skill 与自定义 CLI Alias。"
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
              <p className="text-[14px] font-medium text-ink">/agent-studio Skill</p>
              <p className="mt-0.5 text-[13px] text-muted">向各 CLI 注入组织协作规范</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0"
              onClick={() => void installSkill()}
            >
              {skillInstalled ? <Check /> : <Sparkles />}
              {skillInstalled ? '重新安装' : '安装 Skill'}
            </Button>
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
                  <CliIcon presetId={p.id} presets={presets} size={16} />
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
