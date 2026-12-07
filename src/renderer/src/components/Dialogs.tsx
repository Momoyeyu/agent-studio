import { Check, FolderOpen, Plus, Sparkles, Trash2 } from 'lucide-react'
import { useEffect, useId, useMemo, useState } from 'react'
import {
  Button,
  Combobox,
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

export { ConfirmDialog, Modal } from '@/ui'

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err))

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
}) => (
  <Select id={id} aria-label="CLI" value={value} onChange={(e) => onChange(e.target.value)}>
    <optgroup label="内置 CLI">
      {presets
        .filter((p) => p.is_builtin)
        .map((p) => (
          <option key={p.id} value={p.id}>
            {p.display_name}
          </option>
        ))}
    </optgroup>
    {presets.some((p) => !p.is_builtin) && (
      <optgroup label="自定义 Alias">
        {presets
          .filter((p) => !p.is_builtin)
          .map((p) => (
            <option key={p.id} value={p.id}>
              {p.display_name} ({[p.command, ...p.args].join(' ')})
            </option>
          ))}
      </optgroup>
    )}
  </Select>
)

const ModelField = ({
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

  const options = useMemo(
    () =>
      models.map((m) => ({
        value: m.id,
        tag: m.source === 'config' ? 'local' : 'builtin',
      })),
    [models]
  )

  return (
    <Field
      label="模型"
      htmlFor={id}
      hint={
        defaultModel
          ? `留空使用默认模型 ${defaultModel}，或输入任意自定义模型`
          : '留空使用 CLI 默认模型，或输入任意自定义模型'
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
        customTag="byok"
        emptyMessage="输入自定义模型名称"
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
      <form id={formId} onSubmit={submit} className="space-y-3.5">
        <Field label="项目名称" htmlFor={nameId} required>
          <Input
            id={nameId}
            placeholder="项目名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="根目录" htmlFor={dirId} required error={error}>
          <div className="flex gap-2">
            <Input
              id={dirId}
              placeholder="项目根目录"
              value={dir}
              onChange={(e) => setDir(e.target.value)}
            />
            <Button
              variant="secondary"
              onClick={() => void pick()}
              aria-label="选择目录"
              className="px-2.5"
            >
              <FolderOpen />
            </Button>
          </div>
        </Field>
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
      <form id={formId} onSubmit={submit} className="space-y-3.5">
        <div className="grid grid-cols-2 gap-3">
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
              placeholder="leader"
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
        <ModelField id={modelId} presetId={presetId} value={model} onChange={setModel} />
        {error && (
          <p
            role="alert"
            className="rounded-as-sm bg-danger-soft px-3 py-2 text-[12.5px] text-danger"
          >
            {error}
          </p>
        )}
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
      title={`招聘 · ${parentName} 的下级`}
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
      <form id={formId} onSubmit={submit} className="space-y-3.5">
        <div className="grid grid-cols-2 gap-3">
          <Field label="名称" htmlFor={nameId} required>
            <Input
              id={nameId}
              placeholder="名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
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
        </div>
        <div className="grid grid-cols-2 gap-3">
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
          <Field label="权限模式">
            <SegmentedControl
              aria-label="权限模式"
              options={modeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
              value={mode}
              onChange={setMode}
            />
          </Field>
        </div>
        <ModelField id={modelId} presetId={presetId} value={model} onChange={setModel} />
        <Field label="初始任务" htmlFor={briefId}>
          <Textarea
            id={briefId}
            placeholder="初始任务"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </Field>
        {error && (
          <p
            role="alert"
            className="rounded-as-sm bg-danger-soft px-3 py-2 text-[12.5px] text-danger"
          >
            {error}
          </p>
        )}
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
    <Modal open={open} onOpenChange={onOpenChange} title="设置" width="max-w-[540px]">
      <div className="space-y-6">
        <section className="space-y-3">
          <h3 className="text-[12px] font-medium tracking-wide text-muted uppercase">通用</h3>
          <div className="flex items-center justify-between rounded-as-md border border-line bg-app px-3.5 py-3">
            <div>
              <p className="text-[13px] font-medium text-ink">外观</p>
              <p className="mt-0.5 text-[12px] text-muted">在深色与浅色主题之间切换</p>
            </div>
            <Switch
              checked={theme === 'light'}
              onCheckedChange={(light) => onThemeChange(light ? 'light' : 'dark')}
              label="浅色模式"
              className="gap-3"
            />
          </div>
          <div className="flex items-center justify-between rounded-as-md border border-line bg-app px-3.5 py-3">
            <div>
              <p className="text-[13px] font-medium text-ink">/agent-studio Skill</p>
              <p className="mt-0.5 text-[12px] text-muted">向各 CLI 注入组织协作规范</p>
            </div>
            <Button variant="secondary" size="sm" onClick={() => void installSkill()}>
              {skillInstalled ? <Check /> : <Sparkles />}
              {skillInstalled ? '重新安装' : '安装 Skill'}
            </Button>
          </div>
        </section>

        <section className="space-y-3">
          <h3 className="text-[12px] font-medium tracking-wide text-muted uppercase">CLI Alias</h3>
          <div className="as-scroll max-h-[180px] space-y-1 overflow-y-auto pr-0.5">
            {presets.map((p) => (
              <div
                key={p.id}
                className="group flex items-center justify-between gap-3 rounded-as-sm border border-line bg-app px-3 py-2"
              >
                <div className="min-w-0 truncate">
                  <span className="text-[13px] font-medium text-ink">{p.display_name}</span>
                  <span className="ml-2 font-mono text-[12px] text-muted">
                    {[p.command, ...p.args].join(' ')}
                    {p.base_preset_id ? ` · 继承 ${p.base_preset_id}` : ''}
                  </span>
                </div>
                {!p.is_builtin && (
                  <IconButton
                    size="sm"
                    tooltip={`删除 ${p.id}`}
                    onClick={() => void removePreset(p.id)}
                    className="opacity-0 group-hover:opacity-100 hover:text-danger"
                  >
                    <Trash2 />
                  </IconButton>
                )}
              </div>
            ))}
          </div>

          <form id={formId} onSubmit={saveAlias} className="grid grid-cols-2 gap-2.5">
            <Input
              aria-label="Alias ID"
              placeholder="Alias ID"
              value={id}
              onChange={(e) => setId(e.target.value)}
            />
            <Input
              aria-label="显示名称"
              placeholder="显示名称"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
            <Select
              aria-label="继承预设"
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
            <Input
              aria-label="启动命令"
              placeholder="启动命令"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
            />
            <div className="col-span-2 flex justify-end pt-0.5">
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
        {error && (
          <p
            role="alert"
            className="rounded-as-sm bg-danger-soft px-3 py-2 text-[12.5px] text-danger"
          >
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}
