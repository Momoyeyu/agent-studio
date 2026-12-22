<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>以组织编排为核心，把 Coding CLI 编成弹性 Leader / Worker 团队——同座位接力不断档，关键汇报直达拍板人。</strong>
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
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio 工作台：左侧 Leader/Worker 团队组织树，中间对话时间线，右侧关键汇报面板" width="960" />
  </picture><br/>
  <sub>左：Leader/Worker 团队组织树 &nbsp;·&nbsp; 中：对话与终端视图 &nbsp;·&nbsp; 右：关键汇报——只有里程碑结论和待拍板事项才会推给你。</sub>
</p>

如果你在用 **Orca**、**t3code** 这类 Agent 桌面工具，Agent Studio 会带来不一样、且在多 Agent 协作上更好的体验：Orca 主要在做多终端管理与工具集成，编排是附带的；Agent Studio 则把重心放在 **Orchestration 本身**——弹性 `Leader / Worker` 组织树、**同座位接力**，以及只把结论和待拍板事项送到你面前的**关键汇报**。

| | 常见 Agent IDE / 桌面工作台 | Agent Studio |
| --- | --- | --- |
| **核心重心** | 以多终端管理和工具集成为主，Orchestration 是附带能力（扁平会话列表或实验性任务 DAG） | **以 Orchestration 为核心的 `Leader / Worker` 森林**：中层吸收 Worker 日志、专员同级直连，加 Agent 放大的是产出，而不是滚动条 |
| **上下文连续性** | 换模型 / 换工具通常要另开会话或标签页 | **同座位接力（Handoff）**：原地开新会话或换家 CLI 接着干，角色、组织关系、收件箱、工作目录与对话时间线全部保留 |
| **汇报与决策** | 在终端滚动条和标签页通知里翻找需要你处理的事 | **关键汇报（Key Reports）**：里程碑结论和关键取舍以卡片直达当前任务或整个项目，你不必当传话筒 |
| **形态与审阅** | 内置编辑器、浏览器与云端中继的重型 IDE | **纯本地轻量指挥台 + 对话 / Diff 审阅**：覆盖 7 款内置 CLI 的对话与终端双视图、Diff 圈行批注与空闲自动休眠；不要账号、无云端中继，macOS 上 50 个节点空闲时内核 CPU 仅 0.60%（v0.6.x 实测） |

---

## 1. 带一支组织树，而不是一排标签页

侧栏按项目列出任务。点分组旁的 **＋** 可以在该组直接新建任务。把任务拖到项目名或「独立任务」上即可更改归属，也可以打开任务菜单选择「移动到项目…」。移动后工作目录和会话保持不变。展开任务即可管理它的 Agent。

给第一个 Agent 一句目标，它自己用 `studio recruit` 招 Lead 和 Worker，各自指定独立 `--cwd`，或用 `--worktree` 一键隔离 git worktree（删除节点时保护未提交与未推送的改动）。角色由组织树自动决定：有子节点就是 `leader`，叶子节点就是 `worker`；运行 `studio recruit --root`（或点「新建顶层 Agent」）还能并行再开一支顶层团队。Lead 用 `studio peek` 盯屏幕、`studio respond` 点掉常规确认、`studio interrupt` 及时纠偏、`studio tasks` 扫一眼其他任务，把日志噪音拦在中层——几十路 Agent 并行，也不会淹没真正需要你拍板的那一个问题。独立需求 A/B/C/D 由此像操作系统流水线一样逐段重叠推进：Dev 在实现需求 B 时，QA 正在验收需求 A，PM 同步梳理需求 C/D——不再全员卡在同一条需求上同步等待。

```text
◆ product-team          # leader：对齐目标、审查代码，只拍板关键取舍
 ├─ ◆ dev-leader        # leader：拆活到独立 worktree，吸收 Worker 日志
 │   ├─ ○ kernel-dev    # worker：PTY 内核与 studio CLI
 │   └─ ○ desktop-dev   # worker：团队树、对话视图与汇报面板
 └─ ○ qa-reviewer       # worker：独立代码审查与真机测试
○ research-scout        # 顶层 worker：并行调研方案（recruit --root）
```

对话里一眼分清谁在说话：你的指令在右侧气泡，其他 Agent 的派活和汇报在左侧卡片（点名字直达该节点），当前 Agent 发出的消息则显示为轻量投递条（排队 / 已送达 / 失败）。

几十人的大团队也能低耗常驻：选中休眠或已退出的节点即自动恢复其原会话（同一次访问不会重复拉起刚异常退出的节点）；顶栏与右键菜单以单个「重启」按钮替代原启动 / 停止按钮，原地重启并保持原 CLI、权限模式与会话。重开 App 不再一次性拉起全部历史节点，被选中或收到消息时按需唤醒；完全空闲的后台节点默认闲置约 10 分钟自动休眠（可在设置中调整时长，也可为单个节点开启「保持唤醒」）。有未发送草稿、后台命令仍在运行或待处理交互时绝不休眠。

