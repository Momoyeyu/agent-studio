import { Image as ImageIcon } from 'lucide-react'
import { cn } from '@/ui'
import type { ImageRefTarget } from './chat-image-refs.ts'

export const ChatImageMentionPopup = ({
  items,
  activeIndex,
  onActiveChange,
  onSelect,
}: {
  items: ImageRefTarget[]
  activeIndex: number
  onActiveChange: (index: number) => void
  onSelect: (index: number) => void
}) => {
  if (items.length === 0) return null
  return (
    <div
      role="listbox"
      aria-label="引用图片"
      className="absolute bottom-full left-3 z-30 mb-1.5 w-52 rounded-[var(--as-radius-md)] border border-line bg-elevated p-1 shadow-popover"
    >
      {items.map((item, i) => (
        <button
          key={item.index}
          type="button"
          role="option"
          aria-selected={i === activeIndex}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => onActiveChange(i)}
          onClick={() => onSelect(item.index)}
          className={cn(
            'flex w-full cursor-default items-center gap-2 rounded-[var(--as-radius-xs)] px-2.5 py-1.5 text-left text-[12.5px]',
            i === activeIndex ? 'bg-selected text-ink' : 'text-muted hover:text-ink'
          )}
        >
          <ImageIcon size={14} strokeWidth={1.75} aria-hidden="true" className="text-accent" />
          <span>{item.label}</span>
        </button>
      ))}
    </div>
  )
}
