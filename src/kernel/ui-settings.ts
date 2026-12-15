import { DEFAULT_UI_SETTINGS, type UiSettings } from '../shared/ui-settings.ts'
import type { StudioDb } from './db.ts'

const UI_SETTINGS_KEY = 'ui'

export const getUiSettings = (db: StudioDb): UiSettings => {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(UI_SETTINGS_KEY) as
    | { value?: string }
    | undefined
  let parsed: Partial<UiSettings> = {}
  try {
    parsed = row?.value ? (JSON.parse(row.value) as Partial<UiSettings>) : {}
  } catch {
    parsed = {}
  }
  return {
    onboarding_dismissed:
      typeof parsed.onboarding_dismissed === 'boolean'
        ? parsed.onboarding_dismissed
        : DEFAULT_UI_SETTINGS.onboarding_dismissed,
    star_card_state:
      parsed.star_card_state === 'done' ? 'done' : DEFAULT_UI_SETTINGS.star_card_state,
    desktop_notifications:
      typeof parsed.desktop_notifications === 'boolean'
        ? parsed.desktop_notifications
        : DEFAULT_UI_SETTINGS.desktop_notifications,
    dock_badge:
      typeof parsed.dock_badge === 'boolean' ? parsed.dock_badge : DEFAULT_UI_SETTINGS.dock_badge,
    notify_on_user_report:
      typeof parsed.notify_on_user_report === 'boolean'
        ? parsed.notify_on_user_report
        : DEFAULT_UI_SETTINGS.notify_on_user_report,
    default_node_view:
      parsed.default_node_view === 'chat' ? 'chat' : DEFAULT_UI_SETTINGS.default_node_view,
  }
}

export const updateUiSettings = (db: StudioDb, patch: Partial<UiSettings>): UiSettings => {
  const current = getUiSettings(db)
  const next: UiSettings = {
    onboarding_dismissed:
      typeof patch.onboarding_dismissed === 'boolean'
        ? patch.onboarding_dismissed
        : current.onboarding_dismissed,
    star_card_state:
      patch.star_card_state === 'done' || patch.star_card_state === 'pending'
        ? patch.star_card_state
        : current.star_card_state,
    desktop_notifications:
      typeof patch.desktop_notifications === 'boolean'
        ? patch.desktop_notifications
        : current.desktop_notifications,
    dock_badge: typeof patch.dock_badge === 'boolean' ? patch.dock_badge : current.dock_badge,
    notify_on_user_report:
      typeof patch.notify_on_user_report === 'boolean'
        ? patch.notify_on_user_report
        : current.notify_on_user_report,
    default_node_view:
      patch.default_node_view === 'chat' || patch.default_node_view === 'terminal'
        ? patch.default_node_view
        : current.default_node_view,
  }
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(UI_SETTINGS_KEY, JSON.stringify(next), Date.now())
  return next
}