## 2. 关键汇报：只看结论，不翻滚动条

日常推进留在团队内部；只有里程碑结论和关键取舍通过 `studio report --user` 推送到「关键汇报」。既可按当前任务过滤，也能一键切到整个项目，打开时自动定位未读并用虚线分隔新旧消息；按 `Cmd+.`（Windows 为 `Ctrl+Shift+.`）开关汇报面板，也可点面板上的「展开为宽抽屉阅读」按钮铺开宽幅浮层阅读长报告（`Esc` 还原停靠），不挤占终端空间。节点、任务、项目三级状态点语义统一（蓝=工作中 · 绿=空闲 · 红=异常 · 灰=离线），停留在对话底部即自动已读；窗口不在前台时，合并后的 macOS 系统通知和 Dock 徽标一点即达等你拍板的那个 Agent。

<p align="center">
  <img src="./assets/readme/reports-wide.png" alt="关键汇报面板：以 Markdown 卡片集中呈现团队的里程碑结论、清单与汇总表格" width="960" /><br/>
  <sub><strong>关键汇报</strong> — 当前任务或整个项目的里程碑结论集中呈现，状态点与待拍板标记一目了然。</sub>
</p>

## 3. 同座位接力，换脑不换岗

上下文快满了，或者这家 CLI 卡住了、换一家更擅长？`studio handoff` 会写好交接文档、原地开启新会话；`studio switch @worker --preset codex` 能把某个节点的位置直接交给另一家 CLI。节点在组织树中的位置、收件箱、工作目录和连续的对话时间线全部保留。只想换模型或权限模式？节点设置支持热保存默认配置，不必重启会话；顶栏模型选择器直接列出本地可用模型，高亮当前会话模型，在 CLI 内通过 `/model` 切换也会实时同步。若会话被其他节点占用，提示条会直接显示占用方所在的「项目 / 任务 / 节点」及状态，点击「解除占用并恢复」即可一键释放并继续原会话，不会误停已切换到其他会话的节点；升级打开时还会幂等自愈历史遗留的失效占用记录。

<p align="center">
  <img src="./assets/readme/handoff.png" alt="接力弹窗：继承当前节点上下文，开启新会话或换用其他 CLI" width="440" /><br/>
  <sub><strong>接力</strong> — 选好目标 CLI 与权限模式，交接文档会根据当前会话自动生成。</sub>
</p>

## 4. 在对话与终端里顺畅审阅和纠偏

全局「对话 | 终端」双视图（`Cmd/Ctrl+Shift+J`）现已覆盖全部 7 款内置 CLI——Claude Code、Codex、Gemini CLI、Kimi Code、Antigravity CLI、OpenCode、Qwen Code——切换节点或任务时保持当前视图，切到终端时键盘焦点直达 CLI。工具调用与思考按轮次折叠为单行摘要（含耗时），每轮最终结论与错误完整展开，并配各家 CLI 专属品牌强调色与提示符样式；暂无结构化记录时显示无 ANSI 乱码的实时画面兜底。Agent 运行中可直接回车排队追问（输入框为空时主按钮显示「中断」，输入后即切换为「发送」，写到一半按 `Esc` 仍可中断），CLI 请求授权时在内嵌实时终端卡片里即点即答、零终端重排；输入框兼容原生输入法、边打字边渲染 Markdown，粘贴截图自动生成缩略图，输入 `@` 可插入指向具体文段的行内图片引用（`@[图片 N]`）。

审代码也不用切窗口：只读「变更 N」Diff 抽屉入口现位于视图切换左侧，可查看工作区改动或相对基准分支的差异，圈选代码行写批注并一键发回给 Agent。重启后未发送的草稿自动回填到输入框，绝不替你按回车。

<table>
  <tr>
    <td width="50%"><img src="./assets/readme/chat-takeover.png" alt="对话视图：结构化会话时间线搭配内嵌实时终端授权卡片" width="100%" /></td>
    <td width="50%"><img src="./assets/readme/diff-review.png" alt="只读 Diff 抽屉：圈选代码行添加批注，一键发回给 Agent" width="100%" /></td>
  </tr>
  <tr>
    <td><sub><strong>对话 | 终端</strong> — 在内嵌终端卡片里即点即答权限请求；输入框即时渲染 Markdown，支持 <code>@</code> 图片引用。</sub></td>
    <td><sub><strong>Diff 审阅</strong> — 在只读 Diff 抽屉里圈选代码行写批注，一键发回给 Agent 修改。</sub></td>
  </tr>
</table>

直接驱动你已经在用的 CLI——内置 7 个公开预设，也支持自定义包装命令别名（`studio alias add`）或任意 Shell 指令；每个节点运行各自的原生会话，各家快捷键与权限模式原样保留。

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

