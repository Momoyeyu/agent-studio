import {
  fileBaseName,
  imageRefLabel,
  nodeReferenceLabel,
  type ReferenceTarget,
  resolveImageIndex,
} from './reference-tokens.ts'
import type { NodeDirectoryEntry, NodeDirectorySnapshot } from './store-node-directory.ts'

/** Shared verbatim with the composer's imperative chips so both surfaces stay pixel-identical. */
export const REFERENCE_CHIP_CLASS =
  'rounded-[3px] bg-accent/10 px-[3px] text-accent [box-decoration-break:clone]'

export const REFERENCE_CHIP_INVALID_CLASS =
  'rounded-[3px] bg-fill-2 px-[3px] text-muted line-through decoration-danger/60 [box-decoration-break:clone]'

export interface ReferenceDisplay {
  label: string
  missing: boolean
}

export const resolveReferenceDisplay = (
  target: ReferenceTarget,
  entry: NodeDirectoryEntry | undefined,
  hydrated: boolean,
  imageCount?: number
): ReferenceDisplay => {
  if (target.kind === 'node') {
    const resolved = nodeReferenceLabel(target, entry?.name)
    return { label: resolved.label, missing: resolved.missing && hydrated }
  }
  if (target.kind === 'file' || target.kind === 'folder') {
    return { label: fileBaseName(target.path), missing: false }
  }
  const index = target.index
  const missing = imageCount !== undefined && (index < 1 || index > imageCount)
  return { label: imageRefLabel(index), missing }
}

/**
 * Resolves a composer chip's live label and validity: node names come from the live directory
 * (so renames update in place), image numbers from the chip's stable attachment id (so removing
 * an image marks only its own chips invalid instead of silently rebinding the rest).
 */
export const resolveComposerChipDisplay = (
  target: ReferenceTarget,
  directory: NodeDirectorySnapshot,
  attachmentIds: readonly string[]
): ReferenceDisplay => {
  if (target.kind === 'node') {
    return resolveReferenceDisplay(target, directory.byId.get(target.nodeId), directory.hydrated)
  }
  if (target.kind === 'file' || target.kind === 'folder') {
    return { label: fileBaseName(target.path), missing: false }
  }
  // Legacy `[图片 N]` chips (pasted from a sent bubble) carry no attachment id, so they stay valid.
  if (!target.attachmentId) return { label: imageRefLabel(target.index), missing: false }
  const index = resolveImageIndex(target, attachmentIds)
  return { label: imageRefLabel(index ?? target.index), missing: index === null }
}
