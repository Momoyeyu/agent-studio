<p align="center">
  <img src="./resources/icon.png" alt="Agent Studio" width="84" />
</p>

<h1 align="center">Agent Studio</h1>

<p align="center">
  <strong>把 CLI 编码 Agent 组织成层级化 <code>boss / leader / worker</code> 团队的本地桌面工作台。</strong>
</p>

<p align="center">
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><img src="https://img.shields.io/github/v/release/Momoyeyu/agent-studio?style=flat-square&color=3b82f6&label=Release" alt="最新版本" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="MIT 协议" /></a>
  <img src="https://img.shields.io/badge/Node.js-24%2B-3c873a?style=flat-square" alt="Node.js 24+" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%C2%B7%20Linux-64748b?style=flat-square" alt="macOS 与 Linux" />
</p>

<p align="center">
  <a href="./README.md"><strong>English</strong></a> &nbsp;·&nbsp;
  <strong>简体中文</strong> &nbsp;·&nbsp;
  <a href="https://momoyeyu.github.io/agent-studio/"><strong>产品主页</strong></a> &nbsp;·&nbsp;
  <a href="https://github.com/Momoyeyu/agent-studio/releases/latest"><strong>下载安装包</strong></a> &nbsp;·&nbsp;
  <a href="#快速上手"><strong>快速上手</strong></a> &nbsp;·&nbsp;
  <a href="#studio-cli"><strong>CLI 命令</strong></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/workspace-dark.png" />
    <img src="./assets/readme/workspace-light.png" alt="Agent Studio 桌面工作台" width="920" />
  </picture>
</p>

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

<p align="center"><sub>支持 7 大主流 CLI 混合组队、自定义包装命令 Alias，以及直接运行任意 Shell 启动指令。</sub></p>

---

## 核心能力

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/readme/architecture-zh-dark.svg" />
    <img src="./assets/readme/architecture-zh-light.svg" alt="Agent Studio 组织树与本地架构" width="920" />
  </picture>
</p>

- **多层组织树 & 自由拖拽编排** — 默认以 `boss` → `leader` → `worker` 组织多 Agent 任务；左侧树支持直接拖拽调整父子层级、提升顶层 `boss` 或自由调整同层排序，自动同步角色、SQLite 状态与工作区 `.agent-studio/tasks/<id>/task.json`。
- **高层上下文保持干净** — 重实现、长日志和试错下沉给 `worker`，高层 `boss` / `leader` 只用 `studio status` / `studio peek` 按需抽查输出，跑偏时用 `studio interrupt` 及时纠偏，始终与原始需求对齐。
- **会话自动捕获、接续与导入** — 自动捕获各 CLI 的会话 ID，重启节点无缝接续原上下文；支持右键绑定/修改 Session ID，或在「高级 → 自定义启动指令」直接导入已有会话（`claude --resume <id>`、`codex resume <id>` 等）。
- **用户输入保护（不打断打字）** — 当你正在终端输入或使用中文输入法（IME）拼写时，其他 Agent 发来的消息自动进入延迟队列，等你回车提交后再按顺序投递。
- **BYOK 模型发现 & 自定义 Alias** — 适配各 CLI 原生权限模式，自动发现本地配置/环境变量中的模型并支持任意自定义模型 ID；自定义包装命令可完整继承基础 CLI 能力。
- **零启动提示词注入** — 原生 PTY 运行在独立的 Node 24 本地内核进程中，团队协作规范通过全局 `/agent-studio` Skill 按需加载。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/new-task-modal.png" alt="新建任务弹窗：7 大 CLI 与自定义启动指令" /><br/>
      <sub><strong>7 大 CLI 预设与自定义启动指令</strong> — 独立权限模式、BYOK 模型选择与已有会话导入。</sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/workspace-light.png" alt="Agent Studio 浅色工作台" /><br/>
      <sub><strong>原生 macOS 深浅双主题</strong> — 统一标题栏、实时状态指示与多终端瞬时切换。</sub>
    </td>
  </tr>
</table>

---

## 快速上手

### 1. 下载安装或源码运行

