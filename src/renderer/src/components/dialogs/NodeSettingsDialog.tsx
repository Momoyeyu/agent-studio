import { Coffee, RotateCw } from 'lucide-react'
import { useId, useMemo, useState } from 'react'
import { Button, Field, Input, Modal, SegmentedControl, Switch } from '@/ui'
import type { AgentNode, CommandPreset, NodeInteractionState } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { extractCommandModel, useModelMismatchWarning } from '../../model-warning.ts'
import {
  buildNodeSettingsPatch,
  hasLaunchConfigChanges,
  isNodeKeepAwake,
  type NodeSettingsPatch,
  startupCommandSpecifiesModel,
} from '../../node-settings-form.ts'
import { ModelMismatchWarning } from '../ModelMismatchWarning.tsx'
import { CliInstallErrorAlert, useLaunchError } from '../PresetInstallHint.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { useLaunchConfig } from './LaunchConfigFields.tsx'
import { NodeSettingsInfo } from './NodeSettingsInfo.tsx'
import { ModelCombobox, PresetPicker } from './PresetPicker.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'

const IdentityFields = ({
  nameId,
  emojiId,
  name,
  emoji,
  onNameChange,
  onEmojiChange,
}: {
  nameId: string
  emojiId: string
  name: string
  emoji: string
  onNameChange: (value: string) => void
  onEmojiChange: (value: string) => void
}) => (
  <div className="grid grid-cols-[1fr_128px] gap-3.5">
    <Field label="节点名称" htmlFor={nameId} required>
      <Input
        id={nameId}
        value={name}
        placeholder="worker"
        onChange={(e) => onNameChange(e.target.value)}
      />
    </Field>
    <Field label="Emoji" htmlFor={emojiId}>
      <Input
        id={emojiId}
        value={emoji}
        placeholder="可选"
        maxLength={8}
        onChange={(e) => onEmojiChange(e.target.value)}
      />
    </Field>
  </div>
)

const LaunchDefaultsFields = ({
  presets,
  config,
  onPresetChange,
}: {
  presets: CommandPreset[]
  config: ReturnType<typeof useLaunchConfig>
  onPresetChange: () => void
}) => {
  const presetId = useId()
  const modelId = useId()
  return (
    <div className="space-y-3.5">
      <div className="text-[12px] font-medium text-faint select-none">启动默认配置</div>
      <Field label="CLI 预设" htmlFor={presetId}>
        <PresetPicker
          id={presetId}
          presets={presets}
          value={config.presetId}
          onChange={(id) => {
            config.selectPreset(id)
            onPresetChange()
          }}
        />
      </Field>
      <Field label="默认权限模式">
        <SegmentedControl
          aria-label="默认权限模式"
          options={config.permissionModeOptions.map((opt) => ({ value: opt.id, label: opt.label }))}
          value={config.permissionMode}
          onChange={config.setPermissionMode}
          disabled={config.usingCustomCommand}
        />
      </Field>
      <ModelCombobox
        id={modelId}
        presetId={config.presetId}
        value={config.model}
        onChange={config.setModel}
        disabled={config.usingCustomCommand}
      />
    </div>
  )
}

const KeepAwakeField = ({
  id,
  checked,
  disabled,
  onChange,
}: {
  id: string
  checked: boolean
  disabled: boolean
  onChange: (checked: boolean) => void
}) => (
  <div className="flex items-center justify-between gap-4 rounded-[var(--as-radius-md)] border border-line bg-fill-1/50 px-3.5 py-2.5">
    <label
      htmlFor={id}
      className="flex cursor-default items-center gap-2 text-[13px] font-medium text-ink select-none"
    >
      <Coffee size={15} strokeWidth={1.75} aria-hidden="true" className="text-muted" />
      保持唤醒
    </label>
    <Switch
      id={id}
      data-testid="node-keep-awake"
      checked={checked}
      disabled={disabled}
      onCheckedChange={onChange}
    />
  </div>
)

const NodeSettingsFooter = ({
  formId,
  busy,
  canSave,
  restartBlocked,
  isLive,
  launchChanged,
  confirmRestart,
  onConfirmRestartChange,
  onRestartApply,
  onClose,
}: {
  formId: string
  busy: boolean
  canSave: boolean
  restartBlocked: boolean
  isLive: boolean
  launchChanged: boolean
  confirmRestart: boolean
  onConfirmRestartChange: (value: boolean) => void
  onRestartApply: () => void
  onClose: () => void
}) => (
  <>
    {confirmRestart ? (
      <div className="mr-auto flex items-center gap-2 text-[12.5px] text-muted">
        <span>节点正在运行，重启将中断当前输出。</span>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => onConfirmRestartChange(false)}
        >
          取消重启
        </Button>
        <Button
          variant="danger"
          size="sm"
          loading={busy}
          disabled={restartBlocked}
          onClick={onRestartApply}
        >
          确认重启
        </Button>
      </div>
    ) : (
      isLive &&
      launchChanged && (
        <Button
          variant="secondary"
          disabled={busy || !canSave || restartBlocked}
          onClick={onRestartApply}
          className="mr-auto"
        >
          <RotateCw />
          重启并应用
        </Button>
      )
    )}
    <Button variant="secondary" onClick={onClose} disabled={busy}>
      取消
    </Button>
    <Button type="submit" form={formId} loading={busy} disabled={!canSave}>
      保存
    </Button>
  </>
)

