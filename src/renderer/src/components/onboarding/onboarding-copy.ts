export const AGENT_STUDIO_REPO_URL = 'https://github.com/Momoyeyu/agent-studio'

export interface OnboardingCardCopy {
  id: 'team' | 'cli' | 'decide'
  title: string
  subtitle: string
  body: string
}

export const ONBOARDING_CARDS: readonly OnboardingCardCopy[] = [
  {
    id: 'team',
    title: '不是多开几个终端，是带一支团队。',
    subtitle: 'Not more tabs. A team that reports to you.',
    body: '新建 Task，给第一个 Agent 一句话目标（首次使用自动安装 /agent-studio Skill）。需要人手时它会自己招 Lead 和 Worker 拆活、写码、互相审阅；日志和试错留在团队里，只有结论和待拍板的事来找你。',
  },
  {
    id: 'cli',
    title: '你顺手的 CLI，原样跑进来。',
    subtitle: 'Your CLIs, running as themselves.',
    body: 'Claude Code、Codex、Gemini 或自定义命令，都在独立终端原生运行，快捷键照旧，零启动 Prompt 注入。上下文快满时，用「接力（Handoff）」在同座位换家 CLI 接着干，组织关系不断流。',
  },
  {
    id: 'decide',
    title: '你只管提需求、拍板。',
    subtitle: 'Set the goal. Make the calls.',
    body: '节点旁 + 随时扩招工友（可选独立 Git Worktree）；终端里直接粘贴截图，按 / 搜节点。Agent 自己盯终端、处理常规确认，遇到登录或高风险操作才来问你。',
  },
]

export const ONBOARDING_ACTIONS = {
  primary: '新建第一个任务',
  primaryEn: 'Create your first task',
  secondary: '先随便看看',
  secondaryEn: 'Look around first',
  dismiss: '关闭引导',
}

export const STAR_CARD_COPY = {
  title: '顺手的话，去 GitHub 点个 Star？',
  subtitle: 'Finding this useful? A star helps.',
  body: 'Agent Studio 是跑在本地的开源项目，没有账号和云端依赖。如果这支小团队帮上了忙，一个 Star 能帮到更多同类找到它。',
  primary: '去 GitHub 点个 Star',
  secondary: '知道了，不再提示',
  thanks: '感谢支持！',
}
