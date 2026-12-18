import { ChevronDown, ChevronRight, Mail } from 'lucide-react'
import { useMemo } from 'react'
import { cn } from '@/ui'
import { useChatRowDisclosure } from './chat-disclosure-scope.ts'
import { parseSystemDelivery } from './chat-system.ts'

export const ChatSystemRow = ({
  text,
  disclosureKey,
}: {
  text: string
  disclosureKey?: string
}) => {
  const { open, toggle } = useChatRowDisclosure(disclosureKey)
  const delivery = useMemo(() => parseSystemDelivery(text), [text])

  if (!delivery) {
    return (
      <div className="text-center text-[11.5px] whitespace-pre-wrap text-faint select-text cursor-text">
        {text}
      </div>
    )
  }

  const preview = delivery.body.replace(/\s+/g, ' ')
  return (
    <div className="max-w-full text-[12px]">
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="flex w-full min-w-0 items-center gap-1.5 rounded-[var(--as-radius-sm)] px-1 py-0.5 text-left text-faint transition-colors select-none hover:bg-fill-1 hover:text-muted"
      >
        {open ? (
          <ChevronDown size={12} aria-hidden="true" className="shrink-0" />
        ) : (
          <ChevronRight size={12} aria-hidden="true" className="shrink-0" />
        )}
        <Mail size={12} aria-hidden="true" className="shrink-0" />
        <span className="shrink-0 font-medium text-muted">来自 {delivery.sender} 的消息</span>
        {!open && preview && <span className="min-w-0 flex-1 truncate">{preview}</span>}
      </button>
      {open && delivery.body && (
        <div
          className={cn(
            'mt-1 ml-4 rounded-[var(--as-radius-sm)] border border-line/70 bg-fill-1/60 px-3 py-2',
            'whitespace-pre-wrap break-words text-muted select-text cursor-text'
          )}
        >
          {delivery.body}
        </div>
      )}
    </div>
  )
}
