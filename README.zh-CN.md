<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>把你电脑上的各种 Harness 编成一支 Agent 团队——不用自己当全职传话筒。</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="最新版本" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="MIT 协议" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%2011-64748b?style=flat-square" alt="macOS 与 Windows 11" />
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>下载 macOS &amp; Windows 11 安装包</strong></a> &nbsp;·&nbsp;
  <a href="./README.md"><strong>English</strong></a> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>产品主页</strong></a> &nbsp;·&nbsp;
  <a href="#快速上手"><strong>快速上手</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio 工作台：左侧 Agent 组织树，中间 Boss 终端，右侧关键汇报面板" width="960" />
  </picture>
</p>

Agent Studio 是一个跑在本地的桌面工作台，把 CLI 编码 Agent 组织成 `boss / leader / worker` 团队。你只负责提需求、拍板；拆活、写码、互相 review、盯终端，交给它们。

如果你喜欢用 orca、t3code 或者其他同类工具，相信它会给你一些不错的体验。

<table align="center">
  <tr>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/claude.png" alt="Claude Code" width="34" /><br/><strong>Claude Code</strong><br/><code>claude</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/codex.png" alt="Codex" width="34" /><br/><strong>Codex</strong><br/><code>codex</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/gemini.png" alt="Gemini CLI" width="34" /><br/><strong>Gemini CLI</strong><br/><code>gemini</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/kimi.png" alt="Kimi Code" width="34" /><br/><strong>Kimi Code</strong><br/><code>kimi</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/agy.png" alt="Antigravity CLI" width="34" /><br/><strong>Antigravity</strong><br/><code>agy</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/opencode.svg" alt="OpenCode" width="34" /><br/><strong>OpenCode</strong><br/><code>opencode</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/qwen.png" alt="Qwen Code" width="34" /><br/><strong>Qwen Code</strong><br/><code>qwen</code></td>
  </tr>
</table>

<p align="center"><sub>内置 7 个 CLI 预设，也支持自定义包装命令 Alias 或任意 Shell 指令。</sub></p>

---

## Why not terminal？

行，但最后累的是你。

单个 Agent 跑半小时构建、读十几屏报错栈，最初的需求早被挤出上下文，开始越改越偏。

多开几个窗口并行，你就成了全职传话筒：这个卡在权限弹窗，那个改了你刚动过的文件，真正要你拍板的结论反而被刷屏淹了。

Agent Studio 就干一件事：让带队的 Leader 保持清醒，把日志和试错留给 Worker。

## How it works

- **一句话拉起队伍**：跟 `boss` 说要什么人，它自己 `studio recruit` 招 leader 和 worker；每个节点可指定独立 `--cwd`，配合 `git worktree` 互不踩文件。Agent 以原生 PTY 启动，按需加载 `/agent-studio` Skill，零隐藏提示词注入。
- **Leader 不吞日志**：Leader 用 `studio peek` 瞄一眼屏幕，`studio interrupt` 纠偏，`studio respond` 点掉常规确认框。只有登录或高风险操作才上报给你。
- **更安静的协作**：`/agent-studio` Skill 按专长分工、同级直接沟通，不用层层找上级传话。只有里程碑结论和待拍板事项才用 `studio report --user` 推到右侧「关键汇报」栏。
- **上下文快满就接力**：`studio handoff` 带着当前上下文开新会话接着干；`studio switch @worker --preset codex` 能把卡住的 Worker 接力给另一家 CLI。
- **原生快捷键，各家 CLI 都跟手**：前台或刚招进来的后台节点，都能直接用 CLI 原生快捷键——你打字或用中文输入法组词时消息自动排队，Claude Code 按 `Ctrl+X Ctrl+S`（或 `Ctrl+Enter`）立即发出。按 `Cmd+V` / `Ctrl+V` 直贴截图，Agent 也能用 `studio keys @worker "ctrl+x ctrl+s"` 发组合键。
- **谁家顺手用谁家**：各预设均支持原生权限模式与本地 BYOK 模型发现，自定义封装命令用 `studio alias add` 接入。按 `Cmd/Ctrl+,` 打开可搜索的六分栏设置页，直接编辑别名、查快捷键，后台 Agent 照常干活。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/handoff.png" alt="接力弹窗：继承当前节点上下文，开启新会话或换用其他 CLI" /><br/>
      <sub><strong>接力</strong> — 带着当前上下文开启新会话，或把任务交给另一家 CLI。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/new-task-modal.png" alt="新建任务弹窗：7 大 CLI 预设、原生权限模式与可选 Session ID 输入框" /><br/>
      <sub><strong>新建任务</strong> — 7 大 CLI 预设、原生权限模式，填一个 Session ID 即可导入已有会话。</sub>
    </td>
  </tr>
