import { Check } from 'lucide-react'
import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Combobox, type ComboboxOption, cn, Field, Tooltip } from '@/ui'
import type { CommandPreset, DiscoveredModel } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import { resolveModelMismatchWarning } from '../../model-warning.ts'
import {
  findNextSelectablePresetId,
  getInstallHint,
  getPresetAvailability,
  isPresetInstalled,
  orderPresetsForPicker,
  resolveRovingTabPresetId,
  resolveSelectedPresetId,
} from '../../preset-availability.ts'
import { refreshPresets } from '../../store-presets.ts'
import { CliIcon } from '../icons.tsx'
import { ModelMismatchWarning } from '../ModelMismatchWarning.tsx'
import {
  InstallHintCopyRow,
  PresetRefreshButton,
  UninstalledBadge,
  useForceRefreshPresets,
} from '../PresetInstallHint.tsx'

// Flipping `installed` toggles the `Tooltip` wrapper and remounts the radio `<button>` (and may
// unmount the detail bar). If focus was dropped to `body` by that remount, return it to the picker.
const usePickerFocusRestore = (
  itemRefs: RefObject<Map<string, HTMLButtonElement>>,
  installSignature: string,
  fallbackId: string
) => {
  const prevSignatureRef = useRef(installSignature)
  const focusedRadioRef = useRef<string | null>(null)
  const copyFocusedRef = useRef(false)
  useLayoutEffect(() => {
    const changed = prevSignatureRef.current !== installSignature
    prevSignatureRef.current = installSignature
    if (!changed || document.activeElement !== document.body) return
    const targetId = focusedRadioRef.current ?? (copyFocusedRef.current ? fallbackId : null)
    if (targetId) itemRefs.current?.get(targetId)?.focus()
  }, [installSignature, fallbackId, itemRefs])
  return {
    onRadioFocus: (presetId: string) => {
      focusedRadioRef.current = presetId
    },
    // `relatedTarget === null` means the node was removed (or pointer left to non-focusable space).
    onRadioBlur: (presetId: string, relatedTarget: EventTarget | null) => {
      if (relatedTarget && focusedRadioRef.current === presetId) focusedRadioRef.current = null
    },
    onCopyFocus: () => {
      copyFocusedRef.current = true
    },
    onCopyBlur: (relatedTarget: EventTarget | null) => {
      if (relatedTarget) copyFocusedRef.current = false
    },
  }
}

const PresetInstallDetail = ({
  preset,
  onCopyFocus,
  onCopyBlur,
}: {
  preset: CommandPreset
  onCopyFocus: () => void
  onCopyBlur: (relatedTarget: EventTarget | null) => void
}) => {
  const hint = getInstallHint(getPresetAvailability(preset))
  return (
    <div
      role="status"
      data-testid="preset-install-detail"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-[var(--as-radius-sm)] border border-line bg-fill-1/70 px-2.5 py-1.5 text-[12px] text-muted"
    >
      <UninstalledBadge />
      <span className="font-medium text-ink/80">{preset.display_name}</span>
      {hint ? (
        <InstallHintCopyRow
          hint={hint}
          className="ml-auto"
          onCopyFocus={onCopyFocus}
          onCopyBlur={onCopyBlur}
        />
      ) : (
        <span className="ml-auto text-faint">未在本机 PATH 中检测到，安装后请点击刷新</span>
      )}
    </div>
  )
}

const UninstalledTooltipContent = ({ name, hint }: { name: string; hint: string }) => (
  <span className="block max-w-[260px]">
    <span className="font-medium text-ink">{name}</span>
    {hint ? (
      <span className="mt-0.5 block break-all font-mono text-[11.5px] text-muted">{hint}</span>
    ) : (
      <span className="mt-0.5 block text-muted">未在本机 PATH 中检测到该命令</span>
    )}
  </span>
)

const presetButtonClassName = (selected: boolean, installed: boolean): string => {
  if (!installed) {
    return selected
      ? 'cursor-not-allowed border-solid border-line-strong bg-fill-1 py-1 text-muted'
      : 'cursor-not-allowed border-dashed border-line bg-app py-1 text-faint'
  }
  return selected
    ? 'border-accent bg-accent-soft text-ink shadow-xs'
    : 'border-line bg-app text-muted hover:border-line-strong hover:bg-fill-1 hover:text-ink'
}

const presetButtonTitle = (preset: CommandPreset, installed: boolean): string | undefined => {
  if (!installed || preset.is_builtin) return preset.display_name
  return `${preset.display_name} · ${[preset.command, ...preset.args].join(' ')}`
}

interface PresetRadioButtonProps {
  preset: CommandPreset
  presets: CommandPreset[]
  selected: boolean
  tabbable: boolean
  buttonRef: (el: HTMLButtonElement | null) => void
  onSelect: (id: string) => void
  onInspect: (id: string) => void
  onMove: (id: string, delta: number) => void
  onRadioFocus: (id: string) => void
  onRadioBlur: (id: string, relatedTarget: EventTarget | null) => void
}