**macOS（Apple Silicon）** — 从 [**GitHub Releases**](https://github.com/Momoyeyu/agent-studio/releases/latest) 下载最新 `.dmg`，拖入「应用程序」即可。

```bash
# 预览版暂未公证，如首次打开被 macOS Gatekeeper 拦截可执行：
xattr -cr "/Applications/Agent Studio.app"
```

**源码运行**（需要 **Node.js 24+** 与 **pnpm 10+**）：

```bash
git clone https://github.com/Momoyeyu/agent-studio.git
cd agent-studio
pnpm install
pnpm dev
```

### 2. 全局安装 `/agent-studio` Skill（必装）

Agent Studio 不向 Agent 注入隐藏启动提示词，需全局安装一次 Skill 让各 CLI 认识 `studio` 团队命令：

- **应用内一键安装（推荐）**：启动时未检测到会自动弹窗引导，也可随时在「设置 → `/agent-studio` 全局 Skill」一键安装。
- **命令行安装**：在任意 Agent Studio 终端执行 `studio skill install`。

会自动同步至 `~/.agents/skills/agent-studio/SKILL.md` 及各 CLI 目录（`~/.claude/`、`~/.codex/`、`~/.gemini/`）。

### 3. 开始协作

直接在 `boss` 终端发任务：

```text
/agent-studio 招聘一个 dev-leader（codex，full-access），底下配 frontend-dev 和 backend-dev 两个 worker，再配一个独立的 reviewer（claude）。boss 只负责目标对齐与最终验收。
```

或通过「高级 → 自定义启动指令」（以及 `studio recruit --command`）接管已有会话：

```bash
claude --resume <session-id>
codex resume <session-id>
agy --conversation=<conversation-id>
kimi -r <session-id>
```

---

## `studio` CLI

每个 Agent Studio 终端的 `PATH` 中默认内置 `studio` 命令（均支持 `--json`；`<target>` 支持 `<id>`、`@<id>`、`<name>`、`@<name>`、`parent`、`children`）：

| 命令 | 说明 |
| --- | --- |
| `studio whoami` / `studio tree` | 查看当前节点身份、角色与实时组织树 |
| `studio recruit --name <n> [--parent <t>] [--preset <p>] [--model <m>] [--mode <mode>] [--role leader\|worker] [--command "<cmd>"] [--brief "..."]` | 在自己或 `--parent` 下招聘并启动子节点 |
| `studio send <target> "..." [--stdin] [--interrupt]` | 向任意节点发消息（用户正在输入时自动排队不打断） |
| `studio report "..." [--stdin]` | 向直属上级汇报精炼结论 |
| `studio status [target]` / `studio peek <target> [--lines 60]` | 查看节点状态或拉取去 ANSI 的有限终端快照 |
| `studio interrupt <target> [--message "..."]` | 发送 `Esc` 中断跑偏并附带纠偏指令 |
| `studio move <target> --parent <p> \| --before <s> \| --after <s>` | 调整节点父子层级或同层排序 |
| `studio start` / `stop` / `rename` / `delete <target> [--recursive]` | 管理节点生命周期 |
| `studio alias add --id <id> --base <preset> --command "<cmd...>"` | 注册继承基础 CLI 能力的自定义别名 |
| `studio skill install` | 同步全局 `/agent-studio` Skill |

---

## 相关链接与开发

```bash
pnpm build       # 构建产物到 out/
pnpm test        # 运行单测与真实 PTY/CLI 端到端测试（Vitest）
pnpm typecheck   # TypeScript 类型检查
pnpm check       # Biome 代码规范检查
```

- **产品主页 & 交互式工作流**：[momoyeyu.github.io/agent-studio](https://momoyeyu.github.io/agent-studio/)
- **组件库文档（`@agent-studio/ui`）**：[momoyeyu.github.io/agent-studio/ui](https://momoyeyu.github.io/agent-studio/ui/)
- **社区讨论**：[多 Agent 团队怎么分工更合理：按任务拆分 vs 按职责拆分（Issue #1）](https://github.com/Momoyeyu/agent-studio/issues/1)
- **开源协议**：[MIT](./LICENSE)