</table>

## RSI？

现在负责开发 Agent Studio 的 Agent 团队，就跑在 Agent Studio 里。

重启应用发新版不会再把团队的上下文弄丢。每次升级还会自动把 `/agent-studio` Skill 和 `studio` CLI 同步到最新版（默认静默安装，只有全局目录无写权限时才会弹横幅提示重试或复制命令手动装）。谁的上下文快满了，也能接力到新会话、甚至换家 CLI 接着干。

```text
Agent Studio
└─ ◆ boss                  # 对齐目标、审查代码，不读原始日志
   ├─ ◆ dev-leader         # 拆活派单，Worker 分独立 worktree 开发
   │  ├─ ○ kernel-dev      # PTY 内核与 studio CLI
   │  └─ ○ desktop-ui-dev  # 组织树、终端与汇报面板
   └─ ○ qa-reviewer        # 独立代码审查与真机测试
```

---

## 快速上手

### 1. 下载安装（或源码运行）

从 [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest) 下载最新安装包：

- **macOS（Apple Silicon）**：打开 `Agent-Studio-*-arm64.dmg`，把 **Agent Studio** 拖入「应用程序」。预览版暂未公证，如首次打开被 Gatekeeper 拦截，可在终端执行：
  ```bash
  xattr -cr "/Applications/Agent Studio.app"
  ```
- **Windows 11（x64）**：运行 `Agent-Studio-Setup-*-x64.exe`。如遇 SmartScreen 未签名提示，选择 **更多信息 → 仍要运行**。

**源码运行**（需要 **Node.js 24+** 与 **pnpm 10+**）：

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. 确认 `/agent-studio` Skill 已就绪（自动安装）

Agent Studio 不向 Agent 注入隐藏启动提示词——首次启动和每次升级时，都会默认静默全局安装 `/agent-studio` Skill 与 `studio` CLI，通常不需要你手动点装。

如果自动安装失败（例如目录无写权限），顶部会弹横幅，左下角设置图标也会亮起提示点。需要手动安装或重试时：

- **应用内**：点击左下角设置图标或按 `Cmd+,` / `Ctrl+,` → **通用** → **`/agent-studio` Skill** → **立即安装**（失败时为 **重试自动安装**）。
- **命令行**：在任意 Agent Studio 终端执行 `studio skill install`。

会自动写入 `~/.agents/skills/agent-studio/`（`SKILL.md` 与按需加载的 `references/`），并同步至各 CLI 目录（`~/.claude/`、`~/.codex/`、`~/.gemini/`）。

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="全页分栏设置：左侧六个分栏与搜索，右侧管理 CLI 预设与别名" width="880" /><br/>
  <sub><strong>全页分栏设置</strong>（<code>Cmd/Ctrl+,</code>）— 六个分栏、支持搜索，可直接编辑 CLI 别名，后台 Agent 照常运行。</sub>
</p>

### 3. 给 `boss` 发第一句话

新建一个任务，在 `boss` 终端直接发：

```text
/agent-studio 招一个 dev-leader（codex，full-access），下面配 frontend 和 backend 两个 worker，各自在独立 git worktree 开发；再配一个独立的 reviewer（claude）。boss 只管对齐目标和最终验收，有里程碑结论或要我拍板的事用 studio report --user 发我。
```

