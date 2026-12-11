export interface ShortcutReferenceItem {
  id: string
  description: string
  keys: {
    darwin: string
    win32: string
  }
}

export interface ShortcutReferenceGroup {
  id: string
  title: string
  items: ShortcutReferenceItem[]
}

export const SHORTCUT_REFERENCE_GROUPS: ShortcutReferenceGroup[] = [
  {
    id: 'studio',
    title: '工作台',
    items: [
      {
        id: 'open-settings',
        description: '打开 / 返回设置页',
        keys: { darwin: '⌘ ,', win32: 'Ctrl + ,' },
      },
      {
        id: 'close-settings',
        description: '返回工作区终端',
        keys: { darwin: 'Esc', win32: 'Esc' },
      },
      {
        id: 'copy',
        description: '复制选中内容',
        keys: { darwin: '⌘ C', win32: 'Ctrl + C（有选区）/ Ctrl + Shift + C' },
      },
      {
        id: 'paste',
        description: '粘贴文本或截图',
        keys: { darwin: '⌘ V', win32: 'Ctrl + V / Ctrl + Shift + V' },
      },
    ],
  },
  {
    id: 'editing',
    title: '终端行编辑',
    items: [
      {
        id: 'newline',
        description: '在输入框中换行（不提交）',
        keys: { darwin: 'Shift + Enter / Ctrl + J', win32: 'Shift + Enter / Ctrl + J' },
      },
      {
        id: 'line-start-end',
        description: '移动到行首 / 行尾',
        keys: { darwin: '⌘ ← / ⌘ → · Ctrl + A / E', win32: 'Ctrl + A / E' },
      },
      {
        id: 'word-move',
        description: '按词向前 / 向后移动',
        keys: { darwin: '⌥ ← / ⌥ →', win32: 'Alt + B / F（支持时）' },
      },
      {
        id: 'kill-line',
        description: '删除到行首 / 按词删除',
        keys: { darwin: '⌘ ⌫ · ⌥ ⌫ · Ctrl + U / W', win32: 'Ctrl + U / W' },
      },
      {
        id: 'clear-screen',
        description: '清屏（支持扩展键的 CLI）',
        keys: { darwin: '⌘ K', win32: 'Ctrl + L' },
      },
    ],
  },
  {
    id: 'agent-tui',
    title: 'Agent CLI 常用快捷键',
    items: [
      {
        id: 'cycle-mode',
        description: '切换权限 / 审批模式',
        keys: { darwin: 'Shift + Tab', win32: 'Shift + Tab' },
      },
      {
        id: 'send-now',
        description: '立即发送排队消息 / 草稿（Claude Code）',
        keys: {
          darwin: 'Ctrl + X 然后 Ctrl + S · Ctrl + Enter',
          win32: 'Ctrl + X 然后 Ctrl + S · Ctrl + Enter',
        },
      },
      {
        id: 'interrupt',
        description: '中断当前生成 / 回退上一条',
        keys: { darwin: 'Esc · Esc Esc', win32: 'Esc · Esc Esc' },
      },
      {
        id: 'history-search',
        description: '搜索历史输入',
        keys: { darwin: 'Ctrl + R', win32: 'Ctrl + R' },
      },
    ],
  },
]
