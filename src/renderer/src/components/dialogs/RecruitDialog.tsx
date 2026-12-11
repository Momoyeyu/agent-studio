import { useEffect, useId, useState } from 'react'
import {
  Button,
  ErrorAlert,
  Field,
  formatErrorMessage,
  Input,
  Modal,
  SegmentedControl,
  Textarea,
} from '@/ui'
import type { CommandPreset, NodeRole, PermissionMode } from '../../../../shared/types.ts'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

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
  const startupCmdId = useId()
  const briefId = useId()
  const [name, setName] = useState('')
  const [role, setRole] = useState<NodeRole>('worker')
  const [brief, setBrief] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const config = useLaunchConfig(presets, {
    presetId: defaultPresetId,
    permissionMode: 'full-access',
  })
  const {
    presetId,
    permissionMode,
    model,
    sessionId,
    startupCommand,
    usingCustomCommand,
    setPresetId,
  } = config

  useEffect(() => {
    setPresetId(defaultPresetId)
  }, [defaultPresetId, setPresetId])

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
        mode: usingCustomCommand ? 'default' : permissionMode,
        model: usingCustomCommand ? null : model.trim() || null,
        startup_command: startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : sessionId.trim() || null,
        brief: brief.trim() || null,
      })
      onClose()
    } catch (err) {
      setError(formatErrorMessage(err))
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
        <LaunchConfigFields presets={presets} config={config} />
        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={startupCommand}
          onChange={config.setStartupCommand}
        />
        <Field label="初始任务" htmlFor={briefId}>
          <Textarea
            id={briefId}
            placeholder="初始任务"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </Field>
        <ErrorAlert message={error} />
      </form>
    </Modal>
  )
}
