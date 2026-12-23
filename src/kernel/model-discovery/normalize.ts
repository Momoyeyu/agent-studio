import type { DiscoveredModel } from '../../shared/types.ts'

export const cleanModelDisplayText = (value: string): string => value.trim().replace(/\s+/g, ' ')

const alphaNumKey = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]/g, '')

const brandKey = (value: string, brand?: string): string => {
  const key = alphaNumKey(value)
  if (brand === 'claude' && key.startsWith('claude') && key.length > 'claude'.length) {
    return key.slice('claude'.length)
  }
  return key
}

const uniqueIds = (ids: Iterable<string>): string[] => [...new Set(ids)]

const CLAUDE_FAMILIES = ['opus', 'sonnet', 'haiku'] as const

const claudeFamilyAliasMatch = (
  a: string,
  b: string,
  models: readonly DiscoveredModel[]
): boolean => {
  const ka = brandKey(a, 'claude')
  const kb = brandKey(b, 'claude')
  for (const family of CLAUDE_FAMILIES) {
    let alias: string | null = null
    if (ka === family) alias = kb
    if (kb === family) alias = ka
    if (!alias || alias === family || !alias.startsWith(family)) continue
    const versioned = uniqueIds(
      models
        .filter((m) => {
          const key = brandKey(m.id, 'claude')
          return key !== family && key.startsWith(family)
        })
        .map((m) => m.id.toLowerCase())
    )
    if (versioned.length === 1 && versioned[0] && brandKey(versioned[0], 'claude') === alias) {
      return true
    }
  }
  return false
}

/**
 * True when `alias` is a bare Claude family name (`opus`, `sonnet`, `haiku`) and `resolvedId` is a
 * concrete model in that family. Used only after the CLI itself confirms which version it chose,
 * where the catalog's multi-version ambiguity guard no longer applies.
 */
export const isClaudeFamilyAliasOf = (alias: string, resolvedId: string): boolean => {
  const key = brandKey(alias, 'claude')
  if (!(CLAUDE_FAMILIES as readonly string[]).includes(key)) return false
  return brandKey(resolvedId, 'claude').startsWith(key)
}

/**
 * Map a CLI-printed model display name (e.g. "Opus 4.6") to a discovered model ID
 * (e.g. "claude-opus-4-6"). Exact id/label matches win first, then separator-insensitive
 * alphanumeric matches (with the brand prefix stripped). Ambiguous or unknown names keep
 * their cleaned original text rather than guessing.
 */
export const resolveDiscoveredModelId = (
  raw: string,
  models: readonly DiscoveredModel[],
  brand?: string
): string => {
  const cleaned = cleanModelDisplayText(raw)
  if (!cleaned) return cleaned
  const lower = cleaned.toLowerCase()

  const exactId = models.find((m) => m.id.toLowerCase() === lower)
  if (exactId) return exactId.id

  const labelIds = uniqueIds(
    models.filter((m) => m.label?.trim().toLowerCase() === lower).map((m) => m.id)
  )
  if (labelIds.length === 1 && labelIds[0]) return labelIds[0]

  const rawAlpha = alphaNumKey(cleaned)
  if (!rawAlpha) return cleaned
  const rawBrand = brandKey(cleaned, brand)
  const fuzzyIds = uniqueIds(
    models
      .filter((m) => {
        const idAlpha = alphaNumKey(m.id)
        if (idAlpha === rawAlpha || brandKey(m.id, brand) === rawBrand) return true
        if (!m.label) return false
        return alphaNumKey(m.label) === rawAlpha || brandKey(m.label, brand) === rawBrand
      })
      .map((m) => m.id)
  )
  if (fuzzyIds.length === 1 && fuzzyIds[0]) return fuzzyIds[0]
  return cleaned
}

export const areDiscoveredModelsEquivalent = (
  a: string | null | undefined,
  b: string | null | undefined,
  models: readonly DiscoveredModel[],
  brand?: string
): boolean => {
  const left = a?.trim()
  const right = b?.trim()
  if (!left || !right) return false
  if (left === right) return true
  const resolvedLeft = resolveDiscoveredModelId(left, models, brand)
  const resolvedRight = resolveDiscoveredModelId(right, models, brand)
  if (resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()) return true
  return brand === 'claude' && claudeFamilyAliasMatch(resolvedLeft, resolvedRight, models)
}
