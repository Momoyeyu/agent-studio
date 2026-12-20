import type { NodeInteractionKind } from '../shared/types.ts'

export const INTERACTION_LABELS: Record<NodeInteractionKind, string> = {
  trust: '信任目录确认',
  migration: '模型迁移提示',
  login: '登录认证提示',
  permission: '权限确认请求',
  question: '等待回答问题',
  modal: '交互确认弹窗',
}

export interface InteractivePromptMatch {
  kind: NodeInteractionKind
  label: string
  excerpt: string
}
