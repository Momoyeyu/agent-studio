<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>在一个工作区里编排多种编程 CLI，把任务交给团队，在关键汇报里做决策，换会话时接着做。</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="最新版本" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="MIT 协议" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Windows%2011-64748b?style=flat-square" alt="macOS 与 Windows 11" />
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>下载 macOS (Apple Silicon) 版</strong></a> &nbsp;·&nbsp;
  <a href="./README.md"><strong>English</strong></a> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>产品主页</strong></a> &nbsp;·&nbsp;
  <a href="#快速上手"><strong>快速上手</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio 工作区，左侧是置顶任务和 Agent 组织树，中间是对话，右侧是关键汇报" width="100%" />
  </picture><br/>
  <sub>左：Leader/Worker 团队组织树 &nbsp;·&nbsp; 中：对话与终端视图 &nbsp;·&nbsp; 右：关键汇报——只有里程碑结论和待拍板事项才会推给你。</sub>
</p>

项目下可以有多个任务，每个任务都能组织自己的团队。上层 Agent 跟踪进度、处理日常问题，把需要你拍板的事项汇总到关键汇报。

| | 常见 Agent IDE / 桌面工作台 | Agent Studio |
| --- | --- | --- |
| **核心重心** | 以多终端管理和工具集成为主，Orchestration 是附带能力（扁平会话列表或实验性任务 DAG） | **以 Orchestration 为核心的 `Leader / Worker` 森林**：中层吸收 Worker 日志、专员同级直连，加 Agent 放大的是产出，而不是滚动条 |
| **上下文连续性** | 换会话后需要补充任务背景 | **接力**带上任务目标、近期进展和未完成事项。同一节点可以回看更早的会话。 |
| **汇报与决策** | 在终端滚动条和标签页通知里翻找需要你处理的事 | **关键汇报（Key Reports）**：里程碑结论和关键取舍以卡片直达当前任务或整个项目，你不必当传话筒 |
| **运行与审阅** | 完整 IDE 可能集成编辑器、浏览器和云端服务 | Tauri 桌面端在本机运行，支持对话、终端、代码审阅和 Agent 空闲休眠。 |

---

## 1. 组织任务和团队

在左栏选中任务，旁边一栏会显示它的 Agent 组织树。两栏可以分别调整宽度和收起。把常用任务置顶，也可以把任务拖到其他项目或「独立任务」分组。工作目录和会话会随任务保留。

点击任务行的归档图标，可以同时收起置顶和原分组里的入口。提示框支持「撤销」，也能点「查看已归档任务」跳到设置里的对应条目。归档期间，已启动的 Agent 继续工作。

上层 Agent 可通过 `studio recruit` 为每名成员指定工作目录或独立的 Git worktree。一支团队验证结账流程时，另一支可以着手改进搜索。用 `studio recruit --root` 可新增并行的顶层团队。任何拥有下级的节点都会自动成为 leader。

用 `studio peek` 查看进度，`studio respond` 回应常规交互，`studio interrupt` 调整正在进行的工作，`studio tasks` 查看其他任务中的待处理事项。配合 `studio commands` 和 `studio command`，上层 Agent 还能发现并设置下级节点的原生模型、推理强度（Claude Code、Codex）或 Swarm 模式（Kimi Code），或直接向它的 CLI 发送受保护的原生斜杠命令。

```text
◆ product-team          # leader：对齐目标、审查代码，只拍板关键取舍
 ├─ ◆ dev-leader        # leader：拆活到独立 worktree，吸收 Worker 日志
 │   ├─ ○ kernel-dev    # worker：PTY 内核与 studio CLI
 │   └─ ○ desktop-dev   # worker：团队树、对话视图与汇报面板
 └─ ○ qa-reviewer       # worker：独立代码审查与真机测试
○ research-scout        # 顶层 worker：并行调研方案（recruit --root）
```

对话里一眼分清谁在说话：你的指令在右侧气泡，其他 Agent 的派活和汇报在左侧卡片（点名字直达该节点），当前 Agent 发出的消息则显示为轻量投递条（排队 / 已送达 / 失败）。

