import { useEffect, useId, useState } from 'react'
import { Button, ErrorAlert, Field, formatErrorMessage, Input, Modal } from '@/ui'
import type { CommandPreset, PermissionMode } from '../../../../shared/types.ts'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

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
  const startupCmdId = useId()
  const defaultPreset = presets.find((p) => !p.is_builtin)?.id ?? presets[0]?.id ?? 'claude'
  const [name, setName] = useState('')
  const [rootName, setRootName] = useState('worker')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const config = useLaunchConfig(presets, { presetId: defaultPreset, permissionMode: 'auto' })
  const {
    presetId,
    permissionMode,
    model,
    sessionId,
    startupCommand,
    usingCustomCommand,
    setPresetId,
    setModel,
    setSessionId,
    setStartupCommand,
  } = config

  const ime = useImeFormGuard(open)

  useEffect(() => {
    if (open) {
      setPresetId(defaultPreset)
      setRootName('worker')
      setSessionId('')
      setStartupCommand('')
      setError('')
    }
  }, [open, defaultPreset, setPresetId, setSessionId, setStartupCommand])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || !name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onCreate({
        name: name.trim(),
        root_name: rootName.trim() || 'worker',
        preset_id: presetId,
        mode: usingCustomCommand ? 'default' : permissionMode,
        model: usingCustomCommand ? null : model.trim() || null,
        startup_command: startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : sessionId.trim() || null,
      })
      onOpenChange(false)
      setName('')
      setRootName('worker')
      setModel('')
      setSessionId('')
      setStartupCommand('')
    } catch (err) {
      setError(formatErrorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="新建任务"
      description="创建一个独立工作区，并配置首个顶层 Agent。"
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
      <form id={formId} onSubmit={submit} {...ime.formProps} className="space-y-4">
        <div className="grid grid-cols-2 gap-3.5">
          <Field label="任务名称" htmlFor={nameId} required>
            <Input
              id={nameId}
              placeholder="任务名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Field label="首个 Agent 名称" htmlFor={rootNameId}>
            <Input
              id={rootNameId}
              placeholder="worker"
              value={rootName}
              onChange={(e) => setRootName(e.target.value)}
            />
          </Field>
        </div>
        <LaunchConfigFields presets={presets} config={config} />
        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={startupCommand}
          onChange={setStartupCommand}
        />
        <ErrorAlert message={error} />
      </form>
    </Modal>
  )
}