<sub>工程数据（macOS）：v0.6.x 实测 50 个空闲节点内核 CPU 约 0.60%、应用资源体积缩小 88%；v0.7.x 退出后通过按需唤醒与空闲自动休眠保持大团队低耗（不再常驻后台守护进程）。v0.7.12（f452b3c）通过 1,379 项自动化测试（159 个测试文件，1 项跳过），check / standards / typecheck 门禁全绿，内核与 CLI 产物零 electron 依赖；macOS 本机打包版验收通过安装冒烟 12/12、旧版问题复现 7/7、覆盖升级幂等自愈、会话冲突一键解除、全生命周期归属校验、0.7.11 核心回归与安装包/宿主机卫生 14/14，零未闭环 P0/P1/P2；真实数据 v0.7.11 → v0.7.12 覆盖升级后，全部 70 个节点的会话、消息、汇报与接力记录完整保留。</sub>

---

## 快速上手

### 1. 下载安装（或源码运行）

从 [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest) 下载最新安装包：

- **macOS（Apple Silicon）— v0.7.12**：打开 `Agent-Studio-0.7.12-arm64.dmg`（123.4 MiB / 129.4 MB），把 **Agent Studio** 拖入「应用程序」。当前构建暂未公证，如首次打开被 Gatekeeper 拦截，可在终端执行 `xattr -cr "/Applications/Agent Studio.app"`。
- **Windows 11（x64）**：v0.6.3 仍是最新 Windows 版（Releases 页面中的 `Agent-Studio-Setup-0.6.3-x64.exe`），新版随后跟进。如遇 SmartScreen 未签名提示，选择 **更多信息 → 仍要运行**。

**源码运行**（需要 **Node.js 24+** 与 **pnpm 10+**）：

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. 打开即用——`/agent-studio` Skill 会自动装好

首次启动和每次升级时，Agent Studio 都会静默为各 CLI 全局安装 `/agent-studio` Skill 与 `studio` CLI。如果全局目录无写权限，顶部横幅提供一键重试（**设置** `Cmd/Ctrl+,` → **通用** → **`/agent-studio` Skill** → **重试自动安装**），也可在任意 Agent Studio 终端执行 `studio skill install`。

<p align="center">
  <img src="./assets/readme/settings-fullpage.png" alt="全页分栏设置：左侧六个分栏与搜索，右侧管理 CLI 预设与别名" width="760" /><br/>
  <sub><strong>全页设置</strong>（<code>Cmd/Ctrl+,</code>）— 六个可搜索分栏，集中管理别名、快捷键、启动恢复与空闲自动休眠，后台 Agent 照常运行。</sub>
</p>

### 3. 给第一个 Agent 下目标

新建一个任务——首个节点默认从 `worker` 起步——直接给它发：

```text
/agent-studio 招一个 dev-leader（codex，full-access），下面配 frontend 和 backend 两个 worker，各用 --worktree 在独立 git worktree 里开发；再配一个独立的 reviewer（claude）。你自己只管对齐目标和最终验收，有里程碑结论或要我拍板的事用 studio report --user 发我。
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
| `studio recruit --name <n> [--parent <t> \| --root] [--preset <p>] [--model <m>] [--mode <mode>] [--cwd <dir> \| --worktree [--base <ref>]] [--command "<cmd>"] [--brief "<text>"] [--no-start]` | 在自己或 `--parent` 下招聘子节点，或用 `--root` 新建顶层 Agent；`--worktree` 一键创建独立 git worktree 与分支 |
| `studio send <target> [message...] [--stdin] [--interrupt]` | 向任意节点发消息（用户正在输入时自动排队） |
| `studio report [--to <target>] [message...] [--stdin]` | 向直属上级（默认 `parent`）汇报精炼结论 |
| `studio report --user [--title <title>] [markdown...] [--stdin]` | 将里程碑结论或待决策事项以 Markdown 卡片推送到右侧「关键汇报」栏 |
| `studio inbox` | 读取最近发给自己的消息并标记已读 |
| `studio status [target]` / `peek <target> [--lines 60]` | 查看节点状态与待处理交互，或拉取有限行数的终端画面（`peek` 别名：`tail`） |
| `studio respond <target> [text...] [--stdin] [--no-enter] [--keys "down,enter"] [--note "..."]` | 代替目标节点回答 TUI 提示框或澄清问题 |
| `studio keys <target> <key...> [--delay 90] [--note "..."]` | 发送按键或组合键（`enter`、`esc`、`ctrl+c`、`"ctrl+x ctrl+s"` 等） |
| `studio escalate <target> [reason...] [--stdin]` | 将节点当前等待的交互连同原因上报给桌面用户 |
| `studio interrupt <target> [--message "..."]` | 按各 CLI 原生能力打断或 steer 跑偏节点（如 Kimi/Qwen Code 分别用 `Ctrl+S`/`Enter` 注入当前回合，其余用 `Esc` 或双击 `Esc`），可附带纠偏指令 |
| `studio handoff [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."]` | 将当前会话接力到全新上下文（可选其他 CLI） |
| `studio switch <target> [--preset <id>] [--model <m>] [--mode <mode>] [--session-id <id>] [--note "..."] [--no-handoff]` | 将下级节点的会话接力到新上下文或另一家 CLI |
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
