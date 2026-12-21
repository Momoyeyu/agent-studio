import { useEffect, useId, useState } from 'react'
import { Button, Field, Input, Modal } from '@/ui'
import type { CommandPreset, PermissionMode } from '../../../../shared/types.ts'
import { useInitialPresetSelection } from '../../hooks/useInitialPresetSelection.ts'
import {
  closeAndOpenPresetSettings,
  closeDialogIfIdle,
  pickInitialPresetId,
} from '../../preset-availability.ts'
import { CliInstallErrorAlert, useLaunchError } from '../PresetInstallHint.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { LaunchConfigWithAdvanced, useLaunchConfig } from './LaunchConfigFields.tsx'

const TaskIdentityFields = ({
  nameId,
  rootNameId,
  name,
  rootName,
  onNameChange,
  onRootNameChange,
}: {
  nameId: string
  rootNameId: string
  name: string
  rootName: string
  onNameChange: (value: string) => void
  onRootNameChange: (value: string) => void
}) => (
  <div className="grid grid-cols-2 gap-3.5">
    <Field label="任务名称" htmlFor={nameId} required>
      <Input
        id={nameId}
        placeholder="任务名称"
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
      />
    </Field>
    <Field label="首个 Agent 名称" htmlFor={rootNameId}>
      <Input
        id={rootNameId}
        placeholder="worker"
        value={rootName}
        onChange={(e) => onRootNameChange(e.target.value)}
      />
    </Field>
  </div>
)

export interface TaskCreateInput {
  name: string
  root_name: string
  preset_id: string
  mode: PermissionMode
  model: string | null
  startup_command: string | null
  session_id: string | null
}

export const TaskDialog = ({
  open,
  onOpenChange,
  presets,
  onCreate,
  onOpenPresetSettings,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  presets: CommandPreset[]
  onCreate: (input: TaskCreateInput) => Promise<void>
  onOpenPresetSettings?: () => void
}) => {
  const formId = useId()
  const nameId = useId()
  const rootNameId = useId()
  const [name, setName] = useState('')
  const [rootName, setRootName] = useState('worker')
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)
  const config = useLaunchConfig(presets, {
    presetId: pickInitialPresetId(presets),
    permissionMode: 'auto',
  })
  const { presetId, usingCustomCommand, setPresetId, setModel, setSessionId, setStartupCommand } =
    config

  const ime = useImeFormGuard(open)
  const { onPresetChange } = useInitialPresetSelection({
    open,
    presets,
    presetId,
    setPresetId,
    onUserSelect: clearError,
  })

  useEffect(() => {
    if (!open) return
    setRootName('worker')
    setSessionId('')
    setStartupCommand('')
    clearError()
  }, [open, setSessionId, setStartupCommand, clearError])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || !name.trim() || busy || config.presetInstallBlocked) return
    setBusy(true)
    clearError()
    try {
      await onCreate({
        name: name.trim(),
        root_name: rootName.trim() || 'worker',
        preset_id: presetId,
        mode: usingCustomCommand ? 'default' : config.permissionMode,
        model: usingCustomCommand ? null : config.model.trim() || null,
        startup_command: config.startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : config.sessionId.trim() || null,
      })
      onOpenChange(false)
      setName('')
      setRootName('worker')
      setModel('')
      setSessionId('')
      setStartupCommand('')
    } catch (err) {
      captureError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      focusFormOnOpen
      onOpenChange={onOpenChange}
      title="新建任务"
      description="创建一个独立工作区，并配置首个顶层 Agent。"
      width="max-w-[540px]"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={busy}
            disabled={!name.trim() || config.presetInstallBlocked}
          >
            创建任务
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} {...ime.formProps} className="space-y-4">
        <TaskIdentityFields
          nameId={nameId}
          rootNameId={rootNameId}
          name={name}
          rootName={rootName}
          onNameChange={setName}
          onRootNameChange={setRootName}
        />
        <LaunchConfigWithAdvanced
          presets={presets}
          config={config}
          onPresetChange={onPresetChange}
          onOpenPresetSettings={closeAndOpenPresetSettings(
            closeDialogIfIdle(busy, () => onOpenChange(false)),
            onOpenPresetSettings
          )}
        />
        <CliInstallErrorAlert message={error} installHint={installHint} />
      </form>
    </Modal>
  )
}
