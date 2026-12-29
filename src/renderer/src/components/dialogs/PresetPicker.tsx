import { Check, Download } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Button, Combobox, type ComboboxOption, cn, Field } from '@/ui'
import type { CommandPreset, DiscoveredModel } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { resolveModelMismatchWarning } from '../../model-warning.ts'
import { nextVisiblePresetId, visiblePickerPresets } from '../../preset-availability.ts'
import { refreshPresets } from '../../store-presets.ts'
import { CliIcon } from '../icons.tsx'
import { ModelMismatchWarning } from '../ModelMismatchWarning.tsx'
import { PresetRefreshButton, useForceRefreshPresets } from '../PresetInstallHint.tsx'

const EmptyInstalledPresets = ({
  onOpenPresetSettings,
  settingsButtonRef,
}: {
  onOpenPresetSettings?: () => void
  settingsButtonRef?: React.Ref<HTMLButtonElement>
}) => (
  <div
    data-testid="preset-picker-empty"
    className="flex flex-col items-center gap-2.5 rounded-[var(--as-radius-sm)] border border-dashed border-line bg-fill-1/40 px-4 py-5 text-center"
  >
    <p className="text-[13px] text-muted select-none">未检测到已安装的 CLI</p>
    {onOpenPresetSettings && (
      <Button ref={settingsButtonRef} variant="secondary" size="sm" onClick={onOpenPresetSettings}>
        <Download />
        前往设置安装
      </Button>
    )}
  </div>
)

// When a refresh hides the focused radio, its DOM node unmounts and focus drops to `body` inside
// the modal; return focus to the current tab stop (or the empty-state action) if focus was here.
const usePickerFocusGuard = (
  visibleKey: string,
  getFallback: () => HTMLButtonElement | null | undefined
) => {
  const prevKeyRef = useRef(visibleKey)
  const insideRef = useRef(false)
  useLayoutEffect(() => {
    const changed = prevKeyRef.current !== visibleKey
    prevKeyRef.current = visibleKey
    if (!changed || !insideRef.current || document.activeElement !== document.body) return
    getFallback()?.focus()
  }, [visibleKey, getFallback])
  return {
    onRadioFocus: () => {
      insideRef.current = true
    },
    // `relatedTarget === null` when the focused node is removed; keep the flag so we can restore.
    onRadioBlur: (relatedTarget: EventTarget | null) => {
      if (relatedTarget) insideRef.current = false
    },
  }
}

export const PresetPicker = ({
  id,
  label,
  presets,
  value,
  onChange,
  onOpenPresetSettings,
}: {
  id: string
  label: string
  presets: CommandPreset[]
  value: string
  onChange: (id: string) => void
  onOpenPresetSettings?: () => void
}) => {
  const itemRefs = useRef(new Map<string, HTMLButtonElement>())
  const settingsButtonRef = useRef<HTMLButtonElement>(null)
  const { refreshing, forceRefresh } = useForceRefreshPresets()
  const ordered = visiblePickerPresets(presets)
  const builtins = ordered.filter((p) => p.is_builtin)
  const aliases = ordered.filter((p) => !p.is_builtin)
  // A hidden (uninstalled) current value leaves no radio checked; the first visible item stays the tab stop.
  const hasVisibleValue = ordered.some((p) => p.id === value)
  const selectedValue = hasVisibleValue ? value : ''
  const tabStopId = hasVisibleValue ? value : (ordered[0]?.id ?? '')
  const visibleKey = ordered.map((p) => p.id).join('|')
  const focusGuard = usePickerFocusGuard(
    visibleKey,
    () => itemRefs.current.get(tabStopId) ?? settingsButtonRef.current
  )

  useEffect(() => {
    void refreshPresets()
  }, [])

  const move = (currentId: string, delta: number) => {
    const nextId = nextVisiblePresetId(ordered, currentId, delta)
    if (!nextId) return
    onChange(nextId)
    itemRefs.current.get(nextId)?.focus()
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
        data-preset-id={preset.id}
        tabIndex={preset.id === tabStopId ? 0 : -1}
        title={preset.is_builtin ? preset.display_name : `${preset.display_name} · ${commandLine}`}
        onClick={() => onChange(preset.id)}
        onFocus={focusGuard.onRadioFocus}
        onBlur={(e) => focusGuard.onRadioBlur(e.relatedTarget)}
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
    <div className="space-y-1.5">
      <div className="flex min-h-6 items-center gap-1.5">
        <span id={id} className="mr-auto text-[13px] font-medium text-ink">
          {label}
        </span>
        {refreshing && <span className="text-[11.5px] text-faint select-none">检测中…</span>}
        <PresetRefreshButton refreshing={refreshing} onRefresh={() => void forceRefresh()} />
      </div>
      {ordered.length === 0 ? (
        <div>
          <EmptyInstalledPresets
            onOpenPresetSettings={onOpenPresetSettings}
            settingsButtonRef={settingsButtonRef}
          />
        </div>
      ) : (
        <div role="radiogroup" aria-labelledby={id} className="space-y-2">
          {builtins.length > 0 && (
            <div className="grid grid-cols-3 gap-2">{builtins.map(renderButton)}</div>
          )}
          {aliases.length > 0 && (
            <>
              {builtins.length > 0 && (
                <p className="pt-1 text-[12px] font-medium text-faint select-none">自定义 Alias</p>
              )}
              <div className="as-scroll grid max-h-[144px] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
                {aliases.map(renderButton)}
              </div>
            </>
          )}
        </div>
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
