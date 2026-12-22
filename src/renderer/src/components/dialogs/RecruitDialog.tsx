import { useId, useState } from 'react'
import { Button, Field, Input, Modal, Textarea } from '@/ui'
import type {
  AgentNode,
  CommandPreset,
  NativeLaunchOptions,
  PermissionMode,
} from '../../../../shared/types.ts'
import { useInitialPresetSelection } from '../../hooks/useInitialPresetSelection.ts'
import { newNodeLaunchFields } from '../../native-controls-view.ts'
import {
  closeAndOpenPresetSettings,
  closeDialogIfIdle,
  pickInitialPresetId,
} from '../../preset-availability.ts'
import { CliInstallErrorAlert, useLaunchError } from '../PresetInstallHint.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { LaunchConfigWithAdvanced, useLaunchConfig } from './LaunchConfigFields.tsx'
import { useNodeCatalog } from './NativeLaunchFields.tsx'
import { RecruitWorkspaceFields, useRecruitWorkspace } from './RecruitWorktreeSection.tsx'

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

export interface RecruitSubmitInput extends NativeLaunchOptions {
  cwd?: string | null
  worktree_repo_root?: string
  name: string
  preset_id: string
  mode: PermissionMode
  model: string | null
  startup_command: string | null
  session_id: string | null
  brief: string | null
  worktree: boolean
  worktree_base: string | null
}

const buildRecruitSubmitInput = ({
  name,
  brief,
  config,
  workspace,
}: {
  name: string
  brief: string
  config: ReturnType<typeof useLaunchConfig>
  workspace: ReturnType<typeof useRecruitWorkspace>['input']
}): RecruitSubmitInput => ({
  name: name.trim() || 'worker',
  preset_id: config.presetId,
  mode: config.usingCustomCommand ? 'default' : config.permissionMode,
  model: config.usingCustomCommand ? null : config.model.trim() || null,
  startup_command: config.startupCommand.trim() || null,
  session_id: config.usingCustomCommand ? null : config.sessionId.trim() || null,
  brief: brief.trim() || null,
  ...newNodeLaunchFields(config.native, config.nativeSupport, config.usingCustomCommand),
  ...workspace,
})

export const RecruitDialog = ({
  directories,
  defaultDir,
  parentName,
  presets,
  defaultPresetId,
  catalogNode = null,
  onClose,
  onSubmit,
  onOpenPresetSettings,
}: {
  directories: string[]
  defaultDir: string | null
  parentName: string | null
  presets: CommandPreset[]
  defaultPresetId: string
  /** An existing node whose cached catalog may list verified effort values for the same CLI. */
  catalogNode?: Pick<AgentNode, 'task_id' | 'id'> | null
  onClose: () => void
  onSubmit: (input: RecruitSubmitInput) => Promise<void>
  onOpenPresetSettings?: () => void
}) => {
  const formId = useId()
  const nameId = useId()
  const briefId = useId()
  const [name, setName] = useState('')
  const [brief, setBrief] = useState('')
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)
  const workspace = useRecruitWorkspace(defaultDir)
  const config = useLaunchConfig(presets, {
    presetId: pickInitialPresetId(presets, defaultPresetId),
    permissionMode: 'full-access',
  })
  const { setPresetId } = config
  const catalog = useNodeCatalog(catalogNode)
  const isTopLevel = parentName === null
  const ime = useImeFormGuard()
  const { onPresetChange } = useInitialPresetSelection({
    open: true,
    presets,
    preferredId: defaultPresetId,
    presetId: config.presetId,
    setPresetId,
    onUserSelect: clearError,
  })

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || busy || config.presetInstallBlocked || workspace.checkingGit) return
    setBusy(true)
    clearError()
    try {
      await onSubmit(buildRecruitSubmitInput({ name, brief, config, workspace: workspace.input }))
      onClose()
    } catch (err) {
      captureError(err)
      setBusy(false)
    }
  }

  return (
    <Modal
      open
      focusFormOnOpen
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
          submitBlocked={config.presetInstallBlocked || workspace.checkingGit}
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
        <LaunchConfigWithAdvanced
          presets={presets}
          config={config}
          catalog={catalog}
          onPresetChange={onPresetChange}
          onOpenPresetSettings={closeAndOpenPresetSettings(
            closeDialogIfIdle(busy, onClose),
            onOpenPresetSettings
          )}
        />
        <RecruitWorkspaceFields
          workspace={workspace}
          directories={directories}
          defaultDir={defaultDir}
          disabled={busy}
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