几十人的大团队也能低耗常驻：选中休眠或已退出的节点即自动恢复其原会话（同一次访问不会重复拉起刚异常退出的节点）；顶栏与右键菜单以单个「重启」按钮替代原启动 / 停止按钮，原地重启并保持原 CLI、权限模式与会话。重开 App 不再一次性拉起全部历史节点，被选中或收到消息时按需唤醒；完全空闲的后台节点默认闲置约 10 分钟自动休眠（可在设置中调整时长，也可为单个节点开启「保持唤醒」）。有未发送草稿、后台命令仍在运行或待处理交互时绝不休眠。休眠与已停止的节点在侧栏、任务汇总、`@` 选择器和悬停卡片中统一显示为灰色「已停止」，点选或发消息仍会照常唤醒。

## 2. 跨任务查看关键汇报

Agent 用 `studio report --user` 提交里程碑和需要决策的事项。可以查看当前任务或整个项目。第一条未读汇报处有分隔线，调整侧栏宽度时会保留阅读位置。

在 macOS 上按 `Cmd+.`、Windows 上按 `Ctrl+Shift+.` 开关汇报面板。需要阅读长文时可展开宽幅视图，按 `Esc` 恢复停靠。桌面通知能带你到等待决策的节点。

<p align="center">
  <img src="./assets/readme/reports-wide.png" alt="关键汇报面板：以 Markdown 卡片集中呈现团队的里程碑结论、清单与汇总表格" width="960" /><br/>
  <sub><strong>关键汇报</strong> — 当前任务或整个项目的里程碑结论集中呈现，状态点与待拍板标记一目了然。</sub>
</p>

## 3. 在同一节点接力

用 `studio handoff` 在当前节点开启新会话，或用 `studio switch @worker --preset codex` 让另一款 CLI 接手。新会话会先收到一段简短的英文提示，根据任务目标、近期请求、工作进度和待决事项判断是继续执行还是待命。抽样记录里可能缺少的关键约束，可以写入交接说明。

在「节点操作 → 会话历史」里可回看更早的会话。Agent 也能用 `studio history` 分页查看自己的会话，用 `studio history 2` 定位第 2 条记录的来源文件。

从 v0.8.13 开始，新记录的接力可以在桌面端返回上一次会话，前提是原 CLI 预设、工作目录和可恢复的会话仍可用。后续对话和工作区文件会保留。旧版接力记录和使用自定义启动命令的会话仅供回看。

<table>
  <tr>
    <td width="45%"><img src="./assets/readme/handoff.png" alt="从 Codex 接力到 Claude Code 并附上交接说明" width="100%" /></td>
    <td width="55%"><img src="./assets/readme/session-history.png" alt="四次会话的接力关系和返回上一次会话的入口" width="100%" /></td>
  </tr>
</table>

## 4. 在对话与终端里顺畅审阅和纠偏

按 `Cmd/Ctrl+Shift+J` 在「对话」和「终端」之间切换。对话按轮次折叠工具活动，保留最终答复，上翻时加载早期消息。在终端里可以直接使用 CLI 原生界面和交互提示。

在「变更」抽屉选中代码行，写下批注，一次发给 Agent。草稿会在重启后恢复。提交和创建 PR 有单独的确认入口。

在输入框里敲 `@`，一个选择器就能搜到 Agent、文件夹、文件和已附加的图片，选中后插入显式引用标签。标签绑定的是节点或路径本身——改名自动跟随、目标失效会标出、复制粘贴完整保留；直接手打 `@名字` 则保持纯文本，不会被自动转换。节点菜单里还新增了原生命令面板，可查看该 CLI 的启动选项并发送斜杠命令。

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/mention-picker.png" alt="Kimi 节点顶栏显示 Swarm 状态，统一 @ 选择器列出文件夹、文件和已附加图片" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/native-commands.png" alt="原生命令面板展示 Claude Code 节点的 --model 与 --effort 启动选项及受保护的斜杠命令" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>统一 <code>@</code> 选择器</strong> — 文件夹、文件、图片和 Agent 同栏搜索；Kimi 节点顶栏直接显示 <code>Swarm</code> 状态。</sub></td>
    <td><sub><strong>原生命令</strong> — 查看节点级启动选项，直接发送受保护的斜杠命令，不必离开 Studio。</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/chat-takeover.png" alt="对话视图：结构化会话时间线搭配内嵌实时终端授权卡片" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/diff-review.png" alt="只读 Diff 抽屉：圈选代码行添加批注，一键发回给 Agent" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>对话 | 终端</strong> — 在内嵌终端卡片里即点即答权限请求；输入框即时渲染 Markdown，支持用 <code>@</code> 插入 Agent、文件夹、文件和图片引用标签。</sub></td>
    <td><sub><strong>Diff 审阅</strong> — 在只读 Diff 抽屉里圈选代码行写批注，一键发回给 Agent 修改。</sub></td>
  </tr>
