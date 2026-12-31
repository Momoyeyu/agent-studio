import type { SettingsSectionId } from './components/settings/settings-sections.ts'

export interface SettingsSectionRequestDeps {
  isDirty: () => boolean
  openSection: (section: SettingsSectionId) => void
  requestClose: (afterClose: () => void) => void
}

// Renderer-local Settings navigation channel (zero RPC/bridge/IPC surface). Requests are consumed
// once by the workspace Settings controller; unsaved Settings edits stay protected by the existing
// dirty-form close prompt (canceling keeps the form open and drops the consumed request).
let pending: SettingsSectionId | null = null
const listeners = new Set<() => void>()

export const requestSettingsSection = (section: SettingsSectionId): void => {
  pending = section
  for (const listener of [...listeners]) listener()
}

export const takePendingSettingsSection = (): SettingsSectionId | null => {
  const next = pending
  pending = null
  return next
}

export const consumePendingSettingsSection = (deps: SettingsSectionRequestDeps): boolean => {
  const section = takePendingSettingsSection()
  if (!section) return false
  if (deps.isDirty()) deps.requestClose(() => deps.openSection(section))
  else deps.openSection(section)
  return true
}

export const subscribeSettingsSectionRequests = (listener: () => void): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export const resetSettingsSectionRequestsForTest = (): void => {
  pending = null
}
