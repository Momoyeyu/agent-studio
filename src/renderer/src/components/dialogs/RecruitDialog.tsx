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
import { canOfferWorktree, resolveRecruitWorktreeInput } from '../worktree-ui.ts'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { RecruitWorktreeSection, useProjectGitInfo } from './RecruitWorktreeSection.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

const ROLE_OPTIONS = [
  { value: 'worker', label: 'Worker' },
  { value: 'leader', label: 'Leader' },
]

const RecruitNameRoleFields = ({
  nameId,
  name,
  role,
  onNameChange,
  onRoleChange,
}: {
  nameId: string
  name: string
  role: NodeRole
  onNameChange: (name: string) => void
  onRoleChange: (role: NodeRole) => void
}) => (
  <div className="grid grid-cols-2 gap-3.5">
    <Field label="名称" htmlFor={nameId} required>
      <Input
        id={nameId}
        placeholder="名称"
        value={name}
        onChange={(e) => onNameChange(e.target.value)}
      />
    </Field>
    <Field label="角色">
      <SegmentedControl
        aria-label="角色"
        options={ROLE_OPTIONS}
        value={role}
        onChange={(v) => onRoleChange(v as NodeRole)}
      />
    </Field>
  </div>
)

export const RecruitDialog = ({
  projectId,
  parentName,
  presets,
  defaultPresetId,
  onClose,
  onSubmit,
}: {
  projectId: string | null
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
    worktree: boolean
    worktree_base: string | null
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
  const gitInfo = useProjectGitInfo(projectId)
  const [worktreeEnabled, setWorktreeEnabled] = useState(true)
  const [worktreeBase, setWorktreeBase] = useState('')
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
        ...resolveRecruitWorktreeInput(canOfferWorktree(gitInfo) && worktreeEnabled, worktreeBase),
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
        <RecruitNameRoleFields
          nameId={nameId}
          name={name}
          role={role}
          onNameChange={setName}
          onRoleChange={setRole}
        />
        <LaunchConfigFields presets={presets} config={config} />
        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={startupCommand}
          onChange={config.setStartupCommand}
        />
        <RecruitWorktreeSection
          gitInfo={gitInfo}
          enabled={worktreeEnabled}
          baseRef={worktreeBase}
          onEnabledChange={setWorktreeEnabled}
          onBaseRefChange={setWorktreeBase}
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