</table>

直接驱动你已经在用的 CLI——内置 7 个公开预设，也支持自定义包装命令别名（`studio alias add`）或任意 Shell 指令；每个节点运行各自的原生会话，各家快捷键、权限模式以及受支持的启动选项（`--model`、`--effort`、`--swarm`）原样保留。在 CLI 里确认生效的 `/model` 切换会保存为该节点的启动模型，重启与恢复会话时一律沿用。

<table align="center">
  <tr>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/claude.png" alt="Claude Code" width="30" /><br/><strong>Claude Code</strong><br/><code>claude</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/codex.png" alt="Codex" width="30" /><br/><strong>Codex</strong><br/><code>codex</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/gemini.png" alt="Gemini CLI" width="30" /><br/><strong>Gemini CLI</strong><br/><code>gemini</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/kimi.png" alt="Kimi Code" width="30" /><br/><strong>Kimi Code</strong><br/><code>kimi</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/agy.png" alt="Antigravity CLI" width="30" /><br/><strong>Antigravity</strong><br/><code>agy</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/opencode.svg" alt="OpenCode" width="30" /><br/><strong>OpenCode</strong><br/><code>opencode</code></td>
    <td align="center" width="118"><img src="./src/renderer/src/assets/cli-icons/qwen.png" alt="Qwen Code" width="30" /><br/><strong>Qwen Code</strong><br/><code>qwen</code></td>
  </tr>
</table>

<sub>桌面端使用 Tauri 2、系统 WebView 和 Node.js 24 内核。macOS 安装包已包含运行时，各款编程 CLI 使用自己的登录和模型配置。</sub>

---

## 快速上手

### 1. 下载安装（或源码运行）

从 [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest) 下载最新安装包：

