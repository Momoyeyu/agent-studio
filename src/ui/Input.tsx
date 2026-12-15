import { ChevronDown } from 'lucide-react'
import type * as React from 'react'
import { useId } from 'react'
import { cn } from './cn.ts'

const controlBase =
  'w-full rounded-as-sm border border-line bg-app text-[14px] text-ink transition-colors outline-none ' +
  'placeholder:text-faint hover:border-line-strong focus:border-accent focus:ring-2 focus:ring-accent/25 ' +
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
      'h-10 px-3.5 select-text',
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
      'min-h-[88px] resize-none px-3.5 py-2.5 leading-relaxed select-text',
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
        'h-10 cursor-pointer appearance-none truncate pr-9 pl-3.5',
        invalid && 'border-danger focus:border-danger focus:ring-danger/20',
        className
      )}
    >
      {children}
    </select>
    <ChevronDown
      size={16}
      strokeWidth={1.75}
      aria-hidden="true"
      className="pointer-events-none absolute right-3 text-muted"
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
    <div className={cn('flex flex-col gap-1.5', className)}>
      {label && (
        <label
          htmlFor={htmlFor}
          className="flex items-center gap-1.5 text-[13px] leading-snug font-medium text-ink/85 select-none"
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
          className={cn(
            'text-[12.5px] leading-snug select-text',
            hasError ? 'text-danger' : 'text-faint'
          )}
        >
          {hasError ? error : hint}
        </p>
      )}
    </div>
  )
}
