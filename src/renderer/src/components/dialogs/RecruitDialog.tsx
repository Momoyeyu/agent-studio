import { useEffect, useId, useState } from 'react'
import { Button, Field, Input, Modal, Textarea } from '@/ui'
import type { CommandPreset, PermissionMode } from '../../../../shared/types.ts'
import { CliInstallErrorAlert, useLaunchError } from '../PresetInstallHint.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { canOfferWorktree, resolveRecruitWorktreeInput } from '../worktree-ui.ts'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { RecruitWorktreeSection, useProjectGitInfo } from './RecruitWorktreeSection.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

const RecruitFooter = ({
  formId,
  isTopLevel,
  busy,
  submitBlocked,
  onClose,
}: {
  formId: string
  isTopLevel: boolean
  busy: boolean
  submitBlocked: boolean
  onClose: () => void
}) => (
  <>
    <Button variant="secondary" onClick={onClose} disabled={busy}>
      取消
    </Button>
    <Button type="submit" form={formId} loading={busy} disabled={submitBlocked}>
      {isTopLevel ? '创建' : '招聘'}
    </Button>
  </>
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
  parentName: string | null
  presets: CommandPreset[]
  defaultPresetId: string
  onClose: () => void
  onSubmit: (input: {
    name: string
    preset_id: string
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
  const [brief, setBrief] = useState('')
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)
  const gitInfo = useProjectGitInfo(projectId)
  const [worktreeEnabled, setWorktreeEnabled] = useState(true)
  const [worktreeBase, setWorktreeBase] = useState('')
  const config = useLaunchConfig(presets, {
    presetId: defaultPresetId,
    permissionMode: 'full-access',
  })
  const { setPresetId, usingCustomCommand } = config
  const isTopLevel = parentName === null
  const ime = useImeFormGuard()

  useEffect(() => {
    setPresetId(defaultPresetId)
  }, [defaultPresetId, setPresetId])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || busy || config.presetInstallBlocked) return
    setBusy(true)
    clearError()
    try {
      await onSubmit({
        name: name.trim() || 'worker',
        preset_id: config.presetId,
        mode: usingCustomCommand ? 'default' : config.permissionMode,
        model: usingCustomCommand ? null : config.model.trim() || null,
        startup_command: config.startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : config.sessionId.trim() || null,
        brief: brief.trim() || null,
        ...resolveRecruitWorktreeInput(canOfferWorktree(gitInfo) && worktreeEnabled, worktreeBase),
      })
      onClose()
    } catch (err) {
      captureError(err)
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      onOpenChange={(v) => !v && !busy && onClose()}
      title={isTopLevel ? '新建顶层 Agent' : '招聘子 Agent'}
      description={
        isTopLevel
          ? '在当前任务下创建一个独立的顶层 Agent。'
          : `作为 ${parentName} 的子节点，由其直接领导与协作。`
      }
      width="max-w-[540px]"
      footer={
        <RecruitFooter
          formId={formId}
          isTopLevel={isTopLevel}
          busy={busy}
          submitBlocked={config.presetInstallBlocked}
          onClose={onClose}
        />
      }
    >
      <form id={formId} onSubmit={submit} {...ime.formProps} className="space-y-4">
        <Field label="名称" htmlFor={nameId} hint="留空将自动命名为 worker / worker-2 / …">
          <Input
            id={nameId}
            placeholder="worker"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <LaunchConfigFields presets={presets} config={config} onPresetChange={clearError} />
        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={config.startupCommand}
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
        <CliInstallErrorAlert message={error} installHint={installHint} />
      </form>
    </Modal>
  )
}