- **macOS 12 及以上（Apple Silicon）v0.9.5**。打开 `Agent-Studio-0.9.5-arm64.dmg`（55.8 MiB / 58.5 MB），运行 **Agent Studio Installer** 安装到「应用程序」。若旧版正在运行，请先用 `Cmd+Q` 退出——安装器不会强制结束进程，退出后会自动继续安装。安装包使用本地签名，尚未经过 Apple 公证。可用发布页的 `SHA256SUMS.txt` 核对下载文件。
- **Windows 11（x64）**。最新 Windows 安装包是 [v0.6.3](https://github.com/Momoyeyu/agent-studio/releases/tag/v0.6.3)。本页新功能以当前 macOS 版为准。

**从源码运行**需要 Node.js 24+、pnpm 10+、Rust 和 [Tauri 开发环境](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install --frozen-lockfile
pnpm build
pnpm dev
# In another terminal at the repository root
pnpm exec tauri dev
```

### 2. 打开即用——`/agent-studio` Skill 会自动装好

首次启动时会自动安装 `studio` 命令和 `/agent-studio` Skill，更新应用时自动同步。打开「设置」（`Cmd/Ctrl+,`）可检测、安装或更新受支持的 CLI。若 Skill 同步失败，可在「通用」里重试，或运行 `studio skill install`。

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="设置页，包含 CLI 配置、启动恢复和已归档任务" width="760" /><br/>
  <sub>可在设置里搜索 CLI 预设、启动恢复、快捷键和已归档任务。</sub>
</p>

### 3. 给第一个 Agent 下目标

新建一个任务——首个节点默认从 `worker` 起步——直接给它发：

```text
/agent-studio Recruit an engineering lead with two workers in separate worktrees and an independent reviewer. Have the lead land the shared interface first. Send milestones and decisions with studio report --user.
```

想同时推进两件事？点侧边栏「新建顶层 Agent」（或运行 `studio recruit --root --name research-scout`）即可并行加开一个顶层 Agent。

想接入已有会话？新建任务或招募成员时，直接把 ID 填进 **Session ID（可选）**（如 `claude --resume <id>`、`codex resume <id>`、`kimi --session <id>`、`agy --conversation <id>`）。

## 什么时候别用

只是改两行配置，或者想要内置代码编辑器、云端 Bot 触发器？单开一个 CLI 或全功能 Agent IDE 更合适。当目标需要多家 CLI 并行攻坚、按层级汇报，而且完全跑在本机时，就是 Agent Studio 的主场。

本地运行 · 不要账号 · MIT 开源。

---

## `studio` CLI

每个 Agent Studio 终端的 `PATH` 中默认内置 `studio` 命令。所有命令均支持 `--json`；`<target>` 支持 `<id>`、`@<id>`、`<name>`、`@<name>`、`self`、`parent`、`children`。

| 命令 | 说明 |
| --- | --- |
| `studio whoami` / `tree` / `list-presets` | 查看当前节点身份、实时组织森林与可用 CLI 预设 |
| `studio tasks [--json]` | 只读查看当前项目下的任务列表：节点数量、未读数、待处理交互与最新汇报摘要 |
| `studio recruit --name <n> [--parent <t> \| --root] [--preset <p>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--cwd <dir> \| --worktree [--base <ref>]] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | 在自己或 `--parent` 下招聘子节点，或用 `--root` 新建顶层 Agent；`--worktree` 一键创建独立 git worktree 与分支 |
| `studio send <target> [message...] [--stdin] [--interrupt]` | 向任意节点发消息（用户正在输入时自动排队） |
| `studio report [--to <target>] [message...] [--stdin]` | 向直属上级（默认 `parent`）汇报精炼结论 |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | 将里程碑结论或待决策事项以 Markdown 卡片推送到右侧「关键汇报」栏 |
| `studio inbox` | 读取最近发给自己的消息并标记已读 |
| `studio status [target]` / `peek <target> [--lines 60]` | 查看节点状态与待处理交互，或拉取有限行数的终端画面（`peek` 别名：`tail`） |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | 代替目标节点回答 TUI 提示框或澄清问题 |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | 发送按键或组合键（`enter`、`esc`、`ctrl+c`、`"ctrl+x ctrl+s"` 等） |
| `studio escalate <target> [reason...] [--stdin]` | 将节点当前等待的交互连同原因上报给桌面用户 |
| `studio interrupt <target> [--message "..."]` | 按各 CLI 原生能力打断或 steer 跑偏节点（如 Kimi/Qwen Code 分别用 `Ctrl+S`/`Enter` 注入当前回合，其余用 `Esc` 或双击 `Esc`），可附带纠偏指令 |
| `studio handoff [--preset <id>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."]` | 将当前会话接力到全新上下文（可选其他 CLI） |
| `studio switch <target> [--preset <id>] [--model <m>] [--effort <level>] [--swarm \| --no-swarm] [--mode <mode>] [--session-id <id>] [--cwd <dir>] [--note "..."] [--no-handoff]` | 将下级节点的会话接力到新上下文或另一家 CLI |
| `studio history [--before <seq>] [--limit <n>]` / `studio history <seq>` | 分页查看当前节点的历史会话，定位某次接力的来源文件。 |
| `studio commands <target> [--refresh] [--observe]` | 查看节点原生 CLI 的启动选项（模型、推理强度、Swarm）、已知斜杠命令及可能保存用户默认设置的命令 |
| `studio command <target> [--allow-persistent] (/command [args...] \| --stdin)` | 给下级节点发送一条原生命令。Studio 选项放在命令前，用 `--stdin` 可保留原文。可能保存默认值的命令需要 `--allow-persistent`。退出码 3 表示等待选择。 |
| `studio move <target> --parent <new-parent> \| --root` | 调整节点/子树父子层级或提升为顶层节点（别名：`reparent`）；同级排序参数已移除，侧栏按字母序稳定排列 |
| `studio start <t>` / `restart <t>` / `rename <t> <new-name>` / `delete <t> [--recursive]` | 管理节点生命周期（`restart` 保持原 CLI、权限模式与会话）；旧版 `stop` 子命令已移除，请改用 `studio restart` 或由空闲自动休眠接管 |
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
