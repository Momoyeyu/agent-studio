import { cn } from './cn.ts'

export interface ErrorAlertProps {
  message?: string | null
  className?: string
}

export const ErrorAlert = ({ message, className }: ErrorAlertProps) => {
  if (!message) return null
  return (
    <p
      role="alert"
      className={cn(
        'rounded-as-sm bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger select-text',
        className
      )}
    >
      {message}
    </p>
  )
}
