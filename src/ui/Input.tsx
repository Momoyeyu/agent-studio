import { ChevronDown } from 'lucide-react'
import type * as React from 'react'
import { useId } from 'react'
import { cn } from './cn.ts'

const controlBase =
  'w-full rounded-as-sm border border-line bg-app text-[13px] text-ink transition-colors outline-none ' +
  'placeholder:text-faint hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/20 ' +
  'disabled:cursor-not-allowed disabled:opacity-50'

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {
  invalid?: boolean
  ref?: React.Ref<HTMLInputElement>
}

export const Input = ({ className, invalid, ref, ...props }: InputProps) => (
  <input
    {...props}
    ref={ref}
    aria-invalid={invalid || undefined}
    className={cn(
      controlBase,
      'h-8 px-3',
      invalid && 'border-danger focus:border-danger focus:ring-danger/20',
      className
    )}
  />
)

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean
  ref?: React.Ref<HTMLTextAreaElement>
}

export const Textarea = ({ className, invalid, ref, ...props }: TextareaProps) => (
  <textarea
    {...props}
    ref={ref}
    aria-invalid={invalid || undefined}
    className={cn(
      controlBase,
      'min-h-[80px] resize-none px-3 py-2 leading-relaxed',
      invalid && 'border-danger focus:border-danger focus:ring-danger/20',
      className
    )}
  />
)

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  invalid?: boolean
  containerClassName?: string
  ref?: React.Ref<HTMLSelectElement>
}

export const Select = ({
  className,
  containerClassName,
  invalid,
  children,
  ref,
  ...props
}: SelectProps) => (
  <div className={cn('relative flex w-full min-w-0 items-center', containerClassName)}>
    <select
      {...props}
      ref={ref}
      aria-invalid={invalid || undefined}
      className={cn(
        controlBase,
        'h-8 cursor-pointer appearance-none truncate pr-8 pl-3',
        invalid && 'border-danger focus:border-danger focus:ring-danger/20',
        className
      )}
    >
      {children}
    </select>
    <ChevronDown
      size={14}
      strokeWidth={1.75}
      aria-hidden="true"
      className="pointer-events-none absolute right-2.5 text-muted"
    />
  </div>
)

export interface FieldProps {
  label?: React.ReactNode
  hint?: React.ReactNode
  error?: React.ReactNode
  htmlFor?: string
  required?: boolean
  className?: string
  children: React.ReactNode
}

export const Field = ({
  label,
  hint,
  error,
  htmlFor,
  required,
  className,
  children,
}: FieldProps) => {
  const autoId = useId()
  const messageId = `${autoId}-msg`
  const hasError = Boolean(error)

  return (
    <div className={cn('space-y-1.5', className)}>
      {label && (
        <label
          htmlFor={htmlFor}
          className="flex items-center gap-1 text-[12px] font-medium text-muted select-none"
        >
          {label}
          {required && <span className="text-danger">*</span>}
        </label>
      )}
      {children}
      {(hasError || hint) && (
        <p
          id={messageId}
          role={hasError ? 'alert' : undefined}
          className={cn('text-[12px] leading-snug', hasError ? 'text-danger' : 'text-faint')}
        >
          {hasError ? error : hint}
        </p>
      )}
    </div>
  )
}
