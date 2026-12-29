import { SquareTerminal, X } from 'lucide-react'
import { Button, IconButton } from '@/ui'
import { PTY_DRAFT_BLOCKED_MESSAGE } from '../../message-delivery.ts'
import { showTerminalView } from '../../node-view-store.ts'

export const ComposerPtyDraftNotice = ({ onDismiss }: { onDismiss: () => void }) => (
  <div
    role="status"
    data-testid="composer-pty-draft-notice"
    className="mb-2 grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2 rounded-as-md border border-warning/30 bg-warning/5 p-2.5 text-[12px] @max-[410px]/chat:grid-cols-[auto_minmax(0,1fr)_auto]"
  >
    <SquareTerminal
      size={14}
      strokeWidth={1.75}
      aria-hidden="true"
      className="shrink-0 text-warning"
    />
    <span className="min-w-0 leading-relaxed text-warning select-text">
      {PTY_DRAFT_BLOCKED_MESSAGE}
    </span>
    <Button
      size="sm"
      className="@max-[410px]/chat:col-span-2 @max-[410px]/chat:col-start-1 @max-[410px]/chat:row-start-2 @max-[410px]/chat:justify-self-start"
      variant="secondary"
      onClick={() => showTerminalView()}
    >
      切换到终端
    </Button>
    <IconButton size="xs" tooltip="关闭提示" aria-label="关闭提示" onClick={onDismiss}>
      <X />
    </IconButton>
  </div>
)
