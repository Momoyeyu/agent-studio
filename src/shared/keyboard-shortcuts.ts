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
        keys: {
          darwin: '⌘ C',
          win32: 'Ctrl + C（有选区）/ Ctrl + Shift + C / Ctrl + Insert',
        },
      },
      {
        id: 'paste',
        description: '粘贴文本或剪贴板截图',
        keys: { darwin: '⌘ V', win32: 'Ctrl + V / Ctrl + Shift + V / Shift + Insert' },
      },
      {
        id: 'select-in-mouse-mode',
        description: '在 TUI 鼠标模式下强制框选文本',
        keys: { darwin: '⌥ + 拖动鼠标', win32: 'Shift + 拖动鼠标' },
      },
      {
        id: 'open-link',
        description: '在默认浏览器中打开终端内的链接',
        keys: { darwin: '点击链接', win32: '点击链接' },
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
        keys: { darwin: '⌥ ← / ⌥ →', win32: 'Alt + B / F（Readline 快捷键）' },
      },
      {
        id: 'kill-line',
        description: '删除到行首 / 按词删除',
        keys: { darwin: '⌘ ⌫ · ⌥ ⌫ · Ctrl + U / W', win32: 'Ctrl + U / W' },
      },
      {
        id: 'undo-edit',
        description: '撤销输入框编辑（Claude Code / Kimi）',
        keys: { darwin: 'Ctrl + -', win32: 'Ctrl + -' },
      },
      {
        id: 'clear-screen',
        description: '清屏（Claude Code 中 Windows 的 Ctrl + L 为清空输入）',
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
        description: '切换权限 / 审批模式（Claude / Codex / Gemini / Qwen / agy）',
        keys: { darwin: 'Shift + Tab', win32: 'Shift + Tab' },
      },
      {
        id: 'send-now',
        description: '立即发送排队消息或草稿（Claude Code）',
        keys: {
          darwin: 'Ctrl + X 然后 Ctrl + S · Ctrl + Enter',
          win32: 'Ctrl + X 然后 Ctrl + S · Ctrl + Enter',
        },
      },
      {
        id: 'stash-draft',
        description: '暂存当前输入草稿（Claude Code）',
        keys: { darwin: 'Ctrl + S', win32: 'Ctrl + S' },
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
      {
        id: 'transcript-todos',
        description: '展开完整对话记录 / 任务清单（Claude / Codex）',
        keys: { darwin: 'Ctrl + O · Ctrl + T', win32: 'Ctrl + O · Ctrl + T' },
      },
      {
        id: 'background-task',
        description: '将当前任务转入后台运行（Claude Code）',
        keys: {
          darwin: 'Ctrl + B · Ctrl + X 然后 Ctrl + B',
          win32: 'Ctrl + B · Ctrl + X 然后 Ctrl + B',
        },
      },
      {
        id: 'claude-toggles',
        description: '模型选择 / 快速模式 / 思考开关（Claude Code）',
        keys: { darwin: '⌘ P · ⌘ O · ⌘ T', win32: 'Alt + P · Alt + O · Alt + T' },
      },
      {
        id: 'cli-image-paste',
        description: 'CLI 原生读取剪贴板图片（也可直接使用工作台粘贴键）',
        keys: {
          darwin: 'Ctrl + V',
          win32: 'Alt + V（Claude / Kimi / Qwen）· Ctrl + V（Codex / Gemini / OpenCode）',
        },
      },
    ],
  },
]
