import { ChevronDown, X } from 'lucide-react'
import type * as React from 'react'
import { ComboboxListbox, type ComboboxOption } from './ComboboxListbox.tsx'
import { cn } from './cn.ts'
import { useComboboxController } from './useComboboxController.ts'

export type { ComboboxOption }

export interface ComboboxProps {
  id?: string
  value: string
  onChange: (value: string) => void
  options: ComboboxOption[]
  placeholder?: string
  disabled?: boolean
  allowCustom?: boolean
  customTag?: string
  emptyMessage?: string
  countLabel?: string
  'aria-label'?: string
  className?: string
  ref?: React.Ref<HTMLInputElement>
}

export const Combobox = ({
  id,
  value,
  onChange,
  options,
  placeholder,
  disabled = false,
  allowCustom = true,
  customTag = '自定义',
  emptyMessage = '没有匹配项',
  countLabel = '项',
  'aria-label': ariaLabel,
  className,
  ref,
}: ComboboxProps) => {
  const ctrl = useComboboxController({
    value,
    onChange,
    options,
    disabled,
    allowCustom,
    customTag,
  })
  const showClear = Boolean(value) && !disabled

  const setRefs = (node: HTMLInputElement | null) => {
    ctrl.inputRef.current = node
    if (typeof ref === 'function') ref(node)
    else if (ref) ref.current = node
  }

  return (
    <div ref={ctrl.rootRef} className={cn('relative', className)}>
      <input
        id={id}
        ref={setRefs}
        role="combobox"
        aria-label={ariaLabel}
        aria-expanded={ctrl.open}
        aria-controls={ctrl.listId}
        aria-autocomplete="list"
        aria-activedescendant={
          ctrl.open && ctrl.activeIndex >= 0 ? `${ctrl.listId}-${ctrl.activeIndex}` : undefined
        }
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        value={value}
        onChange={ctrl.handleInputChange}
        onFocus={ctrl.handleTrigger}
        onClick={ctrl.handleTrigger}
        onKeyDown={ctrl.handleKeyDown}
        onCompositionStart={ctrl.handleCompositionStart}
        onCompositionEnd={ctrl.handleCompositionEnd}
        className={cn(
          'h-10 w-full rounded-[var(--as-radius-sm)] border border-line bg-app pl-3.5 text-[14px] text-ink transition-colors outline-none',
          showClear ? 'pr-15' : 'pr-9',
          'placeholder:text-faint hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/25',
          'disabled:cursor-not-allowed disabled:opacity-50'
        )}
      />
      {showClear && (
        <button
          type="button"
          tabIndex={-1}
          aria-label={ariaLabel ? `清除${ariaLabel}` : '清除选择'}
          onMouseDown={(e) => e.preventDefault()}
          onClick={ctrl.clearValue}
          className="absolute top-1/2 right-8 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[var(--as-radius-xs)] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          <X size={14} strokeWidth={1.75} />
        </button>
      )}
      <button
        type="button"
        tabIndex={-1}
        aria-label={ariaLabel ? `展开或收起${ariaLabel}选项` : '展开或收起选项'}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={ctrl.handleToggleClick}
        className="absolute top-1/2 right-2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-[var(--as-radius-xs)] text-muted transition-colors outline-none hover:bg-fill-2 hover:text-ink"
      >
        <ChevronDown
          size={16}
          strokeWidth={1.75}
          className={cn('transition-transform duration-150', ctrl.open && 'rotate-180')}
        />
      </button>

      {ctrl.open && (
        <ComboboxListbox
          listId={ctrl.listId}
          ariaLabel={ariaLabel}
          dropUp={ctrl.dropUp}
          items={ctrl.items}
          value={value}
          activeIndex={ctrl.activeIndex}
          optionsCount={options.length}
          isFiltering={ctrl.isFiltering}
          allowCustom={allowCustom}
          emptyMessage={emptyMessage}
          countLabel={countLabel}
          onHover={ctrl.setActiveIndex}
          onPick={ctrl.pick}
        />
      )}
    </div>
  )
}
