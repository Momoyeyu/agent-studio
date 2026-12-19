import { useEffect, useId, useState } from 'react'
import { Button, ErrorAlert, Field, formatErrorMessage, Input, Modal, Textarea } from '@/ui'
import type { CommandPreset, PermissionMode } from '../../../../shared/types.ts'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { canOfferWorktree, resolveRecruitWorktreeInput } from '../worktree-ui.ts'
import { LaunchConfigFields, useLaunchConfig } from './LaunchConfigFields.tsx'
import { RecruitWorktreeSection, useProjectGitInfo } from './RecruitWorktreeSection.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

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
  const isTopLevel = parentName === null
  const ime = useImeFormGuard()

  useEffect(() => {
    setPresetId(defaultPresetId)
  }, [defaultPresetId, setPresetId])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || busy) return
    setBusy(true)
    setError('')
    try {
      await onSubmit({
        name: name.trim() || 'worker',
        preset_id: presetId,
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
      onOpenChange={(v) => !v && !busy && onClose()}
      title={isTopLevel ? '新建顶层 Agent' : '招聘子 Agent'}
      description={
        isTopLevel
          ? '在当前任务下创建一个独立的顶层 Agent。'
          : `作为 ${parentName} 的子节点，由其直接领导与协作。`
      }
      width="max-w-[540px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy}>
            {isTopLevel ? '创建' : '招聘'}
          </Button>
        </>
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
