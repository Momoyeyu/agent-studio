import { Check } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Combobox, type ComboboxOption, cn, Field } from '@/ui'
import type { CommandPreset, DiscoveredModel } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { resolveModelMismatchWarning } from '../../model-warning.ts'
import { CliIcon } from '../icons.tsx'
import { ModelMismatchWarning } from '../ModelMismatchWarning.tsx'

export const PresetPicker = ({
  id,
  presets,
  value,
  onChange,
}: {
  id?: string
  presets: CommandPreset[]
  value: string
  onChange: (id: string) => void
}) => {
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  const builtins = presets.filter((p) => p.is_builtin)
  const aliases = presets.filter((p) => !p.is_builtin)
  const ordered = [...builtins, ...aliases]
  const selectedValue = ordered.some((p) => p.id === value) ? value : (ordered[0]?.id ?? '')

  const move = (currentId: string, delta: number) => {
    if (ordered.length === 0) return
    const idx = Math.max(
      0,
      ordered.findIndex((p) => p.id === currentId)
    )
    const next = ordered[(idx + delta + ordered.length) % ordered.length]
    if (!next) return
    onChange(next.id)
    itemRefs.current.get(next.id)?.focus()
  }

  const renderButton = (preset: CommandPreset) => {
    const selected = preset.id === selectedValue
    const commandLine = [preset.command, ...preset.args].join(' ')
    return (
      // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup picker uses roving radio buttons
      <button
        key={preset.id}
        ref={(el) => {
          if (el) itemRefs.current.set(preset.id, el)
          else itemRefs.current.delete(preset.id)
        }}
        type="button"
        role="radio"
        aria-checked={selected}
        tabIndex={selected ? 0 : -1}
        title={preset.is_builtin ? preset.display_name : `${preset.display_name} · ${commandLine}`}
        onClick={() => onChange(preset.id)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            e.preventDefault()
            move(preset.id, 1)
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            e.preventDefault()
            move(preset.id, -1)
          }
        }}
        className={cn(
          'relative flex min-h-[42px] cursor-default items-center gap-2 rounded-[var(--as-radius-sm)] border px-3 text-left text-[13.5px] font-medium transition-colors outline-none select-none',
          'focus-visible:ring-2 focus-visible:ring-focus-ring',
          selected
            ? 'border-accent bg-accent-soft text-ink shadow-xs'
            : 'border-line bg-app text-muted hover:border-line-strong hover:bg-fill-1 hover:text-ink'
        )}
      >
        <CliIcon presetId={preset.id} presets={presets} size={20} />
        <span className="min-w-0 flex-1 truncate">{preset.display_name}</span>
        {selected && (
          <Check
            size={11}
            strokeWidth={2.5}
            aria-hidden="true"
            className="absolute top-1 right-1 text-accent"
          />
        )}
      </button>
    )
  }

  return (
    <div id={id} role="radiogroup" aria-label="CLI" className="space-y-2">
      <div className="grid grid-cols-3 gap-2">{builtins.map(renderButton)}</div>
      {aliases.length > 0 && (
        <>
          <p className="pt-1 text-[12px] font-medium text-faint select-none">自定义 Alias</p>
          <div className="as-scroll grid max-h-[144px] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
            {aliases.map(renderButton)}
          </div>
        </>
      )}
    </div>
  )
}

interface DiscoveredModelMetadata {
  label?: string
  description?: string
}

const toModelOption = (model: DiscoveredModel): ComboboxOption => {
  const meta = model as DiscoveredModel & DiscoveredModelMetadata
  const label = typeof meta.label === 'string' && meta.label.trim() ? meta.label.trim() : undefined
  const description =
    typeof meta.description === 'string' && meta.description.trim()
      ? meta.description.trim()
      : undefined
  const source = String(model.source)
  const tag =
    source === 'config' || source === 'recent' || source === 'builtin' ? source : 'builtin'
  return { value: model.id, label, description, tag }
}

export const ModelCombobox = ({
  id,
  presetId,
  value,
  onChange,
  disabled = false,
}: {
  id?: string
  presetId: string
  value: string
  onChange: (model: string) => void
  disabled?: boolean
}) => {
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [defaultModel, setDefaultModel] = useState<string | null>(null)
  const [loadedPresetId, setLoadedPresetId] = useState('')

  useEffect(() => {
    let cancelled = false
    if (!presetId) {
      setModels([])
      setDefaultModel(null)
      setLoadedPresetId('')
      return
    }
    api
      .listModels(presetId)
      .then((res) => {
        if (cancelled) return
        setModels(res.models)
        setDefaultModel(res.default_model)
        setLoadedPresetId(presetId)
      })
      .catch(() => {
        if (cancelled) return
        setModels([])
        setDefaultModel(null)
        setLoadedPresetId(presetId)
      })
    return () => {
      cancelled = true
    }
  }, [presetId])

  const options = useMemo(() => models.map(toModelOption), [models])
  const mismatchWarning =
    disabled || loadedPresetId !== presetId ? null : resolveModelMismatchWarning(value, models)

  return (
    <Field label="模型" htmlFor={id}>
      <Combobox
        id={id}
        aria-label="模型"
        placeholder={defaultModel || '默认模型'}
        value={value}
        onChange={onChange}
        options={options}
        disabled={disabled}
        allowCustom
        customTag="custom"
        countLabel="models"
        emptyMessage="输入自定义模型 ID"
      />
      <ModelMismatchWarning message={mismatchWarning} className="mt-1.5" />
    </Field>
  )
}
