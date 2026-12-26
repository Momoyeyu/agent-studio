import { ArrowLeftRight, ChevronDown } from 'lucide-react'
import { useId } from 'react'
import { Button, cn, Field, Modal, Textarea } from '@/ui'
import { resolveNodeDisplayConfig } from '../../../../shared/node-config.ts'
import { formatShortSessionId } from '../../../../shared/presets.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import type { HandoffSubmitInput } from '../../handoff-form.ts'
import { launchStateText } from '../../native-controls-view.ts'
import {
  closeAndOpenPresetSettings,
  closeDialogIfIdle,
  visiblePickerPresets,
} from '../../preset-availability.ts'
import { CliIcon } from '../icons.tsx'
import { CliInstallErrorAlert, PresetUnavailableNotice } from '../PresetInstallHint.tsx'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { DirectoryField } from './DirectoryField.tsx'
import { SessionIdField } from './LaunchConfigFields.tsx'
import { NativeLaunchFields, useNodeCatalog } from './NativeLaunchFields.tsx'
import { ModelCombobox, PresetPicker } from './PresetPicker.tsx'
import { useHandoffForm } from './useHandoffForm.ts'

const SourcePill = ({ children, mono }: { children: React.ReactNode; mono?: boolean }) => (
  <span
    className={cn(
      'max-w-[180px] truncate rounded-full bg-fill-2 px-2.5 py-0.5 text-[11.5px] text-muted',
      mono && 'font-mono'
    )}
  >
    {children}
  </span>
)

const HandoffSourceSummary = ({ node, presets }: { node: AgentNode; presets: CommandPreset[] }) => {
  const display = resolveNodeDisplayConfig(
    node,
    presets.find((p) => p.id === node.preset_id),
    presets
  )
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[12.5px] text-muted">
      <span className="text-faint select-none">当前</span>
      <CliIcon
        presetId={node.preset_id}
        presets={presets}
        startupCommand={node.startup_command}
        fallbackBrand={node.resolved_brand}
        size={16}
      />
      <SourcePill>{display.cliLabel}</SourcePill>
      <SourcePill mono={Boolean(display.model)}>{display.model ?? '默认模型'}</SourcePill>
      {display.sessionId && <SourcePill mono>{formatShortSessionId(display.sessionId)}</SourcePill>}
      {node.effort && <SourcePill mono>强度 {node.effort}</SourcePill>}
      {typeof node.swarm === 'boolean' && (
        <SourcePill>Swarm {launchStateText(node.swarm)}</SourcePill>
      )}
    </div>
  )
}

const HandoffTargetField = ({
  id,
  presets,
  form,
  onOpenPresetSettings,
}: {
  id: string
  presets: CommandPreset[]
  form: ReturnType<typeof useHandoffForm>
  onOpenPresetSettings?: () => void
}) => (
  <>
    <Field label="目标 CLI" htmlFor={id}>
      <PresetPicker
        id={id}
        presets={presets}
        value={form.presetId}
        onChange={form.selectPreset}
        onOpenPresetSettings={onOpenPresetSettings}
      />
    </Field>
    {form.selectedPreset?.installed === false && visiblePickerPresets(presets).length > 0 && (
      <PresetUnavailableNotice
        message={`目标 CLI ${form.selectedPreset.display_name} 未安装，请切换或前往设置安装`}
        onOpenPresetSettings={onOpenPresetSettings}
      />
    )}
  </>
)

const HandoffAdvancedFields = ({
  node,
  directories,
  form,
}: {
  node: AgentNode
  directories: string[]
  form: ReturnType<typeof useHandoffForm>
}) => {
  const modelId = useId()
  const sessionInputId = useId()
  const catalog = useNodeCatalog(node)
  return (
    <>
      <div className="grid grid-cols-2 gap-3.5">
        <ModelCombobox
          id={modelId}
          presetId={form.presetId}
          value={form.model}
          onChange={form.setModel}
        />
        <SessionIdField
          id={sessionInputId}
          label="目标 Session ID"
          preset={form.selectedPreset}
          value={form.sessionId}
          placeholder="留空开启全新会话"
          onChange={(value) => {
            form.setSessionId(value)
            form.clearError()
          }}
        />
      </div>
      <NativeLaunchFields
        brand={form.brand}
        draft={form.native}
        onChange={form.setNative}
        catalog={catalog}
      />
      <DirectoryField
        label="目标工作目录"
        directories={directories}
        defaultDir={node.cwd}
        override={form.cwdOverride}
        onChange={form.setCwdOverride}
        disabled={form.busy}
      />
    </>
  )
}

export const HandoffDialog = ({
  node,
  directories,
  presets,
  onClose,
  onSubmit,
  onOpenPresetSettings,
}: {
  node: AgentNode
  directories: string[]
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: HandoffSubmitInput) => Promise<void>
  onOpenPresetSettings?: () => void
}) => {
  const formId = useId()
  const presetSelectId = useId()
  const noteId = useId()
  const form = useHandoffForm({ node, presets, onClose, onSubmit })
  const ime = useImeFormGuard()

  return (
    <Modal
      open
      focusFormOnOpen={'[role="radio"][tabindex="0"]'}
      onOpenChange={(v) => !v && !form.busy && onClose()}
      title={`接力 · ${node.name}`}
      description="继承当前节点上下文，开启新会话或换用其他 CLI 继续。"
      width="max-w-[560px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={form.busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={form.busy} disabled={form.submitDisabled}>
            <ArrowLeftRight />
            开始接力
          </Button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault()
          if (ime.isBlocked()) return
          void form.runSubmit()
        }}
        {...ime.formProps}
        className="space-y-4"
      >
        <HandoffSourceSummary node={node} presets={presets} />

        <HandoffTargetField
          id={presetSelectId}
          presets={presets}
          form={form}
          onOpenPresetSettings={closeAndOpenPresetSettings(
            closeDialogIfIdle(form.busy, onClose),
            onOpenPresetSettings
          )}
        />

        <Field label="交接说明（可选）" htmlFor={noteId}>
          <Textarea
            id={noteId}
            value={form.note}
            onChange={(e) => form.setNote(e.target.value)}
            placeholder="补充需要新会话重点关注的事项…"
            rows={3}
            className="resize-y text-[13px]"
          />
        </Field>

        <div className="space-y-3">
          <button
            type="button"
            aria-expanded={form.advancedOpen}
            onClick={() => form.setAdvancedOpen(!form.advancedOpen)}
            className="inline-flex cursor-pointer items-center gap-1 text-[12px] font-medium text-muted hover:text-ink"
          >
            <ChevronDown
              size={13}
              className={cn('transition-transform', !form.advancedOpen && '-rotate-90')}
            />
            高级选项
          </button>
          {form.advancedOpen && (
            <HandoffAdvancedFields node={node} directories={directories} form={form} />
          )}
          {form.presetId !== form.sourcePresetId && (
            <p className="text-[12px] text-muted">
              已切换目标 CLI：模型栏留空将使用目标 CLI 的默认模型。
            </p>
          )}
          {node.startup_command?.trim() && (
            <p className="text-[12px] text-muted">
              当前节点使用自定义启动指令；接力将按目标 CLI
              预设开启新会话。如需修改默认启动指令，请前往「节点设置」。
            </p>
          )}
        </div>

        <CliInstallErrorAlert
          message={form.handoffBoundaryError || form.error}
          installHint={form.handoffBoundaryError ? '' : form.installHint}
        />
      </form>
    </Modal>
  )
}
