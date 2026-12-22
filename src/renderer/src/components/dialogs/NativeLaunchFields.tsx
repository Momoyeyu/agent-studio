import { useEffect, useId, useState } from 'react'
import { Combobox, Field, SegmentedControl } from '@/ui'
import type { NativeCatalog } from '../../../../shared/types.ts'
import { api } from '../../api.ts'
import {
  catalogEffortValues,
  NATIVE_SOURCE_LABEL,
  type NativeLaunchDraft,
  nativeLaunchSupport,
  type SwarmChoice,
} from '../../native-controls-view.ts'

const SWARM_OPTIONS: { value: SwarmChoice; label: string }[] = [
  { value: 'default', label: '默认' },
  { value: 'on', label: '开启' },
  { value: 'off', label: '关闭' },
]

/** Cached, read-only catalog of an existing node; used only to offer verified effort values. */
export const useNodeCatalog = (
  node: { task_id: string; id: string } | null | undefined
): NativeCatalog | null => {
  const [catalog, setCatalog] = useState<NativeCatalog | null>(null)
  const taskId = node?.task_id
  const nodeId = node?.id
  useEffect(() => {
    if (!taskId || !nodeId) return
    let active = true
    api.getNativeCommands({ task_id: taskId, target: nodeId }).then(
      (result) => {
        if (active) setCatalog(result)
      },
      () => {
        if (active) setCatalog(null)
      }
    )
    return () => {
      active = false
    }
  }, [taskId, nodeId])
  return catalog
}

/**
 * Effort and swarm for a CLI that declares them. Known effort values come from a catalog of the
 * same CLI with their source; otherwise the value is free text that the kernel validates.
 */
export const NativeLaunchFields = ({
  brand,
  draft,
  onChange,
  disabled = false,
  catalog = null,
}: {
  brand: string
  draft: NativeLaunchDraft
  onChange: (draft: NativeLaunchDraft) => void
  disabled?: boolean
  catalog?: NativeCatalog | null
}) => {
  const effortId = useId()
  const support = nativeLaunchSupport(brand)
  if (!support.effort && !support.swarm) return null
  const known = catalogEffortValues(catalog, brand)
  const sourceTag = known ? NATIVE_SOURCE_LABEL[known.source] : undefined

  return (
    <div className="grid grid-cols-2 gap-3.5" data-native-launch={brand}>
      {support.effort && (
        <Field label="推理强度" htmlFor={effortId}>
          <Combobox
            id={effortId}
            aria-label="推理强度"
            placeholder="默认"
            value={draft.effort}
            onChange={(effort) => onChange({ ...draft, effort })}
            options={(known?.values ?? []).map((value) => ({ value, tag: sourceTag }))}
            disabled={disabled}
            allowCustom
            customTag="custom"
            countLabel="levels"
            emptyMessage="输入推理强度，提交时校验"
          />
        </Field>
      )}
      {support.swarm && (
        <Field label="Swarm">
          <SegmentedControl
            aria-label="Swarm"
            options={SWARM_OPTIONS}
            value={draft.swarm}
            onChange={(swarm) => onChange({ ...draft, swarm: swarm as SwarmChoice })}
            disabled={disabled}
          />
        </Field>
      )}
    </div>
  )
}
