import type { DiscoveredModel } from '../shared/types.ts'

const EXPLICIT_404_MODEL_NOT_FOUND_RE =
  /\b404\b[\s\S]*\bmodel_not_found\b|\bmodel_not_found\b[\s\S]*\b404\b/i
const MODEL_NOT_FOUND_CODE_RE = /\bmodel_not_found\b/i
const HTTP_404_RE = /\b404\b/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const readHttpStatus = (value: Record<string, unknown>): number | undefined => {
  if (typeof value.status === 'number') return value.status
  if (typeof value.statusCode === 'number') return value.statusCode
  return undefined
}

const hasModelNotFoundCode = (value: Record<string, unknown>): boolean => {
  if (value.code === 'model_not_found' || value.type === 'model_not_found') return true
  if (isRecord(value.error) && hasModelNotFoundCode(value.error)) return true
  return typeof value.message === 'string' && MODEL_NOT_FOUND_CODE_RE.test(value.message)
}

// Custom gateways often return 404 for an unimplemented /v1/models route; only an explicit
// backend 404 model_not_found for the selected model is a hard rejection.
export const isExplicitModelNotFoundError = (err: unknown): boolean => {
  let current: unknown = err
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    if (typeof current === 'string') return EXPLICIT_404_MODEL_NOT_FOUND_RE.test(current)
    if (!isRecord(current)) return false
    const message = typeof current.message === 'string' ? current.message : ''
    if (EXPLICIT_404_MODEL_NOT_FOUND_RE.test(message)) return true
    if (
      (readHttpStatus(current) === 404 || HTTP_404_RE.test(message)) &&
      hasModelNotFoundCode(current)
    ) {
      return true
    }
    current = current.cause
  }
  return false
}

export const assertModelSaveAllowed = (
  model: string | null | undefined,
  backendError?: unknown
): void => {
  const trimmed = model?.trim()
  if (!trimmed || backendError === undefined || backendError === null) return
  if (!isExplicitModelNotFoundError(backendError)) return
  throw new Error(`Model "${trimmed}" was rejected by the backend (404 model_not_found)`)
}

export const unlistedModelWarning = (
  model: string | null | undefined,
  models: readonly Pick<DiscoveredModel, 'id'>[]
): string | null => {
  const trimmed = model?.trim()
  if (!trimmed || models.length === 0) return null
  if (models.some((item) => item.id === trimmed)) return null
  return `Model "${trimmed}" is not in the discovered model list; saving is allowed, verify that your gateway or alias supports it.`
}
