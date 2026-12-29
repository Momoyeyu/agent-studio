import { useId } from 'react'
import { cn } from './cn.ts'

export interface SwitchProps {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  label?: string
  id?: string
  className?: string
  'data-testid'?: string
}

export const Switch = ({
  checked,
  onCheckedChange,
  disabled = false,
  label,
  id,
  className,
  'data-testid': dataTestId,
}: SwitchProps) => {
  const autoId = useId()
  const switchId = id ?? autoId

  const control = (
    <button
      id={switchId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label || id ? undefined : '开关'}
      disabled={disabled}
      data-testid={dataTestId}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        'relative inline-flex h-[22px] w-10 shrink-0 cursor-default items-center rounded-full border border-transparent p-[2px] transition-colors',
        'outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-panel',
        'disabled:pointer-events-none disabled:opacity-45',
        checked ? 'bg-accent' : 'bg-fill-3',
        !label && className
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'block h-[18px] w-[18px] rounded-full bg-switch-thumb shadow-xs transition-transform duration-150 motion-reduce:transition-none',
          checked ? 'translate-x-[18px] bg-accent-ink' : 'translate-x-0'
        )}
      />
    </button>
  )

  if (!label) return control

  return (
    <div className={cn('flex items-center justify-between gap-3', className)}>
      <label htmlFor={switchId} className="cursor-default text-[14px] text-ink select-none">
        {label}
      </label>
      {control}
    </div>
  )
}
