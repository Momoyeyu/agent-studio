import { Pencil, Plus, Trash2 } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useId, useState } from 'react'
import { Button, ConfirmDialog, Field, IconButton, Input, Select, useToast } from '@/ui'
import { permissionModesForPreset } from '../../../../shared/presets.ts'
import type { CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { CliIcon } from '../icons.tsx'
import { SettingGroup } from './SettingGroup.tsx'
import { SettingRow } from './SettingRow.tsx'
import {
  type AliasFormState,
  aliasFormFromPreset,
  createEmptyAliasForm,
  formatSettingsError,
  isAliasFormDirty,
  validateAliasForm,
} from './settings-sections.ts'

export interface PresetsSectionProps {
  presets: CommandPreset[]
  resetSignal: number
  onDirtyChange: (dirty: boolean) => void
}

export const PresetsSection = ({ presets, resetSignal, onDirtyChange }: PresetsSectionProps) => {
  const toast = useToast()
  const aliasIdField = useId()
  const displayNameField = useId()
  const basePresetField = useId()
  const commandField = useId()

  const [formOpen, setFormOpen] = useState(false)
  const [form, setForm] = useState<AliasFormState>(() => createEmptyAliasForm())
  const [baseline, setBaseline] = useState<AliasFormState>(() => createEmptyAliasForm())
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState<CommandPreset | null>(null)

  const dirty = formOpen && isAliasFormDirty(form, baseline)

  useEffect(() => {
    onDirtyChange(dirty)
  }, [dirty, onDirtyChange])

  useEffect(() => {
    if (resetSignal === 0) return
    setFormOpen(false)
    setError('')
  }, [resetSignal])

  const builtinPresets = presets.filter((p) => p.is_builtin)
  const customPresets = presets.filter((p) => !p.is_builtin)
  const baseOptions = presets.filter((p) => !p.base_preset_id && p.id !== form.editingId)

  const openCreate = () => {
    const next = createEmptyAliasForm(builtinPresets[0]?.id ?? 'claude')
    setForm(next)
    setBaseline(next)
    setError('')
    setFormOpen(true)
  }

  const openEdit = (preset: CommandPreset) => {
    const next = aliasFormFromPreset(preset)
    setForm(next)
    setBaseline(next)
    setError('')
    setFormOpen(true)
  }

  const closeForm = () => {
    if (busy) return
    setFormOpen(false)
    setError('')
  }

  const saveAlias = async (e: React.FormEvent) => {
    e.preventDefault()
    if (busy) return
    const validation = validateAliasForm(form, presets)
    if (!validation.ok) {
      setError(validation.error)
      return
    }
    const existingEnv = form.editingId
      ? presets.find((p) => p.id === form.editingId)?.env
      : undefined
    setBusy(true)
    setError('')
    try {
      await api.upsertPreset({
        ...validation.input,
        ...(existingEnv ? { env: existingEnv } : {}),
      })
      setFormOpen(false)
      toast.success(
        form.editingId ? `已更新别名 ${validation.input.id}` : `已创建别名 ${validation.input.id}`
      )
    } catch (err) {
      setError(formatSettingsError(err))
    } finally {
      setBusy(false)
    }
  }

  const removePreset = async () => {
    if (!deleting) return
    await api.deletePreset(deleting.id)
    if (form.editingId === deleting.id) setFormOpen(false)
    toast.success(`已删除别名 ${deleting.id}`)
  }

  return (
    <>
      <SettingGroup caption="内置 CLI 预设">
        {builtinPresets.map((preset) => {
          const modes = permissionModesForPreset(preset)
            .map((m) => m.label)
            .join(' · ')
          return (
            <SettingRow
              key={preset.id}
              title={
                <span className="inline-flex items-center gap-2.5">
                  <CliIcon presetId={preset.id} presets={presets} size={18} />
                  {preset.display_name}
                </span>
              }
              description={modes ? `权限模式：${modes}` : undefined}
              control={
                <code className="rounded-[var(--as-radius-xs)] border border-line bg-app px-2.5 py-1 font-mono text-[12px] text-muted">
                  {preset.command}
                </code>
              }
            />
          )
        })}
      </SettingGroup>

      <SettingGroup
        caption="自定义别名"
        action={
          !formOpen ? (
            <Button variant="secondary" size="sm" onClick={openCreate}>
              <Plus />
              新建别名
            </Button>
          ) : undefined
        }
      >
        {customPresets.length === 0 ? (
          <div className="px-5 py-7 text-center text-[13px] text-muted">
            还没有自定义别名。你可以基于内置 CLI 预设配置常用的启动参数。
          </div>
        ) : (
          customPresets.map((preset) => (
            <SettingRow
              key={preset.id}
              title={
                <span className="inline-flex items-center gap-2.5">
                  <CliIcon presetId={preset.id} presets={presets} size={18} />
                  {preset.display_name}
                </span>
              }
              badge={
                <>
                  <code className="rounded-full bg-fill-2 px-2 py-0.5 font-mono text-[11px] text-muted">
                    {preset.id}
                  </code>
                  {preset.base_preset_id && (
                    <span className="rounded-full bg-fill-1 px-2 py-0.5 text-[11px] text-muted">
                      继承 {preset.base_preset_id}
                    </span>
                  )}
                </>
              }
              description={
                <code className="font-mono text-[12px] break-all text-muted">
                  {[preset.command, ...preset.args].join(' ')}
                </code>
              }
              control={
                <>
                  <Button variant="ghost" size="sm" onClick={() => openEdit(preset)}>
                    <Pencil />
                    编辑
                  </Button>
                  <IconButton
                    size="sm"
                    tooltip={`删除 ${preset.id}`}
                    aria-label={`删除 ${preset.id}`}
                    onClick={() => setDeleting(preset)}
                    className="hover:text-danger"
                  >
                    <Trash2 />
                  </IconButton>
                </>
              }
            />
          ))
        )}
      </SettingGroup>

      {formOpen && (
        <SettingGroup caption={form.editingId ? `编辑别名 · ${form.editingId}` : '新建别名'}>
          <form onSubmit={saveAlias} className="grid grid-cols-1 gap-4 px-5 py-5 sm:grid-cols-2">
            <Field
              label="Alias ID"
              htmlFor={aliasIdField}
              required
              hint={
                form.editingId ? 'Alias ID 为主键，编辑时不可修改' : '字母或数字开头，可包含 _ 或 -'
              }
            >
              <Input
                id={aliasIdField}
                placeholder="例如 claude-fast"
                value={form.id}
                disabled={form.editingId !== null}
                onChange={(e) => setForm((prev) => ({ ...prev, id: e.target.value }))}
              />
            </Field>
            <Field label="显示名称" htmlFor={displayNameField} hint="留空则使用 Alias ID">
              <Input
                id={displayNameField}
                placeholder="例如 Claude 快速模式"
                value={form.displayName}
                onChange={(e) => setForm((prev) => ({ ...prev, displayName: e.target.value }))}
              />
            </Field>
            <Field label="继承预设" htmlFor={basePresetField} className="sm:col-span-2">
              <Select
                id={basePresetField}
                value={form.basePresetId}
                onChange={(e) => setForm((prev) => ({ ...prev, basePresetId: e.target.value }))}
              >
                <option value="">不继承（纯命令）</option>
                {baseOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    继承：{p.display_name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="启动命令"
              htmlFor={commandField}
              required
              hint="可附带启动参数，支持引号包裹带空格的路径"
              className="sm:col-span-2"
            >
              <Input
                id={commandField}
                placeholder="例如 claude --model sonnet"
                value={form.command}
                onChange={(e) => setForm((prev) => ({ ...prev, command: e.target.value }))}
              />
            </Field>
            {error && (
              <p
                role="alert"
                className="rounded-as-sm bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger sm:col-span-2"
              >
                {error}
              </p>
            )}
            <div className="flex items-center justify-end gap-2.5 sm:col-span-2">
              <Button variant="ghost" size="sm" onClick={closeForm} disabled={busy}>
                取消
              </Button>
              <Button type="submit" size="sm" loading={busy}>
                {form.editingId ? '保存修改' : '创建别名'}
              </Button>
            </div>
          </form>
        </SettingGroup>
      )}

      {deleting && (
        <ConfirmDialog
          title={`删除别名「${deleting.display_name}」？`}
          description={`将移除自定义别名 ${deleting.id}。已在运行的 Agent 不受影响，但之后新建或切换 Agent 时将无法再选择该别名。`}
          confirmLabel="删除"
          cancelLabel="取消"
          danger
          onClose={() => setDeleting(null)}
          onConfirm={removePreset}
        />
      )}
    </>
  )
}
