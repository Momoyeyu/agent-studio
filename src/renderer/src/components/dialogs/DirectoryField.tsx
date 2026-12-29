import { FolderOpen } from 'lucide-react'
import { useId } from 'react'
import { Button, Field, formatErrorMessage, Input, Select, useToast } from '@/ui'
import { api } from '../../api.ts'

export const DirectoryField = ({
  label = '工作目录',
  directories,
  defaultDir,
  override,
  onChange,
  disabled,
}: {
  label?: string
  directories: readonly string[]
  defaultDir: string | null
  override: string | null
  onChange: (dir: string | null) => void
  disabled?: boolean
}) => {
  const inputId = useId()
  const toast = useToast()
  const choices = [...new Set(directories)]
  const cwd = override ?? defaultDir ?? ''
  const pick = async () => {
    try {
      const result = await api.pickDirectory({ title: `选择${label}` })
      if (!result.canceled && result.path) onChange(result.path)
    } catch (err) {
      toast.error(formatErrorMessage(err))
    }
  }
  return (
    <Field label={label} htmlFor={inputId}>
      <div className="space-y-2">
        {(choices.length > 1 || (choices.length === 1 && choices[0] !== defaultDir)) && (
          <Select
            aria-label={`${label}快捷选择`}
            value={choices.includes(cwd) ? cwd : ''}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value || null)}
          >
            <option value="">默认或自定义目录</option>
            {choices.map((dir) => (
              <option key={dir} value={dir}>
                {dir}
              </option>
            ))}
          </Select>
        )}
        <div className="flex gap-2.5">
          <Input
            id={inputId}
            value={cwd}
            disabled={disabled}
            placeholder={defaultDir ?? '默认独立工作区（任务存储目录下的 workspace）'}
            onChange={(event) => onChange(event.target.value)}
          />
          <Button variant="secondary" disabled={disabled} onClick={() => void pick()}>
            <FolderOpen />
            浏览
          </Button>
        </div>
        {override !== null && (
          <Button variant="ghost" size="sm" disabled={disabled} onClick={() => onChange(null)}>
            使用默认目录
          </Button>
        )}
      </div>
    </Field>
  )
}
