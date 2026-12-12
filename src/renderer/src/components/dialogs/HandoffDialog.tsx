import { ArrowLeftRight } from 'lucide-react'
import { useId } from 'react'
import { Button, ErrorAlert, Modal } from '@/ui'
import type { stripSessionResumeArgs } from '../../../../shared/handoff-command.ts'
import type { AgentNode, CommandPreset } from '../../../../shared/types.ts'
import type { HandoffSubmitInput } from '../../handoff-form.ts'
import { CliIcon } from '../icons.tsx'
import { NodeConfigBadges } from '../NodeConfigBadges.tsx'
import { LaunchConfigFields } from './LaunchConfigFields.tsx'
import { StartupCommandSection } from './StartupCommandSection.tsx'
import { useHandoffForm } from './useHandoffForm.ts'

const HandoffSourceSummary = ({ node, presets }: { node: AgentNode; presets: CommandPreset[] }) => (
  <div className="flex flex-wrap items-center gap-2 rounded-[var(--as-radius-md)] border border-line bg-fill-1/60 px-3.5 py-2.5 text-[12.5px] text-muted">
    <span className="text-faint select-none">当前</span>
    <CliIcon
      presetId={node.preset_id}
      presets={presets}
      startupCommand={node.startup_command}
      size={16}
    />
    <NodeConfigBadges node={node} presets={presets} surface="fill-2" />
  </div>
)

const StrippedResumeHint = ({
  stripped,
}: {
  stripped: ReturnType<typeof stripSessionResumeArgs> | null
}) => {
  if (!stripped?.stripped) return null
  return (
    <div className="-mt-2 space-y-1 px-1 text-[12px] text-muted">
      <p>接力启动时将自动移除会话恢复参数，以全新会话启动</p>
      {stripped.command && (
        <p className="break-all font-mono text-[11.5px] text-faint">实际执行：{stripped.command}</p>
      )}
    </div>
  )
}

export const HandoffDialog = ({
  node,
  presets,
  onClose,
  onSubmit,
}: {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onSubmit: (input: HandoffSubmitInput) => Promise<void>
}) => {
  const formId = useId()
  const startupCmdId = useId()
  const {
    config,
    error,
    busy,
    submitDisabled,
    handoffBoundaryError,
    strippedHandoffCmd,
    handlePresetChange,
    clearError,
    runSubmit,
  } = useHandoffForm({ node, presets, onClose, onSubmit })

  return (
    <Modal
      open
      onOpenChange={(v) => !v && !busy && onClose()}
      title={`接力 · ${node.name}`}
      description="继承当前节点上下文，开启新会话或换用其他 CLI 继续。"
      width="max-w-[560px]"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button type="submit" form={formId} loading={busy} disabled={submitDisabled}>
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
          void runSubmit()
        }}
        className="space-y-4"
      >
        <HandoffSourceSummary node={node} presets={presets} />

        <LaunchConfigFields
          presets={presets}
          config={config}
          className="space-y-3.5"
          cliLabel="目标 CLI"
          sessionLabel="目标 Session ID"
          sessionPlaceholder="留空开启全新会话"
          sessionHint="Session ID 留空将开启全新会话并继承当前上下文；填写其他 Session ID 则切换到该会话"
          onPresetChange={handlePresetChange}
          onSessionIdChange={clearError}
        />

        <StartupCommandSection
          id={startupCmdId}
          preset={config.selectedPreset}
          value={config.startupCommand}
          onChange={(v) => {
            config.setStartupCommand(v)
            clearError()
          }}
        />
        <StrippedResumeHint stripped={strippedHandoffCmd} />

        <ErrorAlert message={handoffBoundaryError || error} />
      </form>
    </Modal>
  )
}
