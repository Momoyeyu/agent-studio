export interface VoicePolishRevert {
  raw: string
  polished: string
}

const retained = new Map<string, VoicePolishRevert>()
const listeners = new Set<() => void>()

const notify = () => {
  for (const listener of listeners) listener()
}

/**
 * Holds the last dictation's raw/polished pair in renderer memory only, keyed per node so a revert
 * never crosses composers and never survives a reload. Nothing is stored when polish was skipped,
 * fell back, or returned the raw transcript unchanged.
 */
export const retainVoicePolishRevert = (nodeId: string, raw: string, polished: string): void => {
  if (!raw || !polished || raw === polished) return
  retained.set(nodeId, { raw, polished })
  notify()
}

export const getVoicePolishRevert = (nodeId: string): VoicePolishRevert | null =>
  retained.get(nodeId) ?? null

export const clearVoicePolishRevert = (nodeId: string): void => {
  if (!retained.delete(nodeId)) return
  notify()
}

export const subscribeVoicePolishRevert = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
