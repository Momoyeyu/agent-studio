import { isClaudeFamilyAliasOf } from '../model-discovery/normalize.ts'
import type { SessionModelCatalog } from '../model-discovery.ts'
import type { TranscriptModelRecord } from './models.ts'
import type { ModelCommandRequest, SessionCaptureInput } from './types.ts'

export const STALE_RECORD_TOLERANCE_MS = 250

interface ModelEvidence {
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
  return explicit && catalog.brand === 'claude' && isClaudeFamilyAliasOf(requested, detected)
}

const confirmsPickerChoice = (
  catalog: SessionModelCatalog,
  lastReported: string | null,
  detected: string,
  explicit: boolean
): boolean => {
  if (lastReported !== null) return !catalog.isEquivalent(lastReported, detected)
  return explicit
}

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