const PresetRadioButton = (props: PresetRadioButtonProps) => {
  const { preset, presets, selected, tabbable } = props
  const availability = getPresetAvailability(preset)
  const installed = isPresetInstalled(availability)
  const button = (
    // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA radiogroup picker uses roving radio buttons
    <button
      ref={props.buttonRef}
      type="button"
      role="radio"
      aria-checked={selected}
      aria-disabled={!installed || undefined}
      data-preset-id={preset.id}
      data-installed={installed ? undefined : 'false'}
      tabIndex={tabbable ? 0 : -1}
      title={presetButtonTitle(preset, installed)}
      onClick={() => {
        if (installed) props.onSelect(preset.id)
        else props.onInspect(preset.id)
      }}
      onFocus={() => {
        props.onRadioFocus(preset.id)
        if (!installed) props.onInspect(preset.id)
      }}
      onBlur={(e) => props.onRadioBlur(preset.id, e.relatedTarget)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          e.preventDefault()
          props.onMove(preset.id, 1)
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          e.preventDefault()
          props.onMove(preset.id, -1)
        }
      }}
      className={cn(
        'relative flex min-h-[42px] cursor-default items-center gap-2 rounded-[var(--as-radius-sm)] border px-3 text-left text-[13.5px] font-medium transition-colors outline-none select-none',
        'focus-visible:ring-2 focus-visible:ring-focus-ring',
        presetButtonClassName(selected, installed)
      )}
    >
      <CliIcon
        presetId={preset.id}
        presets={presets}
        size={20}
        className={cn(!installed && 'opacity-45 grayscale')}
      />
      {installed ? (
        <span className="min-w-0 flex-1 truncate">{preset.display_name}</span>
      ) : (
        <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
          <span className="max-w-full truncate">{preset.display_name}</span>
          <UninstalledBadge />
        </span>
      )}
      {selected && installed && (
        <Check
          size={11}
          strokeWidth={2.5}
          aria-hidden="true"
          className="absolute top-1 right-1 text-accent"
        />
      )}
    </button>
  )
  if (installed) return button
  return (
    <Tooltip
      side="top"
      content={
        <UninstalledTooltipContent name={preset.display_name} hint={getInstallHint(availability)} />
      }
    >
      {button}
    </Tooltip>
  )
}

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
  const [inspectId, setInspectId] = useState<string | null>(null)
  const { refreshing, forceRefresh } = useForceRefreshPresets()
  const builtins = presets.filter((p) => p.is_builtin)
  const aliases = presets.filter((p) => !p.is_builtin)
  const ordered = orderPresetsForPicker(presets)
  const orderedAvailability = ordered.map((p) => ({ id: p.id, ...getPresetAvailability(p) }))
  const selectedValue = resolveSelectedPresetId(ordered, value)
  const rovingId = resolveRovingTabPresetId(orderedAvailability, selectedValue)
  const installSignature = orderedAvailability.map((p) => `${p.id}:${p.installed ?? ''}`).join('|')
  const focus = usePickerFocusRestore(itemRefs, installSignature, rovingId)

  useEffect(() => {
    void refreshPresets()
  }, [])

  const select = (presetId: string) => {
    setInspectId(null)
    onChange(presetId)
  }

  const move = (currentId: string, delta: number) => {
    const nextId = findNextSelectablePresetId(orderedAvailability, currentId, delta)
    if (!nextId || nextId === currentId) return
    select(nextId)
    itemRefs.current.get(nextId)?.focus()
  }

  const isUninstalled = (preset: CommandPreset) => !isPresetInstalled(getPresetAvailability(preset))
  const detailPreset =
    ordered.find((p) => p.id === inspectId && isUninstalled(p)) ??
    ordered.find((p) => p.id === selectedValue && isUninstalled(p)) ??
    null

  const renderPreset = (preset: CommandPreset) => (
    <PresetRadioButton
      key={preset.id}
      preset={preset}
      presets={presets}
      selected={preset.id === selectedValue}
      tabbable={preset.id === rovingId}
      buttonRef={(el) => {
        if (el) itemRefs.current.set(preset.id, el)
        else itemRefs.current.delete(preset.id)
      }}
      onSelect={select}
      onInspect={setInspectId}
      onMove={move}
      onRadioFocus={focus.onRadioFocus}
      onRadioBlur={focus.onRadioBlur}
    />
  )

  return (
    <div className="space-y-1.5">
      <div className="flex h-6 items-center justify-end gap-1.5">
        {refreshing && <span className="text-[11.5px] text-faint select-none">检测中…</span>}
        <PresetRefreshButton refreshing={refreshing} onRefresh={() => void forceRefresh()} />
      </div>
      <div id={id} role="radiogroup" aria-label="CLI" className="space-y-2">
        <div className="grid grid-cols-3 gap-2">{builtins.map(renderPreset)}</div>
        {aliases.length > 0 && (
          <>
            <p className="pt-1 text-[12px] font-medium text-faint select-none">自定义 Alias</p>
            <div className="as-scroll grid max-h-[144px] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
              {aliases.map(renderPreset)}
            </div>
          </>
        )}
      </div>
      {detailPreset && (
        <PresetInstallDetail
          key={detailPreset.id}
          preset={detailPreset}
          onCopyFocus={focus.onCopyFocus}
          onCopyBlur={focus.onCopyBlur}
        />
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
