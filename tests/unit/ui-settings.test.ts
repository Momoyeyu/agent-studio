import { describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { getUiSettings, updateUiSettings } from '../../src/kernel/ui-settings.ts'
import { DEFAULT_UI_SETTINGS } from '../../src/shared/types.ts'

describe('ui-settings', () => {
  it('returns defaults when unset or corrupted, and persists partial updates', () => {
    const db = new StudioDb(':memory:')
    try {
      expect(getUiSettings(db)).toEqual(DEFAULT_UI_SETTINGS)
      expect(DEFAULT_UI_SETTINGS.notify_on_user_report).toBe(true)

      db.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('ui', '{bad', 0)").run()
      expect(getUiSettings(db)).toEqual(DEFAULT_UI_SETTINGS)

      const updated = updateUiSettings(db, {
        onboarding_dismissed: true,
        notify_on_user_report: false,
        default_node_view: 'chat',
      })
      expect(updated).toEqual({
        ...DEFAULT_UI_SETTINGS,
        onboarding_dismissed: true,
        notify_on_user_report: false,
        default_node_view: 'chat',
      })
      expect(getUiSettings(db)).toEqual(updated)

      const starred = updateUiSettings(db, { star_card_state: 'done' })
      expect(starred.onboarding_dismissed).toBe(true)
      expect(starred.star_card_state).toBe('done')
    } finally {
      db.close()
    }
  })
})
