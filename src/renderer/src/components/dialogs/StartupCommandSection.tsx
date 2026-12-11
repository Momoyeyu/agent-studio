import { ChevronDown } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button, cn, Field, Input } from '@/ui'
import { PUBLIC_CLI_CAPABILITIES } from '../../../../shared/presets.ts'
import type { CommandPreset } from '../../../../shared/types.ts'

const buildResumeExample = (preset: CommandPreset | undefined): string => {
  if (!preset) return 'claude --resume <session-id>'
  const rootId = preset.base_preset_id ?? preset.id
  const capabilities = PUBLIC_CLI_CAPABILITIES[rootId]
  const launchBase = [preset.command, ...preset.args].join(' ').trim() || preset.command
  const resumeTokens = capabilities?.resume_args?.('<session-id>') ?? ['--resume', '<session-id>']
  return `${launchBase} ${resumeTokens.join(' ')}`
}

export const StartupCommandSection = ({
  id,
  preset,
  value,
  onChange,
}: {
  id: string
  preset: CommandPreset | undefined
  value: string
  onChange: (value: string) => void
}) => {
  const [expanded, setExpanded] = useState(Boolean(value.trim()))
  const clean = value.trim()
  const example = useMemo(() => buildResumeExample(preset), [preset])

  useEffect(() => {
    if (clean) setExpanded(true)
  }, [clean])

  return (
    <div className="rounded-[var(--as-radius-md)] border border-line bg-fill-1/60">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2 rounded-[var(--as-radius-md)] px-3.5 py-2.5 text-left transition-colors outline-none hover:bg-fill-1 focus-visible:ring-2 focus-visible:ring-focus-ring"
      >
        <ChevronDown
          size={15}
          strokeWidth={1.9}
          aria-hidden="true"
          className={cn(
            'shrink-0 text-muted transition-transform duration-150',
            !expanded && '-rotate-90'
          )}
        />
        <span className="text-[13px] font-medium text-ink">高级</span>
      </button>

      {expanded && (
        <div className="border-t border-line px-3.5 py-3">
          <Field label="自定义启动指令" htmlFor={id}>
            <div className="flex items-center gap-2">
              <Input
                id={id}
                aria-label="自定义启动指令"
                placeholder={example}
                value={value}
                onChange={(e) => onChange(e.target.value)}
                spellCheck={false}
                className="flex-1 font-mono text-[13px]"
              />
              {clean && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onChange('')}
                  className="shrink-0 text-muted"
                >
                  清除
                </Button>
              )}
            </div>
          </Field>
        </div>
      )}
    </div>
  )
}
