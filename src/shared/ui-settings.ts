export interface UiSettings {
  onboarding_dismissed: boolean
  star_card_state: 'pending' | 'done'
  desktop_notifications: boolean
  dock_badge: boolean
  notify_on_user_report: boolean
  default_node_view: 'terminal' | 'chat'
}

export const DEFAULT_UI_SETTINGS: UiSettings = {
  onboarding_dismissed: false,
  star_card_state: 'pending',
  desktop_notifications: true,
  dock_badge: true,
  notify_on_user_report: false,
  default_node_view: 'terminal',
}

export interface NotificationNavigatePayload {
  project_id: string | null
  task_id: string
  node_id: string
}
