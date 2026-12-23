import { isClaudeFamilyAliasOf } from '../model-discovery/normalize.ts'
import type { SessionModelCatalog } from '../model-discovery.ts'
import type { TranscriptModelRecord } from './models.ts'
import type { ModelCommandRequest, SessionCaptureInput } from './types.ts'

export const STALE_RECORD_TOLERANCE_MS = 250

interface ModelEvidence {
  /** True for the CLI's own switch confirmation (notice line or command record), not status/turns. */
  explicit: boolean
  record?: { value: TranscriptModelRecord; fileMtimeMs: number }
}

const matchesRequestedModel = (
  catalog: SessionModelCatalog,
  requested: string,
  detected: string,
  explicit: boolean
): boolean => {
  if (catalog.isEquivalent(requested, detected)) return true
  // `/model opus` confirmed by the CLI as a concrete version ("Set model to Opus 4.6") is exact
  // even when the catalog lists several versions of that family.
  return explicit && catalog.brand === 'claude' && isClaudeFamilyAliasOf(requested, detected)
}

const confirmsPickerChoice = (
  catalog: SessionModelCatalog,
  lastReported: string | null,
  detected: string,
  explicit: boolean
): boolean => {
  if (lastReported !== null) return !catalog.isEquivalent(lastReported, detected)
  // With no prior model known, a passive assistant/turn record may just be the turn already
  // running when `/model` was queued; only the CLI's own switch confirmation proves a pick.
  return explicit
}

// Evidence confirms a `/model` only when Studio observed the command in this run: a targeted
// command must match the requested model (so rejections and stale repaints never confirm), and a
// bare picker must land on a model other than the one already reported (so cancelling never does).
export const createRequestConfirmer = (
  input: SessionCaptureInput,
  catalog: SessionModelCatalog,
  getLastReported: () => string | null
) => {
  return (detected: string, evidence: ModelEvidence) => {
    const request: ModelCommandRequest | null = input.getModelCommandRequest?.() ?? null
    if (!request) return false
    if (evidence.record) {
      const at = evidence.record.value.timestampMs ?? evidence.record.fileMtimeMs
      if (at < request.at - STALE_RECORD_TOLERANCE_MS) return false
    }
    const confirmed = request.model
      ? matchesRequestedModel(catalog, request.model, detected, evidence.explicit)
      : request.picker &&
        confirmsPickerChoice(catalog, getLastReported(), detected, evidence.explicit)
    if (confirmed) input.clearModelCommandRequest?.()
    return confirmed
  }
}
