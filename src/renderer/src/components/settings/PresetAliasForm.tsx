import type * as React from 'react'
import { useId, useMemo } from 'react'
import { Button, ErrorAlert, Field, Input, Select } from '@/ui'
import type { CommandPreset } from '../../../../shared/types.ts'
import { extractCommandModel, useModelMismatchWarning } from '../../model-warning.ts'
import { ModelMismatchWarning } from '../ModelMismatchWarning.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { SettingGroup } from './SettingGroup.tsx'
import type { AliasFormState } from './settings-sections.ts'

interface PresetAliasFormProps {
  form: AliasFormState
  onFormChange: React.Dispatch<React.SetStateAction<AliasFormState>>
  baseOptions: CommandPreset[]
  error: string
  busy: boolean
  onSubmit: (e: React.FormEvent) => void
  onCancel: () => void
}

export const PresetAliasForm = ({
  form,
  onFormChange,
  baseOptions,
  error,
  busy,
  onSubmit,
  onCancel,
}: PresetAliasFormProps) => {
  const aliasIdField = useId()
  const displayNameField = useId()
  const basePresetField = useId()
  const commandField = useId()
  const commandModel = useMemo(
    () => extractCommandModel(form.command, form.basePresetId, baseOptions),
    [form.command, form.basePresetId, baseOptions]
  )
  const modelWarning = useModelMismatchWarning(form.basePresetId, commandModel)
  const ime = useImeFormGuard()

  return (
    <SettingGroup caption={form.editingId ? `编辑别名 · ${form.editingId}` : '新建别名'}>
      <form
        onSubmit={(e) => {
          if (ime.isBlocked()) {
            e.preventDefault()
            return
          }
          onSubmit(e)
        }}
        {...ime.formProps}
        className="grid grid-cols-1 gap-4 px-5 py-5 sm:grid-cols-2"
      >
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
            onChange={(e) => onFormChange((prev) => ({ ...prev, id: e.target.value }))}
          />
        </Field>
        <Field label="显示名称" htmlFor={displayNameField} hint="留空则使用 Alias ID">
          <Input
            id={displayNameField}
            placeholder="例如 Claude 快速模式"
            value={form.displayName}
            onChange={(e) => onFormChange((prev) => ({ ...prev, displayName: e.target.value }))}
          />
        </Field>
        <Field label="继承预设" htmlFor={basePresetField} className="sm:col-span-2">
          <Select
            id={basePresetField}
            value={form.basePresetId}
            onChange={(e) => onFormChange((prev) => ({ ...prev, basePresetId: e.target.value }))}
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
            onChange={(e) => onFormChange((prev) => ({ ...prev, command: e.target.value }))}
          />
        </Field>
        <ModelMismatchWarning message={modelWarning} className="-mt-2 sm:col-span-2" />
        <ErrorAlert message={error} className="sm:col-span-2" />
        <div className="flex items-center justify-end gap-2.5 sm:col-span-2">
          <Button variant="ghost" size="sm" onClick={onCancel} disabled={busy}>
            取消
          </Button>
          <Button type="submit" size="sm" loading={busy}>
            {form.editingId ? '保存修改' : '创建别名'}
          </Button>
        </div>
      </form>
    </SettingGroup>
  )
}