const useNodeSettingsForm = (
  node: AgentNode,
  interaction: NodeInteractionState | undefined,
  config: ReturnType<typeof useLaunchConfig>,
  onClose: () => void,
  onSubmit: (patch: NodeSettingsPatch) => Promise<void>
) => {
  const [name, setName] = useState(node.name)
  const [emoji, setEmoji] = useState(node.emoji ?? '')
  const [keepAwake, setKeepAwake] = useState(() => isNodeKeepAwake(node))
  const { error, installHint, clearError, captureError } = useLaunchError()
  const [busy, setBusy] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const isLive = node.status === 'running' || node.status === 'idle' || node.status === 'starting'
  const needsBusyConfirm = node.status === 'running' || Boolean(interaction)

  const buildPatch = (): NodeSettingsPatch | null =>
    name.trim()
      ? buildNodeSettingsPatch({
          name,
          emoji,
          presetId: config.presetId,
          model: config.model,
          mode: config.permissionMode,
          startupCommand: config.startupCommand,
          keepAwake,
        })
      : null

  // Saving defaults never launches a process (next launch stays kernel-guarded); restarting does.
  const save = async (restartAfter: boolean) => {
    const patch = buildPatch()
    if (!patch || busy || (restartAfter && config.presetInstallBlocked)) return
    setBusy(true)
    clearError()
    try {
      await onSubmit(patch)
      if (restartAfter) {
        const presetChanged = patch.preset_id !== undefined && patch.preset_id !== node.preset_id
        const modelChanged =
          patch.model !== undefined && (patch.model ?? '').trim() !== (node.model ?? '').trim()
        await api.restartNode(node.task_id, node.id, presetChanged || modelChanged)
      }
      onClose()
    } catch (err) {
      captureError(err)
      setBusy(false)
    }
  }

  const currentPatch = buildPatch()
  const handleRestartApply = () => {
    if (needsBusyConfirm && !confirmRestart) {
      setConfirmRestart(true)
      return
    }
    void save(true)
  }

  return {
    name,
    setName,
    emoji,
    setEmoji,
    keepAwake,
    setKeepAwake,
    error,
    installHint,
    clearError,
    busy,
    isLive,
    confirmRestart,
    setConfirmRestart,
    canSave: Boolean(name.trim()),
    restartBlocked: config.presetInstallBlocked,
    launchChanged: currentPatch ? hasLaunchConfigChanges(node, currentPatch) : false,
    save,
    handleRestartApply,
  }
}

export const NodeSettingsDialog = ({
  node,
  presets,
  hasChildren,
  interaction,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  hasChildren: boolean
  interaction?: NodeInteractionState
  onClose: () => void
  onSubmit: (patch: NodeSettingsPatch) => Promise<void>
}) => {
  const formId = useId()
  const nameId = useId()
  const emojiId = useId()
  const keepAwakeId = useId()
  const startupCmdId = useId()
  const fallbackPreset = presets.some((p) => p.id === node.preset_id)
    ? node.preset_id
    : (presets[0]?.id ?? 'claude')
  const config = useLaunchConfig(presets, {
    presetId: fallbackPreset,
    permissionMode: node.mode,
    model: node.model ?? '',
    startupCommand: node.startup_command ?? '',
  })
  const form = useNodeSettingsForm(node, interaction, config, onClose, onSubmit)
  const ime = useImeFormGuard()
  const commandHasModel = startupCommandSpecifiesModel(
    config.startupCommand,
    config.selectedPreset?.base_preset_id ?? config.selectedPreset?.id ?? ''
  )
  const startupModel = useMemo(
    () => extractCommandModel(config.startupCommand, config.presetId, presets),
    [config.startupCommand, config.presetId, presets]
  )
  const startupModelWarning = useModelMismatchWarning(config.presetId, startupModel)

  return (
    <Modal
      open
      onOpenChange={(v) => !v && !form.busy && onClose()}
      title={`节点设置 · ${node.name}`}
      description="管理节点身份与下次启动的默认配置，不会打断当前运行中的会话。"
      width="max-w-[560px]"
      footer={
        <NodeSettingsFooter
          formId={formId}
          busy={form.busy}
          canSave={form.canSave}
          restartBlocked={form.restartBlocked}
          isLive={form.isLive}
          launchChanged={form.launchChanged}
          confirmRestart={form.confirmRestart}
          onConfirmRestartChange={form.setConfirmRestart}
          onRestartApply={form.handleRestartApply}
          onClose={onClose}
        />
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault()
          if (ime.isBlocked()) return
          void form.save(false)
        }}
        {...ime.formProps}
        className="space-y-4"
      >
        <IdentityFields
          nameId={nameId}
          emojiId={emojiId}
          name={form.name}
          emoji={form.emoji}
          onNameChange={form.setName}
          onEmojiChange={form.setEmoji}
        />
        <NodeSettingsInfo node={node} presets={presets} hasChildren={hasChildren} />
        <KeepAwakeField
          id={keepAwakeId}
          checked={form.keepAwake}
          disabled={form.busy}
          onChange={form.setKeepAwake}
        />
        <LaunchDefaultsFields presets={presets} config={config} onPresetChange={form.clearError} />
        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={config.startupCommand}
          onChange={config.setStartupCommand}
        />
        {commandHasModel && (
          <p className="-mt-1 text-[12px] text-muted">
            启动指令中已指定模型，每次启动都会覆盖会话内切换
          </p>
        )}
        <ModelMismatchWarning message={startupModelWarning} className="-mt-2" />
        <p className="rounded-[var(--as-radius-sm)] bg-fill-1/70 px-3 py-2 text-[12px] leading-relaxed text-muted">
          默认配置将在下次新建会话或接力时生效。只想切换当前对话的模型？在终端输入 /model 即可。
        </p>
        <CliInstallErrorAlert message={form.error} installHint={form.installHint} />
      </form>
    </Modal>
  )
}
