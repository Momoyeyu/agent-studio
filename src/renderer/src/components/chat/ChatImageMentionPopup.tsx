import { Image as ImageIcon } from 'lucide-react'
import { useLayoutEffect, useRef } from 'react'
import { cn } from '@/ui'
import { scrollRowIntoView } from '../../scroll-row-into-view.ts'
import type { ImageRefTarget } from './chat-image-refs.ts'

export const getImageMentionOptionId = (popupId: string, index: number): string =>
  `${popupId}-option-${index}`

export const ChatImageMentionPopup = ({
  id,
  items,
  activeIndex,
  onActiveChange,
  onSelect,
}: {
  id: string
  items: ImageRefTarget[]
  activeIndex: number
  onActiveChange: (index: number) => void
  onSelect: (index: number) => void
}) => {
  const listRef = useRef<HTMLDivElement>(null)
  const activeOptionRef = useRef<HTMLButtonElement>(null)
  const activeOptionId = items[activeIndex]?.index
  useLayoutEffect(() => {
    if (activeOptionId === undefined) return
    const list = listRef.current
    const option = activeOptionRef.current
    if (list && option) scrollRowIntoView(list, option)
  }, [activeOptionId])
  if (items.length === 0) return null
  return (
    <div
      id={id}
      ref={listRef}
      role="listbox"
      aria-label="引用图片"
      className="as-scroll absolute bottom-full left-3 z-30 mb-1.5 max-h-52 w-52 overflow-y-auto rounded-as-md border border-line bg-elevated p-1 shadow-popover"
    >
      {items.map((item, i) => (
        <button
          key={item.index}
          id={getImageMentionOptionId(id, item.index)}
          ref={i === activeIndex ? activeOptionRef : undefined}
          type="button"
          tabIndex={-1}
          role="option"
          aria-selected={i === activeIndex}
          onMouseDown={(event) => event.preventDefault()}
          onMouseMove={() => onActiveChange(i)}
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
