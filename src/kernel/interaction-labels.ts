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

export const stableInteractionKey = (match: InteractivePromptMatch): string => {
  const normalized = match.excerpt
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[│┃]\s*/, '')
        .replace(/\s*[│┃]\s*$/, '')
        .replace(/^\s*[❯›➤●○◉▸▶>]\s+/, '')
        .replace(/\s+/g, ' ')
        .trim()
    )
    .filter((line) => line.length > 0 && !/^[╭╮╰╯┌┐└┘─━\s]+$/.test(line))
    .join('\n')
  return `${match.kind}\n${match.label}\n${normalized}`
}