想接入已有会话？新建任务或招募成员时，直接把 ID 填进 **Session ID（可选）**；或展开 **高级 → 自定义启动指令**（如 `claude --resume <id>`、`codex resume <id>`、`kimi --session <id>`、`agy --conversation <id>`）。

## 什么时候别用

改两行配置的小需求，直接开一个 CLI 更快。当你开始想「这活要是能拆成三块同时干、再找个人帮我审一遍」，就可以把它拉起来了。

本地运行 · 不要账号 · MIT 开源。

---

## `studio` CLI

每个 Agent Studio 终端的 `PATH` 中默认内置 `studio` 命令。所有命令均支持 `--json`；`<target>` 支持 `<id>`、`@<id>`、`<name>`、`@<name>`、`self`、`parent`、`children`。

| 命令 | 说明 |
| --- | --- |
| `studio whoami` / `tree` / `list-presets` | 查看当前节点身份、实时组织树与可用 CLI 预设 |
| `studio recruit --name <n> [--parent <t>] [--preset <p>] [--model <m>] [--mode <mode>] [--role leader\|worker] [--cwd <dir>] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | 在自己或 `--parent` 下招聘并启动子节点 |
| `studio send <target> [message...] [--stdin] [--interrupt]` | 向任意节点发消息（用户正在输入时自动排队） |
| `studio report [--to <target>] [message...] [--stdin]` | 向直属上级（默认 `parent`）汇报精炼结论 |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | 将里程碑结论或待决策事项以 Markdown 卡片推送到右侧「关键汇报」栏 |
| `studio inbox` | 读取最近发给自己的消息并标记已读 |
| `studio status [target]` / `peek <target> [--lines 60]` | 查看节点状态与待处理交互，或拉取有限行数的终端画面（`peek` 别名：`tail`） |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | 代替子节点回答 TUI 提示框或澄清问题 |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | 发送按键或组合键（`enter`、`esc`、`ctrl+c`、`"ctrl+x ctrl+s"` 等） |
| `studio escalate <target> [reason...] [--stdin]` | 将节点当前等待的交互连同原因上报给桌面用户 |
| `studio interrupt <target> [--message "..."]` | 发送 `Esc` 中断跑偏，可附带纠偏指令 |
| `studio handoff [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."]` | 将当前会话接力到全新上下文（可选其他 CLI） |
| `studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."] [--no-handoff]` | 将下级节点的会话接力到新上下文或另一家 CLI |
| `studio move <target> --parent <new-parent> \| --before <sibling> \| --after <sibling>` | 调整节点父子层级或同层排序 |
| `studio start <t>` / `stop <t>` / `rename <t> <new-name>` / `delete <t> [--recursive]` | 管理节点生命周期 |
| `studio alias add --id <id> --base <preset> --command "<cmd...>" [--name "<display>"]` | 注册继承基础 CLI 能力的自定义包装命令别名 |
| `studio skill install` | 安装或同步全局 `/agent-studio` Skill |

---

## 开发与链接

```bash
pnpm build       # 构建产物到 out/
pnpm test        # 运行单测与真实 PTY/CLI 端到端测试（Vitest）
pnpm test:ci     # 运行跨平台确定性契约测试
pnpm typecheck   # TypeScript 类型检查（Node + Renderer）
pnpm check       # Biome 代码规范检查
```

- **产品主页 & 交互式工作流**：[momoyeyu.github.io/agent-studio](https://momoyeyu.github.io/agent-studio/)
- **UI 组件库预览**：[momoyeyu.github.io/agent-studio/ui](https://momoyeyu.github.io/agent-studio/ui/)
- **社区讨论**：[多 Agent 团队怎么分工更合理：按任务拆分 vs 按职责拆分（Issue #1）](https://github.com/Momoyeyu/agent-studio/issues/1)
- **开源协议**：[MIT](./LICENSE)
