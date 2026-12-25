import { Loader2, SendHorizontal, Settings2, TriangleAlert } from 'lucide-react'
import { useId, useRef, useState } from 'react'
import { Button, ConfirmDialog, ErrorAlert, Input, Modal } from '@/ui'
import type { AgentNode, CommandPreset, NativeCatalog } from '../../../../shared/types.ts'
import { useNativeCatalog, useNativeCommandSender } from '../../hooks/useNativeCommands.ts'
import {
  linePersistence,
  persistenceText,
  resolvePresetBrand,
  sessionOnlyRoute,
  slashLineError,
} from '../../native-controls-view.ts'
import { useImeFormGuard } from '../use-ime-composition-guard.ts'
import { NativeCommandList, NativeLaunchSummary } from './NativeCatalogSections.tsx'
import { NativeCommandResultCard } from './NativeCommandResult.tsx'

interface PendingCommand {
  line: string
  name: string
}

/** States the persistence effect before anything is typed, and offers the launch-option route. */
const PersistenceConfirm = ({
  pending,
  brand,
  catalog,
  onClose,
  onConfirm,
  onOpenSettings,
}: {
  pending: PendingCommand
  brand: string
  catalog: NativeCatalog | null
  onClose: () => void
  onConfirm: () => Promise<void>
  onOpenSettings: () => void
}) => {
  const route = sessionOnlyRoute(catalog, pending.name)
  return (
    <ConfirmDialog
      title={`发送 ${pending.name}？`}
      description="这条命令可能把设置保存为默认值，之后新开的会话也会沿用。"
      confirmLabel="仍然发送"
      cancelLabel="取消"
      danger={false}
      onClose={onClose}
      onConfirm={onConfirm}
    >
      <div className="space-y-2.5" data-persistence-confirm={pending.name}>
        <p className="flex items-start gap-2 rounded-[var(--as-radius-sm)] bg-warning/10 px-3 py-2 text-[13px] text-ink">
          <TriangleAlert size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          {persistenceText(brand, pending.name)}
        </p>
        {route && (
          <div className="flex items-center justify-between gap-3 text-[12.5px] text-muted">
            <span className="min-w-0">
              不写入默认值：改用{route.label}启动参数{' '}
              <code className="font-mono text-[11.5px] text-ink/80">{route.syntax}</code>
              ，下次启动生效
            </span>
            <Button variant="ghost" size="sm" className="shrink-0" onClick={onOpenSettings}>
              <Settings2 />
              节点设置
            </Button>
          </div>
        )}
      </div>
    </ConfirmDialog>
  )
}

const NativeCommandInput = ({
  inputRef,
  value,
  error,
  sending,
  disabled,
  onChange,
  onSubmit,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>
  value: string
  error: string | null
  sending: boolean
  disabled: boolean
  onChange: (value: string) => void
  onSubmit: () => void
}) => {
  const inputId = useId()
  const ime = useImeFormGuard()
  return (
    <form
      aria-label="发送原生命令"
      onSubmit={(event) => {
        event.preventDefault()
        if (!ime.isBlocked()) onSubmit()
      }}
      {...ime.formProps}
      className="space-y-1.5"
    >
      <div className="flex items-center gap-2">
        <Input
          ref={inputRef}
          id={inputId}
          aria-label="原生命令"
          placeholder="/model"
          spellCheck={false}
          autoComplete="off"
          value={value}
          invalid={Boolean(error)}
          onChange={(event) => onChange(event.target.value)}
          className="font-mono text-[13px]"
        />
        <Button
          type="submit"
          loading={sending}
          disabled={disabled || !value.trim() || Boolean(error)}
        >
          <SendHorizontal />
          发送
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-[12px] text-danger">
          {error}
        </p>
      )}
    </form>
  )
}

export interface NativeCommandsDialogProps {
  node: AgentNode
  presets: CommandPreset[]
  onClose: () => void
  onOpenSettings: (node: AgentNode) => void
  onOpenTerminal: (node: AgentNode) => void
}

/** Per-node native controls: launch state, known commands and one guarded slash command line. */
export const NativeCommandsDialog = ({
  node,
  presets,
  onClose,
  onOpenSettings,
  onOpenTerminal,
}: NativeCommandsDialogProps) => {
  const native = useNativeCatalog(node.task_id, node.id)
  const sender = useNativeCommandSender(node.task_id, node.id)
  const [line, setLine] = useState('')
  const [pending, setPending] = useState<PendingCommand | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const brand =
    native.catalog?.brand ??
    resolvePresetBrand(presets, node.preset_id, {
      segmentBasePresetId: node.resolved_brand,
      startupCommand: node.startup_command,
    })
  const command = line.trim()
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus())

  const send = async (value: string, allowPersistent: boolean) => {
    const declared = allowPersistent ? null : linePersistence(native.catalog, value)
    if (declared) {
      setPending({ line: value, name: declared.name })
      return
    }
    const result = await sender.send(value, allowPersistent)
    if (result?.status === 'blocked' && result.reason === 'persistence_unacknowledged') {
      setPending({ line: value, name: result.command })
    }
  }

  return (
    <Modal
      open
      focusFormOnOpen
      onOpenChange={(open) => !open && !sender.sending && onClose()}
      title={`原生命令 · ${node.name}`}
      description="命令直接输入该 Agent 的 CLI，不包装成消息，也不会自动确认任何选择。"
      width="max-w-[680px]"
      footer={
        <Button variant="secondary" onClick={onClose} disabled={sender.sending}>
          关闭
        </Button>
      }
    >
      <div className="space-y-4" data-native-panel={brand}>
        {!native.catalog && native.loading === 'initial' && (
          <Loader2 size={18} className="mx-auto animate-spin text-muted" aria-label="正在读取" />
        )}
        <ErrorAlert message={native.error} />
        {native.catalog && <NativeLaunchSummary catalog={native.catalog} />}
        {native.catalog && (
          <NativeCommandList
            catalog={native.catalog}
            brand={brand}
            loading={native.loading}
            busy={sender.sending}
            observed={native.observed}
            onObserve={() => native.load('observe')}
            onRefresh={() => native.load('refresh')}
            onPick={(name) => {
              setLine(name)
              focusInput()
            }}
          />
        )}
        <NativeCommandInput
          inputRef={inputRef}
          value={line}
          error={slashLineError(command)}
          sending={sender.sending}
          disabled={native.loading === 'observe'}
          onChange={setLine}
          onSubmit={() => void send(command, false)}
        />
        <ErrorAlert message={sender.error} />
        {sender.result && (
          <NativeCommandResultCard
            result={sender.result}
            brand={brand}
            onOpenTerminal={() => onOpenTerminal(node)}
          />
        )}
      </div>
      {pending && (
        <PersistenceConfirm
          pending={pending}
          brand={brand}
          catalog={native.catalog}
          onClose={() => {
            setPending(null)
            focusInput()
          }}
          onConfirm={() => send(pending.line, true)}
          onOpenSettings={() => onOpenSettings(node)}
        />
      )}
    </Modal>
  )
}
