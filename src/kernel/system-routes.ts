import { resolveCliEntry } from './paths.ts'
import { master, optionalBoolean, type RpcHandler } from './rpc-helpers.ts'
import { getAgentStudioSkillStatus, syncAgentStudioRuntime } from './skill.ts'
import { getUiSettings, updateUiSettings } from './ui-settings.ts'

export const systemRoutes: Record<string, RpcHandler> = {
  snapshot: master((_body, { service }) => service.snapshot()),
  'settings.get': master((_body, { service }) => service.getSettings()),
  'settings.update': master((body, { service }) =>
    service.updateSettings({
      auto_restore_on_startup: optionalBoolean(body.auto_restore_on_startup),
      auto_continue_interrupted: optionalBoolean(body.auto_continue_interrupted),
      auto_sleep_idle_minutes:
        typeof body.auto_sleep_idle_minutes === 'number' &&
        Number.isFinite(body.auto_sleep_idle_minutes) &&
        body.auto_sleep_idle_minutes >= 0
          ? body.auto_sleep_idle_minutes
          : undefined,
    })
  ),
  'uiSettings.get': master((_body, { service }) => getUiSettings(service.db)),
  'uiSettings.update': master((body, { service }) =>
    updateUiSettings(service.db, {
      onboarding_dismissed: optionalBoolean(body.onboarding_dismissed),
      star_card_state:
        body.star_card_state === 'done' || body.star_card_state === 'pending'
          ? body.star_card_state
          : undefined,
      desktop_notifications: optionalBoolean(body.desktop_notifications),
      dock_badge: optionalBoolean(body.dock_badge),
      notify_on_user_report: optionalBoolean(body.notify_on_user_report),
      default_node_view:
        body.default_node_view === 'chat' || body.default_node_view === 'terminal'
          ? body.default_node_view
          : undefined,
    })
  ),
  'recovery.status': master((_body, { service }) => service.getRecoveryStatus()),
  'recovery.cancel': master((_body, { service }) => service.cancelRecovery()),
  'recovery.retryFailed': master((_body, { service }) => service.retryFailedRecovery()),
  'recovery.dismiss': master((_body, { service }) => service.dismissRecovery()),
  shutdown: master((_body, { onShutdown }) => {
    setImmediate(() => onShutdown?.())
    return { ok: true }
  }),
  'skill.status': master((_body, { service }) =>
    getAgentStudioSkillStatus(undefined, service.db.listPresets(), resolveCliEntry())
  ),
  'skill.install': master((_body, { service }) =>
    syncAgentStudioRuntime({
      presets: service.db.listPresets(),
      cliEntryPath: resolveCliEntry(),
      force: true,
    })
  ),
}
