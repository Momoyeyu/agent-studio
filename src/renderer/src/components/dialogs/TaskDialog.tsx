import { useId, useState } from 'react'
import { Button, Field, Input, Modal, Select } from '@/ui'
import type {
  CommandPreset,
  NativeLaunchOptions,
  PermissionMode,
  Project,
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
import { DirectoryField } from './DirectoryField.tsx'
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

const TaskLocationFields = ({
  project,
  projects,
  override,
  onProjectChange,
  onDirectoryChange,
  disabled,
}: {
  project: Project | undefined
  projects: Project[]
  override: string | null
  onProjectChange: (id: string | null) => void
  onDirectoryChange: (dir: string | null) => void
  disabled: boolean
}) => (
  <>
    <Field label="归属项目">
      <Select
        aria-label="归属项目"
        value={project?.id ?? ''}
        disabled={disabled}
        onChange={(event) => onProjectChange(event.target.value || null)}
      >
        <option value="">不归属项目（独立任务）</option>
        {projects.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </Select>
    </Field>
    <DirectoryField
      directories={project?.directories ?? []}
      defaultDir={project?.directories[0] ?? null}
      override={override}
      onChange={onDirectoryChange}
      disabled={disabled}
    />
  </>
)

export interface TaskCreateInput extends NativeLaunchOptions {
  project_id: string | null
  cwd: string | null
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
  projects,
  selectedProjectId,
  onCreate,
  onOpenPresetSettings,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  presets: CommandPreset[]
  projects: Project[]
  selectedProjectId: string | null
  onCreate: (input: TaskCreateInput) => Promise<void>
  onOpenPresetSettings?: () => void
}) => {
  const formId = useId()
  const nameId = useId()
  const rootNameId = useId()
  const [name, setName] = useState('')
  const [rootName, setRootName] = useState('worker')
  const [projectId, setProjectId] = useState(selectedProjectId)
  const [cwdOverride, setCwdOverride] = useState<string | null>(null)
  const project = projects.find(({ id }) => id === projectId)
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)
  const config = useLaunchConfig(presets, {
    presetId: pickInitialPresetId(presets),
    permissionMode: 'auto',
  })
  const { presetId, usingCustomCommand, setPresetId } = config

  const ime = useImeFormGuard(open)
  const { onPresetChange } = useInitialPresetSelection({
    open,
    presets,
    presetId,
    setPresetId,
    onUserSelect: clearError,
  })

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (ime.isBlocked() || !name.trim() || busy || config.presetInstallBlocked) return
    setBusy(true)
    clearError()
    try {
      await onCreate({
        project_id: project?.id ?? null,
        cwd: cwdOverride?.trim() || null,
        name: name.trim(),
        root_name: rootName.trim() || 'worker',
        preset_id: presetId,
        mode: usingCustomCommand ? 'default' : config.permissionMode,
        model: usingCustomCommand ? null : config.model.trim() || null,
        startup_command: config.startupCommand.trim() || null,
        session_id: usingCustomCommand ? null : config.sessionId.trim() || null,
        ...newNodeLaunchFields(config.native, config.nativeSupport, usingCustomCommand),
      })
      onOpenChange(false)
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
      onOpenChange={(next) => !busy && onOpenChange(next)}
      title="新建任务"
      description="创建一个独立工作区，并配置首个顶层 Agent。"
      width="max-w-[540px]"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={() => onOpenChange(false)}>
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
        <TaskLocationFields
          project={project}
          projects={projects}
          override={cwdOverride}
          onProjectChange={setProjectId}
          onDirectoryChange={setCwdOverride}
          disabled={busy}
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
