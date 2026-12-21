import { Plus, RefreshCw } from 'lucide-react'
import type * as React from 'react'
import { useEffect, useState } from 'react'
import { Button, ConfirmDialog, cn, formatErrorMessage, useToast } from '@/ui'
import type { CommandPreset } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { useCliInstallJobs } from '../../store-cli-install.ts'
import { usePresetRefresh } from '../../store-presets.ts'
import { useForceRefreshPresets } from '../PresetInstallHint.tsx'
import { PresetAliasForm } from './PresetAliasForm.tsx'
import { BuiltinPresetRow, CustomPresetRow } from './PresetRows.tsx'
import { SettingGroup } from './SettingGroup.tsx'
import {
  type AliasFormState,
  aliasFormFromPreset,
  createEmptyAliasForm,
  isAliasFormDirty,
  validateAliasForm,
} from './settings-sections.ts'

export interface PresetsSectionProps {
  presets: CommandPreset[]
  resetSignal: number
  onDirtyChange: (dirty: boolean) => void
  /** Settings keeps this section mounted while hidden; probe when the CLI tab is actually shown. */
  active?: boolean
}

const submitAliasForm = async (
  form: AliasFormState,
  presets: CommandPreset[]
): Promise<{ error: string } | { savedId: string; editing: boolean }> => {
  const validation = validateAliasForm(form, presets)
  if (!validation.ok) return { error: validation.error }
  const existingEnv = form.editingId ? presets.find((p) => p.id === form.editingId)?.env : undefined
  await api.upsertPreset({
    ...validation.input,
    ...(existingEnv ? { env: existingEnv } : {}),
  })
  return { savedId: validation.input.id, editing: Boolean(form.editingId) }
}

const usePresetAliasForm = ({ presets, resetSignal, onDirtyChange }: PresetsSectionProps) => {
  const toast = useToast()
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

  const openForm = (preset?: CommandPreset) => {
    const next = preset
      ? aliasFormFromPreset(preset)
      : createEmptyAliasForm(presets.find((p) => p.is_builtin)?.id ?? 'claude')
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
    setBusy(true)
    setError('')
    try {
      const result = await submitAliasForm(form, presets)
      if ('error' in result) {
        setError(result.error)
        return
      }
      setFormOpen(false)
      toast.success(
        result.editing ? `已更新别名 ${result.savedId}` : `已创建别名 ${result.savedId}`
      )
    } catch (err) {
      setError(formatErrorMessage(err))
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

  return {
    formOpen,
    form,
    setForm,
    error,
    busy,
    deleting,
    setDeleting,
    openForm,
    closeForm,
    saveAlias,
    removePreset,
  }
}

export const PresetsSection = (props: PresetsSectionProps) => {
  const { presets, active = true } = props
  const alias = usePresetAliasForm(props)
  const { refreshPresets } = usePresetRefresh()
  const { refreshing, forceRefresh } = useForceRefreshPresets()
  const { jobsByPreset, pendingPresetIds, startCliInstall, dismissCliInstallJob } =
    useCliInstallJobs()
  const builtinPresets = presets.filter((p) => p.is_builtin)
  const customPresets = presets.filter((p) => !p.is_builtin)
  const baseOptions = presets.filter((p) => !p.base_preset_id && p.id !== alias.form.editingId)

  useEffect(() => {
    if (active) void refreshPresets()
  }, [active, refreshPresets])

  return (
    <>
      <SettingGroup
        caption="内置 CLI 预设"
        action={
          <Button
            variant="ghost"
            size="sm"
            aria-busy={refreshing || undefined}
            aria-disabled={refreshing || undefined}
            onClick={() => {
              if (!refreshing) void forceRefresh()
            }}
            className="aria-disabled:opacity-45"
          >
            <RefreshCw className={cn(refreshing && 'motion-safe:animate-spin')} />
            重新检测
          </Button>
        }
      >
        {builtinPresets.map((preset) => (
          <BuiltinPresetRow
            key={preset.id}
            preset={preset}
            presets={presets}
            installJob={jobsByPreset[preset.id]}
            installPending={pendingPresetIds.has(preset.id)}
            onInstall={(id, action) => void startCliInstall(id, action)}
            onDismissInstallJob={dismissCliInstallJob}
          />
        ))}
      </SettingGroup>

      <SettingGroup
        caption="自定义别名"
        action={
          !alias.formOpen ? (
            <Button variant="secondary" size="sm" onClick={() => alias.openForm()}>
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
            <CustomPresetRow
              key={preset.id}
              preset={preset}
              presets={presets}
              onEdit={alias.openForm}
              onDelete={alias.setDeleting}
            />
          ))
        )}
      </SettingGroup>

      {alias.formOpen && (
        <PresetAliasForm
          form={alias.form}
          onFormChange={alias.setForm}
          baseOptions={baseOptions}
          error={alias.error}
          busy={alias.busy}
          onSubmit={(e) => void alias.saveAlias(e)}
          onCancel={alias.closeForm}
        />
      )}

      {alias.deleting && (
        <ConfirmDialog
          title={`删除别名「${alias.deleting.display_name}」？`}
          description={`将移除自定义别名 ${alias.deleting.id}。已在运行的 Agent 不受影响，但之后新建或切换 Agent 时将无法再选择该别名。`}
          confirmLabel="删除"
          cancelLabel="取消"
          danger
          onClose={() => alias.setDeleting(null)}
          onConfirm={alias.removePreset}
        />
      )}
    </>
  )
}
