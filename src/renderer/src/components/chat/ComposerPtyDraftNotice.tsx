import { SquareTerminal, X } from 'lucide-react'
import { Button, IconButton } from '@/ui'
import { PTY_DRAFT_BLOCKED_MESSAGE } from '../../message-delivery.ts'
import { showTerminalView } from '../../node-view-store.ts'

export const ComposerPtyDraftNotice = ({ onDismiss }: { onDismiss: () => void }) => (
  <div
    role="status"
    data-testid="composer-pty-draft-notice"
    className="mb-2 flex items-center gap-2 rounded-as-sm border border-line bg-fill-1 p-2 text-[12px]"
  >
    <SquareTerminal
      size={14}
      strokeWidth={1.75}
      aria-hidden="true"
      className="shrink-0 text-warning"
    />
    <span className="min-w-0 flex-1 select-text text-warning">{PTY_DRAFT_BLOCKED_MESSAGE}</span>
    <Button size="sm" variant="secondary" onClick={() => showTerminalView()}>
      切换到终端
    </Button>
    <IconButton size="xs" tooltip="关闭提示" aria-label="关闭提示" onClick={onDismiss}>
      <X />
    </IconButton>
  </div>
)
