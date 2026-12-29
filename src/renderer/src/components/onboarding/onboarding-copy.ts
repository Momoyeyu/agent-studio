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
    body: '新建任务，告诉第一个 Agent 要完成什么。它可以招募成员，分配开发、测试和审阅工作。首次使用会自动安装协作 Skill。',
  },
  {
    id: 'cli',
    title: '你顺手的 CLI，原样跑进来。',
    subtitle: 'Your CLIs, running as themselves.',
    body: 'Claude Code、Codex 等 CLI 在独立终端里运行，保留原有快捷键。用「接力」切换 CLI，新会话可以接着做。',
  },
  {
    id: 'decide',
    title: '你只管提需求、拍板。',
    subtitle: 'Set the goal. Make the calls.',
    body: '在「关键汇报」里看结果、做决定。按 / 搜索成员，进入终端处理需要你确认的操作。也可以为成员分配独立的 Git Worktree。',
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
