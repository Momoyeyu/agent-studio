/* Agent Studio — Interactive SVG Workflow Engine
   Zero-dependency, bilingual (EN / 中文), theme-adaptable via CSS custom properties.
   Mounts into any container: window.mountAgentStudioWorkflow(containerEl, { theme, lang, scenario }) */
(() => {
  'use strict'

  const NS = 'http://www.w3.org/2000/svg'
  const mk = (tag, attrs, parent) => {
    const el = document.createElementNS(NS, tag)
    if (attrs) {
      for (const k in attrs) el.setAttribute(k, attrs[k])
    }
    if (parent) parent.appendChild(el)
    return el
  }
  const tx = (parent, x, y, text, cls, anchor) => {
    const el = mk('text', { x, y }, parent)
    if (cls) el.setAttribute('class', cls)
    if (anchor) el.setAttribute('text-anchor', anchor)
    el.textContent = text
    return el
  }

  const I18N = {
    en: {
      ui: {
        scenariosLabel: 'Workflow scenarios',
        prev: 'Previous step',
        play: 'Play',
        pause: 'Pause',
        next: 'Next step',
        speedLabel: 'Playback speed',
        fsmTitle: 'Leader Lifecycle & Context',
        frameTitle: 'Live CLI / Control Frame',
        frameEmpty: 'No control frame emitted on this step',
        legendReq: 'Dispatch / RPC',
        legendOk: 'Report / Ready',
        legendWarn: 'Audit / Skill',
        legendBad: 'Drift / Interrupt',
        legendCross: 'Cross-level @id',
        legendPipe: 'PTY / Loopback bus',
        meterRoot: 'Root',
        meterSub: 'ui-leader',
        meterWorker: 'ui-worker',
      },
      zones: {
        shell: ['DESKTOP SHELL · ELECTRON', 'BaseWindow + xterm.js · zero clutter'],
        kernel: ['LOCAL NODE 24 KERNEL · 127.0.0.1', 'SQLite · node-pty · zero Electron ABI rebuilds'],
        org: ['HIERARCHICAL AGENT ORG TREE', 'Leaders stay aligned & clean · workers absorb heavy noise'],
        ws: ['WORKSPACE & CLIS', 'Shared repo · isolated tasks'],
        corridorLeft: 'PTY stdin / stdout · monotonic offset',
        corridorRight: 'studio CLI → loopback HTTP + bearer token',
      },
      nodes: {
        human: ['Human Prompt', 'Talk to any tier'],
        'tree-ui': ['IDE Org Tree', 'Right-click · Copy ID · F2'],
        xterm: ['Live xterm.js', 'Single-WebGL · headless snap'],
        skill: ['/agent-studio Skill', 'Zero startup injection'],
        'alias-ui': ['Full-page Settings', 'Cmd/Ctrl+, · aliases & keys'],
        rpc: ['Control HTTP / WS', 'Master & per-node tokens'],
        svc: ['Orchestration Service', '@id/@name · auto-leader'],
        preset: ['Preset & Alias Resolver', 'Model · mode · UUID resume'],
        sql: ['SQLite + Task Store', 'studio.db · tasks/<id>'],
        pty: ['PTY Manager', 'node-pty · lifecycle guard'],
        writer: ['TUI Input Writer', 'Ready wait · native chords'],
        peek: ['Headless Viewport', 'Live TUI screen · 60 lines'],
        shim: ['studio CLI Shim', 'PATH + AGENT_STUDIO_*'],
        root: { title: 'root', sub: 'n-root01 · claude (auto)' },
        'sub-3d': { title: 'ui', sub: 'n-ui8a · claude (auto)' },
        'sub-pdf': { title: 'api', sub: 'n-api2 · claude (auto)' },
        'sub-ppt': { title: 'core', sub: 'n-cor9 · claude (auto)' },
        'w-3d': { title: 'ui-worker', sub: 'n-wui1 · codex' },
        'w-rev': { title: 'reviewer', sub: 'n-rev7 · my-codex' },
        'w-pdf': { title: 'api-worker', sub: 'n-wapi · codex' },
        'w-ppt': { title: 'core-worker', sub: 'n-wcor · codex' },
        'ws-dir': ['Project Root Workspace', '.agent-studio/tasks/v2-launch/'],
        'cli-box': ['Built-in & Custom Aliases', 'Zero vendor lock-in'],
        ledger: ['Message & Audit Ledger', 'append-only'],
      },
      fsm: {
        align: ['ALIGN', 'Hold user intent'],
        recruit: ['RECRUIT', 'Grow org tree'],
        delegate: ['DELEGATE', 'Focused briefs'],
        audit: ['AUDIT', 'Bounded peek'],
        interrupt: ['CORRECT', 'Steer / interrupt + redirect'],
        synthesize: ['SYNTHESIZE', 'Clean summary'],
      },
      scenarios: {
        bootstrap: {
          name: 'Zero-Inject Setup',
          steps: [
            'Create task "v2-launch" under a shared workspace folder. Kernel isolates state in .agent-studio/tasks/<id>/ and writes .gitignore (*).',
            'First node PTY boots cleanly as a `worker` via node-pty — zero startup prompt injection, only AGENT_STUDIO_* env vars and studio on PATH.',
            'Human sends "/agent-studio Create ui, api, core leaders with one worker each" in xterm. Root reads the on-demand Skill.',
            'Root invokes `studio recruit --name ui` (and api, core) via loopback HTTP using its per-node bearer token; each starts as a `worker` and Root auto-promotes to `leader`.',
            'Root uses `--parent ui` to spawn `ui-worker` (and siblings). Any node with children auto-promotes from `worker` to `leader`.',
            'Kernel broadcasts WebSocket `nodes` events to Electron: IDE Org Tree renders all 3 tiers live with zero clutter.',
          ],
        },
        delegate: {
          name: 'Clean Delegation',
          steps: [
            'Human pastes the full architecture spec to Root (`leader`). Root holds alignment without touching source code directly.',
            'Root breaks the spec into three independent briefs and calls `studio send @ui / @api / @core` in parallel.',
            'TUI Input Writer waits for each prompt-ready marker and delivers bracketed-paste messages safely to each sub-leader.',
            'Each sub-leader refines its module spec and dispatches concrete implementation tasks down to its worker PTY.',
            'Workers run builds, read large logs, and iterate heavily — Worker context climbs to 72%, while Root stays clean at 16%.',
          ],
        },
        audit: {
          name: 'Peek & Interrupt Drift',
          steps: [
            'Long implementation bloats `ui-worker` context to 84% — it begins refactoring an unrelated module off-spec.',
            'ui-leader spots long runtime via `studio status children` without asking the worker to dump noisy logs.',
            'ui-leader calls `studio peek @ui-worker --lines 40`: the headless viewport returns a clean 40-line screen slice so leader context barely moves (+2%).',
            'Drift confirmed! ui-leader runs `studio interrupt @ui-worker --message "Stop refactor; finish checkout layout per spec"`.',
            'TUI Input Writer applies the CLI\'s native steer or interrupt (e.g. Ctrl+S/Enter steer on Kimi/Qwen Code, Esc or double Esc on others) and injects the focused correction cleanly.',
            'ui-worker drops the tangent, resumes the exact spec scope, and both ui-leader & Root remain crystal-clean.',
          ],
        },
        review: {
          name: 'Independent Review',
          steps: [
            'ui-worker finishes implementation and runs `studio report "Done: ... | Verified: pnpm test"` upward to its direct parent (`ui`).',
            'Human (or Root) asks `@ui` to hire a dedicated reviewer with a stronger model via a custom CLI alias.',
            'ui-leader calls `studio recruit --name reviewer --parent @ui --preset my-codex --model gpt-5.2-codex --mode full-access`.',
            'Preset Resolver inherits base `codex` flags (`--ask-for-approval never`, `--model`, UUID session capture) and spawns `reviewer`.',
            'Reviewer inspects the diff with a fresh, unpolluted context (18%) and reports two edge cases concisely to `ui`.',
            'ui-leader coordinates the quick fix, rolls up a summary to Root, and runs `studio report --user` to post a Markdown milestone card directly to your Key Reports panel.',
          ],
        },
        cross: {
          name: 'Cross-Level & Alias',
          steps: [
            'Need a custom wrapper CLI? Open full-page Settings (`Cmd/Ctrl+,`) or use the CLI to add an alias (`my-codex` -> `wrapper codex`) inheriting `codex` capabilities.',
            'Right-click any node in the Org Tree to copy its immutable Node ID (`n-wui1`), or choose Handoff to pass its context to another CLI.',
            'Default communication stays parent <-> child, yet Root (or Human) can message any tier directly via `studio send @n-wui1 "..."`.',
            'Orchestration Service routes the cross-level envelope directly into `ui-worker` with a direct reply hint back to `n-root01`.',
            'Select a node, message it, or click Restart to wake it on demand with its captured session ID (startup recovery sends `continue` to interrupted nodes), while monotonic offsets prevent dropped output.',
          ],
        },
      },
    },
    zh: {
      ui: {
        scenariosLabel: '核心工作流场景',
        prev: '上一步',
        play: '播放',
        pause: '暂停',
        next: '下一步',
        speedLabel: '播放速度',
        fsmTitle: 'Leader 生命周期与上下文纯度',
        frameTitle: '实时 CLI / 控制面帧',
        frameEmpty: '当前步骤未触发控制面帧',
        legendReq: '派发 / RPC',
        legendOk: '汇报 / 就绪',
        legendWarn: '审计 / Skill',
        legendBad: '偏航 / 打断',
        legendCross: '跨层 @id 直连',
        legendPipe: 'PTY / Loopback 总线',
        meterRoot: '根节点',
        meterSub: 'ui-leader',
        meterWorker: 'ui-worker',
      },
      zones: {
        shell: ['桌面端壳层 · ELECTRON', 'BaseWindow + xterm.js · 极简无干扰'],
        kernel: ['本地 NODE 24 内核 · 127.0.0.1', 'SQLite · node-pty · 零 Electron ABI 编译坑'],
        org: ['多层 Agent 组织树', '高层 Leader 保持上下文干净 · Worker 承接执行噪音'],
        ws: ['工作区与 CLI 生态', '同目录多任务 · 零冲突隔离'],
        corridorLeft: 'PTY stdin / stdout · 单调水位去重',
        corridorRight: 'studio CLI → Loopback HTTP + 节点令牌',
      },
      nodes: {
        human: ['人类指令', '可直达任意层级'],
        'tree-ui': ['IDE 风格组织树', '右键复制 ID · F2 重命名'],
        xterm: ['保活 xterm.js', '单实例 WebGL · 状态快照'],
        skill: ['/agent-studio Skill', '零启动注入 · 按需加载'],
        'alias-ui': ['全页设置', 'Cmd/Ctrl+, · 别名与快捷键'],
        rpc: ['Control HTTP / WS', '主令牌 + 节点令牌隔离'],
        svc: ['编排领域服务', '@id/@name · 自动升 Leader'],
        preset: ['Preset / Alias 解析', '模型 · 权限 · UUID 续接'],
        sql: ['SQLite + 任务隔离', 'studio.db · tasks/<id>'],
        pty: ['PTY 进程管理', 'node-pty · 竞态守卫'],
        writer: ['TUI 输入分发器', '就绪检测 · 原生组合键 · Esc'],
        peek: ['无头终端视口', '实时 TUI 画面 · 默认 60 行'],
        shim: ['studio CLI Shim', 'PATH + AGENT_STUDIO_*'],
        root: { title: 'root', sub: 'n-root01 · claude (auto)' },
        'sub-3d': { title: 'ui', sub: 'n-ui8a · claude (auto)' },
        'sub-pdf': { title: 'api', sub: 'n-api2 · claude (auto)' },
        'sub-ppt': { title: 'core', sub: 'n-cor9 · claude (auto)' },
        'w-3d': { title: 'ui-worker', sub: 'n-wui1 · codex' },
        'w-rev': { title: 'reviewer', sub: 'n-rev7 · my-codex' },
        'w-pdf': { title: 'api-worker', sub: 'n-wapi · codex' },
        'w-ppt': { title: 'core-worker', sub: 'n-wcor · codex' },
        'ws-dir': ['项目根目录隔离', '.agent-studio/tasks/v2-launch/'],
        'cli-box': ['内置与自定义 Alias', '无厂商锁定 · 继承参数'],
        ledger: ['消息与审计账本', 'append-only'],
      },
      fsm: {
        align: ['ALIGN', '对齐原始需求'],
        recruit: ['RECRUIT', '组建多层团队'],
        delegate: ['DELEGATE', '清晰拆解派发'],
        audit: ['AUDIT', '限长无污染抽查'],
        interrupt: ['CORRECT', '打断偏航纠偏'],
        synthesize: ['SYNTHESIZE', '精炼汇总上报'],
      },
      scenarios: {
        bootstrap: {
          name: '零注入建组',
          steps: [
            '在共享项目目录下新建任务 v2-launch：内核创建 .agent-studio/tasks/<id>/ 并自动写入 .gitignore (*)，不弄脏 git status。',
            '首个节点以 `worker` 身份纯净启动 PTY：零启动 prompt 注入，只注入 AGENT_STUDIO_* 环境变量并将 studio 加入 PATH。',
            '用户在终端输入 "/agent-studio 创建 ui、api、core 三个 leader 及各自 worker"，Agent 按需读取 Skill 理解调度协议。',
            '根节点通过节点令牌调用 loopback API：`studio recruit --name ui`（并同步建 api、core）；新节点均以 `worker` 启动，根节点因拥有子节点自动升级为 `leader`。',
            '根 Leader 使用 `--parent ui` 挂载子节点 `ui-worker`（及兄弟组）；凡挂载子节点的节点自动从 `worker` 升级为 `leader`。',
            '内核通过 WebSocket 广播 `nodes` 事件：Electron 左侧 IDE 组织树实时渲染三层架构，点击任意节点即刻对话。',
          ],
        },
        delegate: {
          name: '分层派发与隔离',
          steps: [
            '人类将完整架构文档交给根 `leader`。根 Leader 专注需求对齐与任务拆解，不亲自卷入冗长实现。',
            '根 Leader 将需求拆为三个独立模块简报，并行执行 `studio send @ui / @api / @core`。',
            'TUI Input Writer 等待各终端进入就绪态，以 bracketed paste + 串行回车精准投递消息，不串行不丢字。',
            '中层 Leader 对齐各自模块设计后，继续向各自 Worker 下发具体编码任务，三条线互不阻塞。',
            'Worker 承接海量代码读写、编译日志与试错（上下文升至 72%），而顶层 Leader 上下文始终保持在 16% 极度干净。',
          ],
        },
        audit: {
          name: '抽查与打断纠偏',
          steps: [
            '持续编码后 `ui-worker` 上下文膨胀至 84%，开始忘记原始约束，偏航去重构无关模块。',
            'ui-leader 调用 `studio status children` 发现耗时异常，主动启动抽查，无需等 Worker 自报。',
            'ui-leader 执行 `studio peek @ui-worker --lines 40`：无头终端只返回 40 行实时画面，Leader 上下文几乎零增长（+2%）。',
            '确认偏航后，ui-leader 立即发出 `studio interrupt @ui-worker --message "停止重构，按文档先交付主布局"`。',
            'TUI Input Writer 按 CLI 原生能力 steer 或打断当前回合（如 Kimi/Qwen Code 用 Ctrl+S/Enter 注入，其余用 Esc 或双击 Esc），随即粘贴纠偏指令并提交。',
            'ui-worker 立刻回到正确轨道继续推进，中层与顶层 Leader 仍保持高度对齐。',
          ],
        },
        review: {
          name: '独立审查与汇报',
          steps: [
            'ui-worker 完工后运行 `studio report "Done: ... | Verified: pnpm test"`，结构化摘要默认向上汇报给直属父节点 `ui`。',
            '人类或根 Leader 指示 `@ui` 招聘一名独立 Reviewer，使用更强模型审查代码变更。',
            'ui-leader 执行 `studio recruit --name reviewer --parent @ui --preset my-codex --model gpt-5.2-codex --mode full-access`。',
            'Preset 解析器从基础 `codex` 继承权限参数、模型参数与 UUID 捕获规则，拉起全新干净上下文的 `reviewer`。',
            'Reviewer 以 18% 干净上下文审查 diff，将两个边界问题精炼汇报给 `ui-leader`。',
            'ui-leader 收口修复并向根 Leader 汇报，同时执行 `studio report --user` 将里程碑 Markdown 卡片直接推到右侧「关键汇报」栏。',
          ],
        },
        cross: {
          name: '跨层直连与自定义 Alias',
          steps: [
            '需要自定义包装命令（如 wrapper codex）？按 `Cmd/Ctrl+,` 打开全页设置（或用 CLI）注册 Alias，通过 `base_preset_id` 自动继承原生 CLI 全部能力。',
            '在组织树右键任意节点可复制不可变 Node ID（如 `n-wui1`），或选择「接力」将上下文交给另一家 CLI 继续。',
            '默认仅与直属上下级沟通；需要急调时，根 Leader 可直接 `studio send @n-wui1 "..."` 跨层直达任意孙节点。',
            '编排服务将跨层消息直接投递进 `ui-worker` 终端，并在信封内附带 `studio send n-root01` 直回提示。',
            '选中节点、发送消息或点击「重启」即可按需唤醒并按捕获的 Session ID 恢复会话；启动恢复会对中断节点精准续跑 `continue`，单调水位确保新输出不丢失。',
          ],
        },
      },
    },
  }

  /* ================= Exact Geometry (1240 × 868) ================= */
  const ZONES = [
    { id: 'shell', x: 24, y: 16, w: 1192, h: 92, cls: 'z-shell', tx: 42, ty: 38 },
    { id: 'kernel', x: 24, y: 134, w: 1192, h: 222, cls: 'z-kernel', tx: 42, ty: 156 },
    { id: 'org', x: 24, y: 392, w: 826, h: 460, cls: 'z-org', tx: 42, ty: 414 },
    { id: 'ws', x: 870, y: 392, w: 346, h: 460, cls: 'z-ws', tx: 888, ty: 414 },
  ]

  const NODES = {
    human: { x: 48, y: 48, w: 192, h: 48, k: 'pill' },
    'tree-ui': { x: 272, y: 48, w: 204, h: 48, k: 'box' },
    xterm: { x: 508, y: 48, w: 212, h: 48, k: 'box' },
    skill: { x: 752, y: 48, w: 212, h: 48, k: 'box' },
    'alias-ui': { x: 996, y: 48, w: 196, h: 48, k: 'box' },

    rpc: { x: 48, y: 168, w: 246, h: 58, z: 'k' },
    svc: { x: 334, y: 168, w: 256, h: 58, z: 'k' },
    preset: { x: 630, y: 168, w: 256, h: 58, z: 'k' },
    sql: { x: 926, y: 168, w: 266, h: 58, z: 'k' },

    pty: { x: 48, y: 262, w: 312, h: 76, z: 'k', k: 'pty' },
    writer: { x: 396, y: 262, w: 258, h: 76, z: 'k' },
    peek: { x: 690, y: 262, w: 236, h: 76, z: 'k' },
    shim: { x: 962, y: 262, w: 230, h: 76, z: 'k' },

    root: { x: 288, y: 432, w: 296, h: 84, z: 'o', k: 'agent', role: 'leader' },
    'sub-3d': { x: 52, y: 572, w: 236, h: 84, z: 'o', k: 'agent', role: 'leader' },
    'sub-pdf': { x: 318, y: 572, w: 236, h: 84, z: 'o', k: 'agent', role: 'leader' },
    'sub-ppt': { x: 584, y: 572, w: 236, h: 84, z: 'o', k: 'agent', role: 'leader' },
    'w-3d': { x: 52, y: 726, w: 176, h: 98, z: 'o', k: 'agent', role: 'worker' },
    'w-rev': { x: 246, y: 726, w: 176, h: 98, z: 'o', k: 'agent', role: 'worker' },
    'w-pdf': { x: 440, y: 726, w: 176, h: 98, z: 'o', k: 'agent', role: 'worker' },
    'w-ppt': { x: 634, y: 726, w: 186, h: 98, z: 'o', k: 'agent', role: 'worker' },

    'ws-dir': { x: 892, y: 432, w: 302, h: 104, z: 'w', k: 'wsdir' },
    'cli-box': { x: 892, y: 560, w: 302, h: 136, z: 'w', k: 'clibox' },
    ledger: { x: 892, y: 726, w: 302, h: 98, z: 'w', k: 'ledger' },
  }

  /* Exact orthogonal Manhattan routes */
  const R = {
    'human-xterm': [[144, 96], [144, 121], [614, 121], [614, 96]],
    'human-rpc': [[144, 96], [144, 168]],
    'tree-rpc': [[374, 96], [374, 121], [171, 121], [171, 168]],
    'xterm-rpc': [[614, 96], [614, 121], [171, 121], [171, 168]],
    'skill-root': [[858, 96], [858, 121], [614, 121], [614, 96]],
    'alias-preset': [[1094, 96], [1094, 121], [758, 121], [758, 168]],

    'rpc-svc': [[294, 197], [334, 197]],
    'svc-preset': [[590, 197], [630, 197]],
    'preset-sql': [[886, 197], [926, 197]],
    'svc-pty': [[410, 226], [410, 244], [204, 244], [204, 262]],
    'svc-writer': [[525, 226], [525, 262]],
    'svc-peek': [[556, 226], [556, 244], [808, 244], [808, 262]],
    'pty-writer': [[360, 300], [396, 300]],
    'writer-peek': [[654, 300], [690, 300]],
    'shim-rpc': [[1077, 262], [1077, 244], [171, 244], [171, 226]],

    'pty-bus': [[204, 338], [204, 380], [436, 380], [436, 432]],
    'writer-root': [[525, 338], [525, 380], [436, 380], [436, 432]],
    'peek-bus': [[808, 338], [808, 380], [436, 380], [436, 432]],
    'root-shim': [[584, 456], [860, 456], [860, 380], [1077, 380], [1077, 338]],
    'sub3d-shim': [[288, 614], [303, 614], [303, 544], [860, 544], [860, 380], [1077, 380], [1077, 338]],
    'w3d-shim': [[140, 726], [140, 692], [860, 692], [860, 380], [1077, 380], [1077, 338]],

    'root-3d': [[436, 516], [436, 544], [170, 544], [170, 572]],
    'root-pdf': [[436, 516], [436, 572]],
    'root-ppt': [[436, 516], [436, 544], [702, 544], [702, 572]],

    '3d-w3d': [[170, 656], [170, 692], [140, 692], [140, 726]],
    '3d-rev': [[170, 656], [170, 692], [334, 692], [334, 726]],
    'pdf-wpdf': [[436, 656], [436, 692], [528, 692], [528, 726]],
    'ppt-wppt': [[702, 656], [702, 692], [727, 692], [727, 726]],

    'cross-root-w3d': [[288, 474], [38, 474], [38, 775], [52, 775]],
    'sql-ws': [[1059, 226], [1059, 244], [1204, 244], [1204, 484], [1194, 484]],
    'preset-cli': [[758, 226], [758, 244], [944, 244], [944, 374], [860, 374], [860, 628], [892, 628]],
    'svc-ledger': [[462, 226], [462, 244], [860, 244], [860, 775], [892, 775]],
  }

  const C = (routeStr, c = 'req', tag = '', d = 0) => ({ r: routeStr.split(' '), c, tag, d })
  const F = (dir, rows) => ({ dir, rows })

  const SC_META = {
    bootstrap: {
      init: {
        ghosts: ['sub-3d', 'sub-pdf', 'sub-ppt', 'w-3d', 'w-rev', 'w-pdf', 'w-ppt'],
        roles: { root: 'worker', 'sub-3d': 'worker', 'sub-pdf': 'worker', 'sub-ppt': 'worker' },
        ctx: { root: 4, 'sub-3d': 0, 'sub-pdf': 0, 'sub-ppt': 0, 'w-3d': 0, 'w-rev': 0, 'w-pdf': 0, 'w-ppt': 0 },
        fsm: 'align',
      },
      steps: [
        {
          ch: [C('human-rpc rpc-svc svc-preset preset-sql sql-ws', 'req', 'task.create')],
          hl: ['ws-dir'],
          chip: [['ws-dir', '.gitignore = * ✓', 'ok']],
          log: 'task',
          fsm: 'align',
          fr: F('ui → kernel', [
            ['rpc', 'POST /rpc/task.create'],
            ['project', 'acme-app (~/Projects/acme-app)'],
            ['task_dir', '.agent-studio/tasks/v2-launch/'],
            ['gitignore', '* (auto-created, git clean)'],
          ]),
        },
        {
          ch: [C('svc-pty pty-bus', 'ok', 'spawn PTY')],
          hl: ['pty', 'shim', 'root'],
          chip: [['root', '0 prompt inject', 'ok']],
          ctx: { root: 6 },
          fsm: 'align',
          fr: F('kernel → pty', [
            ['cmd', 'claude --permission-mode acceptEdits'],
            ['env', 'AGENT_STUDIO_NODE_ID=n-root01'],
            ['PATH', '~/.agent-studio/bin:$PATH'],
            ['role', 'worker (auto-promotes on first child)'],
            ['injection', 'none (skill loaded on demand)'],
          ]),
        },
        {
          ch: [C('human-xterm', 'warn', '/agent-studio'), C('skill-root', 'warn', 'SKILL.md', 320)],
          hl: ['human', 'xterm', 'skill', 'root'],
          ctx: { root: 11 },
          fsm: 'align',
          fr: F('human → root', [
            ['prompt', '/agent-studio Create ui, api, core leaders'],
            ['skill', '~/.agents/skills/agent-studio/SKILL.md'],
            ['root_ctx', '11% (clean alignment)'],
          ]),
        },
        {
          ch: [C('root-shim shim-rpc rpc-svc', 'req', 'recruit ×3'), C('root-3d', 'ok', 'ui', 620), C('root-pdf', 'ok', 'api', 620), C('root-ppt', 'ok', 'core', 620)],
          unghost: ['sub-3d', 'sub-pdf', 'sub-ppt'],
          roles: { root: 'leader', 'sub-3d': 'worker', 'sub-pdf': 'worker', 'sub-ppt': 'worker' },
          chip: [['root', 'auto leader ✓', 'ok']],
          ctx: { root: 12, 'sub-3d': 8, 'sub-pdf': 8, 'sub-ppt': 8 },
          log: 'recruit',
          fsm: 'recruit',
          fr: F('cli → kernel', [
            ['cmd', 'studio recruit --name ui --preset claude --mode auto'],
            ['auth', 'Bearer <n-root01-token>'],
            ['result', 'id=n-ui8a role=worker status=idle'],
            ['promote', 'n-root01.role = leader (automatic)'],
          ]),
        },
        {
          ch: [C('root-shim shim-rpc rpc-svc', 'req', '--parent ui'), C('3d-w3d', 'ok', 'ui-worker', 580), C('pdf-wpdf', 'ok', 'api-worker', 580), C('ppt-wppt', 'ok', 'core-worker', 580)],
          unghost: ['w-3d', 'w-pdf', 'w-ppt'],
          roles: { root: 'leader', 'sub-3d': 'leader', 'sub-pdf': 'leader', 'sub-ppt': 'leader' },
          chip: [['sub-3d', 'auto leader ✓', 'ok']],
          ctx: { root: 13, 'sub-3d': 10, 'sub-pdf': 10, 'sub-ppt': 10, 'w-3d': 9, 'w-pdf': 9, 'w-ppt': 9 },
          log: 'recruit',
          fsm: 'recruit',
          fr: F('cli → kernel', [
            ['cmd', 'studio recruit --name ui-worker --parent ui --preset codex --mode full-access'],
            ['promote', 'n-ui8a.role = leader (automatic)'],
            ['tree', 'leader → {ui, api, core} → 3 workers'],
          ]),
        },
        {
          ch: [C('!tree-rpc', 'ok', 'WS nodes')],
          hl: ['rpc', 'tree-ui', 'root', 'sub-3d', 'sub-pdf', 'sub-ppt', 'w-3d', 'w-pdf', 'w-ppt'],
          chip: [['tree-ui', '7 nodes live', 'ok']],
          fsm: 'recruit',
          fr: F('kernel → ui', [
            ['event', 'ws://127.0.0.1:<port>/ws  { type: "nodes" }'],
            ['sidebar', 'IDE folder tree · single-line · 0 clutter'],
            ['actions', 'Click any node to open live xterm'],
          ]),
        },
      ],
    },
    delegate: {
      init: {
        ghosts: ['w-rev'],
        roles: { root: 'leader', 'sub-3d': 'leader', 'sub-pdf': 'leader', 'sub-ppt': 'leader' },
        ctx: { root: 12, 'sub-3d': 12, 'sub-pdf': 11, 'sub-ppt': 11, 'w-3d': 10, 'w-rev': 0, 'w-pdf': 10, 'w-ppt': 10 },
        fsm: 'align',
      },
      steps: [
        {
          ch: [C('human-xterm xterm-rpc rpc-svc svc-writer writer-root', 'req', 'spec')],
          hl: ['human', 'root'],
          ctx: { root: 15 },
          fsm: 'align',
          fr: F('human → leader', [
            ['goal', 'Ship v2 launch across ui, api, and core in parallel'],
            ['root_role', 'Mission control & alignment only'],
            ['root_ctx', '15% (no source files read)'],
          ]),
        },
        {
          ch: [C('root-shim shim-rpc rpc-svc', 'req', 'send ×3'), C('root-3d', 'req', '@ui', 540), C('root-pdf', 'req', '@api', 540), C('root-ppt', 'req', '@core', 540)],
          ctx: { root: 16, 'sub-3d': 19, 'sub-pdf': 18, 'sub-ppt': 18 },
          log: 'send',
          fsm: 'delegate',
          fr: F('root → sub-leaders', [
            ['cmd', 'studio send @ui "Own checkout UI spec & delegate layout"'],
            ['fanout', '3 independent workstreams (non-blocking)'],
            ['envelope', '<studio-message from="leader" kind="send">'],
          ]),
        },
        {
          ch: [C('svc-writer writer-root', 'ok', 'bracketed paste')],
          hl: ['writer', 'pty', 'sub-3d', 'sub-pdf', 'sub-ppt'],
          chip: [['writer', 'prompt ready ✓', 'ok']],
          fsm: 'delegate',
          fr: F('kernel → pty', [
            ['wait', 'isPromptReady() matched TUI prompt'],
            ['paste', '\\x1b[200~ ... \\x1b[201~ + serialized \\r'],
            ['offset', 'totalChars monotonic (no drop on 256KB wrap)'],
          ]),
        },
        {
          ch: [C('3d-w3d', 'req', 'task'), C('pdf-wpdf', 'req', 'task'), C('ppt-wppt', 'req', 'task')],
          ctx: { root: 16, 'sub-3d': 21, 'sub-pdf': 20, 'sub-ppt': 19, 'w-3d': 32, 'w-pdf': 29, 'w-ppt': 27 },
          log: 'send',
          fsm: 'delegate',
          fr: F('leaders → workers', [
            ['ui → ui-worker', 'Implement responsive checkout layout + tests'],
            ['api → api-worker', 'Add idempotent billing endpoints + OpenAPI'],
            ['core → core-worker', 'Migrate event queue to SQLite WAL mode'],
          ]),
        },
        {
          ch: [C('svc-ledger', 'ok', 'isolated logs')],
          hl: ['root', 'sub-3d', 'w-3d', 'w-pdf', 'w-ppt', 'ws-dir'],
          chip: [['root', '16% clean', 'ok'], ['w-3d', '72% heavy work', 'warn']],
          ctx: { root: 16, 'sub-3d': 21, 'sub-pdf': 20, 'sub-ppt': 19, 'w-3d': 72, 'w-pdf': 65, 'w-ppt': 58 },
          fsm: 'delegate',
          fr: F('context isolation', [
            ['root_leader', '16% · holds original spec & goals'],
            ['sub_leaders', '19–21% · hold module specs'],
            ['workers', '58–72% · absorb build errors, diffs, retries'],
          ]),
        },
      ],
    },
    audit: {
      init: {
        ghosts: ['w-rev'],
        roles: { root: 'leader', 'sub-3d': 'leader', 'sub-pdf': 'leader', 'sub-ppt': 'leader' },
        ctx: { root: 15, 'sub-3d': 21, 'sub-pdf': 20, 'sub-ppt': 19, 'w-3d': 76, 'w-rev': 0, 'w-pdf': 64, 'w-ppt': 58 },
        fsm: 'delegate',
      },
      steps: [
        {
          pulse: ['w-3d'],
          hl: ['w-3d'],
          chip: [['w-3d', '84% · off-spec drift', 'bad']],
          ctx: { 'w-3d': 84 },
          fsm: 'audit',
          fr: F('drift detected', [
            ['node', 'ui-worker (n-wui1)'],
            ['context', '84% polluted by stack traces & trial edits'],
            ['symptom', 'Started refactoring unrelated CSS theme tokens'],
          ]),
        },
        {
          ch: [C('sub3d-shim shim-rpc rpc-svc', 'warn', 'status children')],
          hl: ['sub-3d', 'svc', 'w-3d'],
          fsm: 'audit',
          fr: F('ui-leader → kernel', [
            ['cmd', 'studio status children --json'],
            ['ui-worker', 'status=running · active 6m · unread=0'],
            ['action', 'Spot-check recent terminal tail with peek'],
          ]),
        },
        {
          ch: [C('svc-peek !svc-peek', 'warn', 'peek 40L screen'), C('!3d-w3d', 'warn', 'headless xterm', 260)],
          hl: ['sub-3d', 'peek', 'w-3d'],
          chip: [['peek', '40-line slice ✓', 'warn'], ['sub-3d', '23% (+2% only)', 'ok']],
          ctx: { 'sub-3d': 23 },
          log: 'peek',
          fsm: 'audit',
          fr: F('kernel → ui-leader', [
            ['cmd', 'studio peek @ui-worker --lines 40'],
            ['viewport', 'extractHeadlessLines()'],
            ['budget', 'Bounded 40-line viewport → leader context stays clean'],
          ]),
        },
        {
          ch: [C('sub3d-shim shim-rpc rpc-svc svc-writer', 'bad', 'interrupt')],
          hl: ['sub-3d', 'svc', 'writer', 'w-3d'],
          log: 'interrupt',
          fsm: 'interrupt',
          fr: F('ui-leader → kernel', [
            ['cmd', 'studio interrupt @ui-worker --message "Revert CSS edits; finish checkout layout per spec"'],
            ['signal', 'Esc (\\x1b) queued in NodeInputWriter'],
          ]),
        },
        {
          ch: [C('writer-root root-3d 3d-w3d', 'bad', 'Esc + redirect')],
          hl: ['writer', 'w-3d'],
          chip: [['w-3d', 'interrupted · realigned', 'ok']],
          ctx: { 'w-3d': 62 },
          fsm: 'interrupt',
          fr: F('kernel → ui-worker', [
            ['step_1', 'Write \\x1b to halt drifting generation'],
            ['step_2', 'Wait for prompt-ready marker'],
            ['step_3', 'Deliver concise corrective brief'],
          ]),
        },
        {
          ch: [C('!3d-w3d', 'ok', 'back on spec')],
          hl: ['root', 'sub-3d', 'w-3d'],
          chip: [['root', '15% untouched', 'ok']],
          fsm: 'delegate',
          fr: F('alignment preserved', [
            ['root_leader', '15% · never touched or distracted'],
            ['ui_leader', '23% · caught & fixed drift in 1 turn'],
            ['ui_worker', 'Back on checkout layout per spec'],
          ]),
        },
      ],
    },
    review: {
      init: {
        ghosts: ['w-rev'],
        roles: { root: 'leader', 'sub-3d': 'leader', 'sub-pdf': 'leader', 'sub-ppt': 'leader' },
        ctx: { root: 15, 'sub-3d': 23, 'sub-pdf': 20, 'sub-ppt': 19, 'w-3d': 68, 'w-rev': 0, 'w-pdf': 62, 'w-ppt': 55 },
        fsm: 'delegate',
      },
      steps: [
        {
          ch: [C('!3d-w3d', 'ok', 'studio report'), C('w3d-shim shim-rpc rpc-svc', 'ok', 'report', 200)],
          hl: ['w-3d', 'sub-3d'],
          ctx: { 'sub-3d': 26 },
          log: 'report',
          fsm: 'synthesize',
          fr: F('ui-worker → ui', [
            ['cmd', 'studio report "Done: checkout UI | Verified: 14 tests pass"'],
            ['target', 'parent (n-ui8a) — structured summary only'],
          ]),
        },
        {
          ch: [C('human-xterm', 'warn', '@ui hire reviewer'), C('root-3d', 'req', 'hire reviewer', 320)],
          hl: ['human', 'root', 'sub-3d'],
          fsm: 'recruit',
          fr: F('human → @ui', [
            ['prompt', '/agent-studio Ask @ui to recruit a reviewer with my-codex'],
            ['model', 'stronger review model selected on demand'],
          ]),
        },
        {
          ch: [C('sub3d-shim shim-rpc rpc-svc svc-preset', 'req', 'recruit reviewer')],
          hl: ['sub-3d', 'svc', 'preset'],
          log: 'recruit',
          fsm: 'recruit',
          fr: F('ui → kernel', [
            ['cmd', 'studio recruit --name reviewer --parent @ui --preset my-codex --model gpt-5.2-codex --mode full-access'],
            ['brief', 'Review UI diff against spec; report bugs concisely'],
          ]),
        },
        {
          ch: [C('preset-cli', 'warn', 'inherit codex'), C('3d-rev', 'ok', 'spawn reviewer', 460)],
          unghost: ['w-rev'],
          hl: ['preset', 'cli-box', 'sub-3d', 'w-rev'],
          chip: [['w-rev', 'fresh 18% ctx', 'ok']],
          ctx: { 'w-rev': 18 },
          fsm: 'audit',
          fr: F('preset resolver', [
            ['alias', 'my-codex (base_preset_id: "codex")'],
            ['args', '--dangerously-bypass-approvals-and-sandbox --model gpt-5.2-codex'],
            ['context', 'Fresh reviewer — zero author bias'],
          ]),
        },
        {
          ch: [C('!3d-rev', 'ok', '2 findings')],
          hl: ['w-rev', 'sub-3d'],
          ctx: { 'w-rev': 34, 'sub-3d': 29 },
          log: 'report',
          fsm: 'audit',
          fr: F('reviewer → ui', [
            ['cmd', 'studio report "2 findings: fix keyboard focus trap; guard empty cart"'],
            ['noise', 'Raw diffs stayed inside reviewer PTY'],
          ]),
        },
        {
          ch: [C('!root-3d', 'ok', 'UI shipped ✓'), C('!human-xterm', 'ok', 'summary', 520)],
          hl: ['sub-3d', 'root', 'human'],
          chip: [['root', '19% clean ✓', 'ok']],
          ctx: { root: 19 },
          log: 'report',
          fsm: 'synthesize',
          fr: F('leader → Key Reports', [
            ['cmd', 'studio report --user --title "Checkout UI shipped" "Merged · 2 review fixes verified · 16/16 tests pass"'],
            ['root_ctx', '19% total — milestone card lands in Key Reports, not scrollback'],
          ]),
        },
      ],
    },
    cross: {
      init: {
        ghosts: [],
        roles: { root: 'leader', 'sub-3d': 'leader', 'sub-pdf': 'leader', 'sub-ppt': 'leader' },
        ctx: { root: 18, 'sub-3d': 24, 'sub-pdf': 20, 'sub-ppt': 19, 'w-3d': 48, 'w-rev': 22, 'w-pdf': 42, 'w-ppt': 36 },
        fsm: 'align',
      },
      steps: [
        {
          ch: [C('alias-preset preset-sql', 'warn', 'preset.upsert'), C('preset-cli', 'warn', 'my-codex*', 380)],
          hl: ['alias-ui', 'preset', 'sql', 'cli-box'],
          chip: [['cli-box', 'inherits codex ✓', 'ok']],
          fsm: 'recruit',
          fr: F('alias inheritance', [
            ['open', 'Cmd/Ctrl+, → Full-page Settings (agents keep running)'],
            ['alias_id', 'my-codex'],
            ['command', 'my-wrapper codex'],
            ['inherits', 'base_preset_id = codex (auto/full-access, --model, UUID resume)'],
          ]),
        },
        {
          hl: ['tree-ui', 'w-3d'],
          pulse: ['tree-ui'],
          chip: [['tree-ui', 'Copied n-wui1', 'cross'], ['w-3d', 'id: n-wui1', 'cross']],
          fsm: 'align',
          fr: F('desktop right-click', [
            ['menu', 'Recruit · Rename · Node Settings · Handoff · Copy @mention · Copy Node/Session ID · Restart · Delete'],
            ['immutable', 'Node ID (n-wui1) stays valid even after inline F2 rename'],
          ]),
        },
        {
          ch: [C('root-shim shim-rpc rpc-svc', 'cross', 'send @n-wui1')],
          hl: ['root', 'shim', 'rpc', 'svc'],
          log: 'cross',
          fsm: 'delegate',
          fr: F('leader → kernel', [
            ['cmd', 'studio send @n-wui1 "Hotfix: pin icon scale before release"'],
            ['topology', 'Default parent↔child · cross-level allowed by @id/@name'],
          ]),
        },
        {
          ch: [C('cross-root-w3d', 'cross', '@n-wui1 direct')],
          hl: ['root', 'w-3d'],
          chip: [['w-3d', 'Reply: send n-root01', 'cross']],
          fsm: 'delegate',
          fr: F('envelope → ui-worker', [
            ['from', 'leader (n-root01)'],
            ['hint', 'Reply: studio send n-root01 "..."'],
            ['bypass', 'Direct delivery without waking intermediate ui-leader'],
          ]),
        },
        {
          ch: [C('tree-rpc rpc-svc svc-pty pty-bus', 'ok', 'node.restart'), C('!xterm-rpc', 'ok', 'monotonic offset', 560)],
          hl: ['tree-ui', 'pty', 'xterm', 'w-3d'],
          chip: [['pty', 'UUID resume ✓', 'ok'], ['xterm', '0 dropped bytes', 'ok']],
          log: 'restart',
          fsm: 'synthesize',
          fr: F('restart & resume', [
            ['resume', 'On-demand wake (select, message, or Restart) resumes captured session IDs; startup recovery sends continue to interrupted nodes'],
            ['handoff', 'studio handoff --preset codex → handoff.md + fresh CLI session'],
            ['watermark', 'PtyManager.offsets monotonic → xterm never drops new output'],
          ]),
        },
      ],
    },
  }

  const ORDER = ['bootstrap', 'delegate', 'audit', 'review', 'cross']

  const LOG_TONE = {
    task: 'n',
    recruit: 'req',
    send: 'req',
    peek: 'warn',
    interrupt: 'bad',
    report: 'ok',
    cross: 'cross',
    restart: 'ok',
  }

  function mountAgentStudioWorkflow(container, opts = {}) {
    const rootEl = typeof container === 'string' ? document.querySelector(container) : container
    if (!rootEl) throw new Error('Workflow mount container not found')

    let lang = opts.lang || (navigator.language && navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en')
    let theme = opts.theme || 'light'
    const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)

    rootEl.innerHTML = `
      <div class="as-wf" data-wf-theme="${theme}">
        <div class="as-wf-bar">
          <div class="as-wf-tabs" role="tablist"></div>
          <div class="as-wf-ctrl">
            <button class="as-wf-ib" data-act="prev" type="button"><svg viewBox="0 0 16 16"><path d="M3 2h2v12H3zM14 2v12L6 8z"/></svg></button>
            <button class="as-wf-ib" data-act="play" type="button"><svg viewBox="0 0 16 16"><path class="as-wf-playico" d="M4 2h3v12H4zM9 2h3v12H9z"/></svg></button>
            <button class="as-wf-ib" data-act="next" type="button"><svg viewBox="0 0 16 16"><path d="M11 2h2v12h-2zM2 2v12l8-6z"/></svg></button>
            <div class="as-wf-seg" data-role="speed" role="group">
              <button type="button" data-s="0.5" aria-pressed="false">0.5×</button>
              <button type="button" data-s="1" aria-pressed="true">1×</button>
              <button type="button" data-s="2" aria-pressed="false">2×</button>
            </div>
            <div class="as-wf-seg" data-role="lang" role="group" aria-label="Language">
              <button type="button" data-l="en" aria-pressed="${lang === 'en'}">EN</button>
              <button type="button" data-l="zh" aria-pressed="${lang === 'zh'}">中文</button>
            </div>
          </div>
          <div class="as-wf-ticker" aria-live="polite">
            <span class="as-wf-stepno">01 / 06</span>
            <span class="as-wf-cap"></span>
          </div>
          <div class="as-wf-dots"></div>
        </div>

        <div class="as-wf-grid">
          <div class="as-wf-canvas">
            <svg class="as-wf-svg" viewBox="0 0 1240 868" role="img" aria-label="Agent Studio interactive workflow architecture"></svg>
          </div>
          <aside class="as-wf-side">
            <figure class="as-wf-card">
              <figcaption><span class="as-wf-fsm-title"></span><span class="as-wf-pill as-wf-phase">ALIGN</span></figcaption>
              <svg class="as-wf-fsm" viewBox="0 0 320 218" role="img" aria-label="Leader orchestration lifecycle"></svg>
              <div class="as-wf-meters">
                <div class="as-wf-meter-row">
                  <span class="as-wf-meter-label" data-m-lbl="root"></span>
                  <div class="as-wf-meter-track"><div class="as-wf-meter-fill" data-m-bar="root" style="width:12%"></div></div>
                  <span class="as-wf-meter-val" data-m-val="root">12%</span>
                </div>
                <div class="as-wf-meter-row">
                  <span class="as-wf-meter-label" data-m-lbl="sub"></span>
                  <div class="as-wf-meter-track"><div class="as-wf-meter-fill" data-m-bar="sub" style="width:18%"></div></div>
                  <span class="as-wf-meter-val" data-m-val="sub">18%</span>
                </div>
                <div class="as-wf-meter-row">
                  <span class="as-wf-meter-label" data-m-lbl="worker"></span>
                  <div class="as-wf-meter-track"><div class="as-wf-meter-fill" data-m-bar="worker" style="width:24%"></div></div>
                  <span class="as-wf-meter-val" data-m-val="worker">24%</span>
                </div>
              </div>
            </figure>
            <figure class="as-wf-card">
              <figcaption><span class="as-wf-frame-title"></span><span class="as-wf-pill as-wf-frdir">—</span></figcaption>
              <dl class="as-wf-frame"></dl>
            </figure>
            <div class="as-wf-legend">
              <span><i style="background:var(--wf-kernel)"></i><em data-lg="req" style="font-style:normal"></em></span>
              <span><i style="background:var(--wf-ok)"></i><em data-lg="ok" style="font-style:normal"></em></span>
              <span><i style="background:var(--wf-warn)"></i><em data-lg="warn" style="font-style:normal"></em></span>
              <span><i style="background:var(--wf-bad)"></i><em data-lg="bad" style="font-style:normal"></em></span>
              <span><i style="background:var(--wf-cross)"></i><em data-lg="cross" style="font-style:normal"></em></span>
              <span><i class="pipe"></i><em data-lg="pipe" style="font-style:normal"></em></span>
            </div>
          </aside>
        </div>
      </div>
    `

    const wrap = rootEl.querySelector('.as-wf')
    const svg = wrap.querySelector('.as-wf-svg')
    const fsmSvg = wrap.querySelector('.as-wf-fsm')
    const tabsEl = wrap.querySelector('.as-wf-tabs')
    const dotsEl = wrap.querySelector('.as-wf-dots')
    const stepNoEl = wrap.querySelector('.as-wf-stepno')
    const capEl = wrap.querySelector('.as-wf-cap')
    const playBtn = wrap.querySelector('[data-act="play"]')
    const playIco = wrap.querySelector('.as-wf-playico')
    const prevBtn = wrap.querySelector('[data-act="prev"]')
    const nextBtn = wrap.querySelector('[data-act="next"]')
    const phaseEl = wrap.querySelector('.as-wf-phase')
    const frDirEl = wrap.querySelector('.as-wf-frdir')
    const frameEl = wrap.querySelector('.as-wf-frame')

    const clipId = `as-wf-clip-${Math.random().toString(36).slice(2, 8)}`
    const arrowId = `as-wf-fa-${Math.random().toString(36).slice(2, 8)}`

    /* ---------- Build Static SVG Layers ---------- */
    const defs = mk('defs', null, svg)
    const cp = mk('clipPath', { id: clipId }, defs)
    mk('rect', { x: 900, y: 766, width: 286, height: 46 }, cp)

    const L = {}
    ;['zones', 'edges', 'pipes', 'nodes', 'overlay', 'packets'].forEach((name) => {
      L[name] = mk('g', { class: `L-${name}` }, svg)
    })

    const zoneTextEls = {}
    ZONES.forEach((z) => {
      const g = mk('g', { class: `zone ${z.cls}` }, L.zones)
      mk('rect', { x: z.x, y: z.y, width: z.w, height: z.h, rx: 14 }, g)
      const t = mk('text', { x: z.tx, y: z.ty }, g)
      const a = mk('tspan', { class: 'zt' }, t)
      const b = mk('tspan', { class: 'zs', dx: 10 }, t)
      zoneTextEls[z.id] = { a, b }
    })

    const corridorLeftTxt = tx(L.zones, 42, 368, '', 'el')
    const corridorRightTxt = tx(L.zones, 1194, 368, '', 'el', 'end')

    const pathD = (pts) => `M${pts.map((p) => `${p[0]} ${p[1]}`).join(' L')}`
    const RE = {}
    Object.keys(R).forEach((id) => {
      if (id === 'pty-bus' || id === 'root-shim') return
      const dashed = id === 'cross-root-w3d' || id === 'preset-cli' || id === 'svc-ledger'
      RE[id] = [mk('path', { d: pathD(R[id]), class: dashed ? 'edge dash' : 'edge' }, L.edges)]
    })

    const PIPE = {}
    ;['pty-bus', 'root-shim'].forEach((id) => {
      const g = mk('g', { class: 'pipe' }, L.pipes)
      const d = pathD(R[id])
      mk('path', { d, class: 'pb' }, g)
      mk('path', { d, class: 'pf' }, g)
      PIPE[id] = g
      RE[id] = []
    })

    const N = {}
    let cellsG
    const agentRefs = {}
    const nodeLabels = {}

    for (const id in NODES) {
      const n = NODES[id]
      const k = n.k || 'box'
      const g = mk('g', { class: `node k-${k}${n.z ? ` z-${n.z}` : ''}` }, L.nodes)
      N[id] = Object.assign({ id, g }, n)

      if (k === 'pty') {
        mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10 }, g)
        mk('circle', { class: 'trk', cx: 76, cy: 290, r: 15 }, g)
        const sp = mk('g', { class: 'spin' }, g)
        mk('path', { d: 'M76 275 A15 15 0 1 1 63 282.5' }, sp)
        mk('polygon', { points: '65.5,278.5 60.2,281 65.8,284.4' }, sp)
        mk('circle', { class: 'core', cx: 76, cy: 290, r: 3 }, g)
        const titleEl = tx(g, 102, 286, '', 'nt')
        const subEl = tx(g, 102, 304, '', 'ns')
        const pill = mk('g', { class: 'role-pill role-leader' }, g)
        mk('rect', { x: 102, y: 312, width: 170, height: 18, rx: 9 }, pill)
        tx(pill, 187, 324, 'offsets: monotonic · alive', '')
        nodeLabels[id] = { titleEl, subEl }
        continue
      }

      if (k === 'agent') {
        mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10 }, g)
        const titleEl = tx(g, n.x + 12, n.y + 22, '', 'nt')
        const roleG = mk('g', { class: `role-pill role-${n.role}` }, g)
        const rw = 52
        mk('rect', { x: n.x + n.w - rw - 10, y: n.y + 10, width: rw, height: 17, rx: 8.5 }, roleG)
        const roleTxt = tx(roleG, n.x + n.w - rw / 2 - 10, n.y + 21.5, n.role.toUpperCase())
        const subEl = tx(g, n.x + 12, n.y + 40, '', 'nm')

        const barY = n.y + n.h - 22
        const barW = n.w - 60
        mk('rect', { class: 'ctx-trk', x: n.x + 12, y: barY, width: barW, height: 8, rx: 4 }, g)
        const barFill = mk('rect', { class: 'ctx-fill', x: n.x + 12, y: barY, width: 8, height: 8, rx: 4 }, g)
        const pctTxt = tx(g, n.x + n.w - 12, barY + 7.5, '0%', 'ctx-pct')
        agentRefs[id] = { roleG, roleTxt, barFill, barW, pctTxt }
        nodeLabels[id] = { titleEl, subEl }
        continue
      }

      if (k === 'wsdir') {
        mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10 }, g)
        const titleEl = tx(g, n.x + 14, n.y + 23, '', 'nt')
        const subEl = tx(g, n.x + 14, n.y + 41, '', 'nm')
        const tags = ['.gitignore (*)', 'tasks/<id>/', 'logs/*.log', 'worktrees/']
        tags.forEach((label, idx) => {
          const col = idx % 2
          const row = Math.floor(idx / 2)
          const bx = n.x + 14 + col * 140
          const by = n.y + 52 + row * 22
          const cg = mk('g', { class: 'k-chip' }, g)
          mk('rect', { class: 'box', x: bx, y: by, width: 132, height: 18, rx: 5 }, cg)
          tx(cg, bx + 66, by + 12.5, label, 'nt', 'middle')
        })
        nodeLabels[id] = { titleEl, subEl }
        continue
      }

      if (k === 'clibox') {
        mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10 }, g)
        const titleEl = tx(g, n.x + 14, n.y + 22, '', 'nt')
        const subEl = tx(g, n.x + 14, n.y + 38, '', 'ns')
        const clis = ['claude', 'codex', 'gemini', 'kimi', 'agy', 'opencode', 'qwen', 'my-codex*']
        clis.forEach((cli, idx) => {
          const col = idx % 3
          const row = Math.floor(idx / 3)
          const bx = n.x + 14 + col * 93
          const by = n.y + 48 + row * 27
          const cg = mk('g', { class: 'k-chip' }, g)
          mk('rect', { class: 'box', x: bx, y: by, width: 86, height: 22, rx: 6 }, cg)
          tx(cg, bx + 43, by + 14.5, cli, 'nt', 'middle')
        })
        nodeLabels[id] = { titleEl, subEl }
        continue
      }

      if (k === 'ledger') {
        mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx: 10 }, g)
        const titleEl = tx(g, n.x + 14, n.y + 24, '', 'nt')
        const subEl = tx(g, n.x + n.w - 14, n.y + 24, '', 'el', 'end')
        cellsG = mk('g', { 'clip-path': `url(#${clipId})` }, g)
        nodeLabels[id] = { titleEl, subEl }
        continue
      }

      const rx = k === 'pill' ? 24 : 9
      mk('rect', { class: 'box', x: n.x, y: n.y, width: n.w, height: n.h, rx }, g)
      const cx = n.x + n.w / 2
      const cy = n.y + n.h / 2
      if (k === 'pill') {
        const titleEl = tx(g, cx, cy - 2, '', 'nt', 'middle')
        const subEl = tx(g, cx, cy + 13, '', 'ns', 'middle')
        nodeLabels[id] = { titleEl, subEl }
      } else {
        const titleEl = tx(g, n.x + 13, cy - 3, '', 'nt')
        const subEl = tx(g, n.x + 13, cy + 13, '', 'ns')
        nodeLabels[id] = { titleEl, subEl }
      }
    }

    /* ---------- Build Mini FSM SVG ---------- */
    const fdefs = mk('defs', null, fsmSvg)
    const mkr = mk(
      'marker',
      { id: arrowId, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '5.5', markerHeight: '5.5', orient: 'auto-start-reverse' },
      fdefs
    )
    mk('path', { d: 'M0 0 L10 5 L0 10 z', class: 'fah' }, mkr)

    ;[
      'M138 30 H180',
      'M245 50 V84',
      'M180 106 H138',
      'M75 126 V160',
      'M138 182 H180',
      'M245 160 V126',
      'M75 84 V50',
    ].forEach((d) => mk('path', { d, class: 'fa', 'marker-end': `url(#${arrowId})` }, fsmSvg))

    const FSM_POS = {
      align: [75, 30, ''],
      recruit: [245, 30, ''],
      delegate: [245, 106, ''],
      audit: [75, 106, 'w'],
      interrupt: [75, 182, 'bad'],
      synthesize: [245, 182, 'ok'],
    }
    const FSG = {}
    const FSTXT = {}
    for (const k in FSM_POS) {
      const [cx, cy, cls] = FSM_POS[k]
      const g = mk('g', { class: `fs${cls ? ` ${cls}` : ''}` }, fsmSvg)
      mk('rect', { x: cx - 60, y: cy - 19, width: 120, height: 38, rx: 10 }, g)
      const l = tx(g, cx, cy - 2, '', 'fl')
      const s = tx(g, cx, cy + 12, '', 'fsub')
      FSG[k] = g
      FSTXT[k] = { l, s }
    }

    /* ---------- State Helpers ---------- */
    let cells = []
    const cellPos = (g, idx) => {
      g.style.transform = `translate(${904 + idx * 56}px, 774px)`
    }
    const appendLog = (type, instant) => {
      const g = mk('g', { class: `cell c-${LOG_TONE[type] || 'n'}` }, cellsG)
      mk('rect', { x: 0, y: 0, width: 52, height: 28, rx: 5 }, g)
      tx(g, 26, 18, type)
      if (!instant) {
        cellPos(g, 5)
        g.style.opacity = '0'
        g.getBoundingClientRect()
      }
      cells.push(g)
      while (cells.length > 5) {
        const old = cells.shift()
        if (instant) old.remove()
        else {
          cellPos(old, -1)
          old.style.opacity = '0'
          setTimeout(() => old.remove(), 460)
        }
      }
      cells.forEach((c, idx) => {
        cellPos(c, idx)
        c.style.opacity = '1'
      })
    }

    const CH = {}
    const clearChip = (id) => {
      if (CH[id]) {
        CH[id].remove()
        delete CH[id]
      }
    }
    const setChip = (id, text, tone = 'ok') => {
      clearChip(id)
      const n = N[id]
      if (!n) return
      const g = mk('g', { class: `chip c-${tone}` }, L.overlay)
      const r = mk('rect', { rx: 9, height: 18 }, g)
      const t = mk('text', {}, g)
      t.textContent = text
      const w = Math.max(44, Math.ceil(t.getComputedTextLength()) + 16)
      const x = Math.min(1210 - w, Math.max(30, n.x + n.w - w - 4))
      const y = n.y - 21
      r.setAttribute('x', x)
      r.setAttribute('y', y)
      r.setAttribute('width', w)
      t.setAttribute('x', x + 8)
      t.setAttribute('y', y + 12.6)
      CH[id] = g
    }

    const setCtx = (id, pct) => {
      const ref = agentRefs[id]
      if (!ref) return
      const clamped = Math.max(0, Math.min(100, pct))
      ref.barFill.setAttribute('width', Math.max(2, (ref.barW * clamped) / 100).toFixed(1))
      ref.barFill.classList.remove('warn', 'bad')
      if (clamped >= 78) ref.barFill.classList.add('bad')
      else if (clamped >= 55) ref.barFill.classList.add('warn')
      ref.pctTxt.textContent = `${clamped}%`

      const mapKey = id === 'root' ? 'root' : id === 'sub-3d' ? 'sub' : id === 'w-3d' ? 'worker' : null
      if (mapKey) {
        const bar = wrap.querySelector(`[data-m-bar="${mapKey}"]`)
        const val = wrap.querySelector(`[data-m-val="${mapKey}"]`)
        if (bar) {
          bar.style.width = `${clamped}%`
          bar.classList.toggle('bad', clamped >= 78)
          bar.classList.toggle('warn', clamped >= 55 && clamped < 78)
        }
        if (val) val.textContent = `${clamped}%`
      }
    }

    const setRole = (id, role) => {
      const ref = agentRefs[id]
      if (!ref) return
      ref.roleG.classList.toggle('role-leader', role === 'leader')
      ref.roleG.classList.toggle('role-worker', role === 'worker')
      ref.roleTxt.textContent = role.toUpperCase()
    }

    const setFsm = (state) => {
      for (const k in FSG) FSG[k].classList.toggle('on', k === state)
      phaseEl.textContent = state.toUpperCase()
    }

    const nodeAt = (x, y) => {
      for (const id in N) {
        const n = N[id]
        if (x >= n.x - 3 && x <= n.x + n.w + 3 && y >= n.y - 3 && y <= n.y + n.h + 3) return id
      }
      return null
    }

    const ping = (pt) => {
      const id = nodeAt(pt[0], pt[1])
      if (!id) return
      const g = N[id].g
      g.classList.remove('ping')
      g.getBoundingClientRect()
      g.classList.add('ping')
    }

    /* ---------- Engine ---------- */
    const PX = 0.36
    const HOLD = 1050
    let scId = SC_META[opts.scenario] ? opts.scenario : 'bootstrap'
    let si = 0
    let vt = 0
    let dur = 2400
    let speed = 1
    let pks = []
    let curFrame = null
    let playing = !reduced
    let once = false
    let rafId = 0

    const polyLen = (p) => {
      let s = 0
      for (let i = 1; i < p.length; i++) s += Math.hypot(p[i][0] - p[i - 1][0], p[i][1] - p[i - 1][1])
      return s
    }

    const along = (p, d) => {
      for (let i = 1; i < p.length; i++) {
        const a = p[i - 1]
        const b = p[i]
        const l = Math.hypot(b[0] - a[0], b[1] - a[1])
        if (d <= l || i === p.length - 1) {
          const t = l ? Math.max(0, Math.min(1, d / l)) : 1
          return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]
        }
        d -= l
      }
      return p[p.length - 1]
    }

    const makePacket = (ch) => {
      const polys = ch.r.map((id) => {
        const rev = id[0] === '!'
        const p = R[rev ? id.slice(1) : id]
        return rev ? p.slice().reverse() : p
      })
      const lens = polys.map(polyLen)
      const total = lens.reduce((a, b) => a + b, 0)
      const g = mk('g', { class: `pk c-${ch.c}` }, L.packets)
      g.style.opacity = '0'
      mk('circle', { r: 10.5, class: 'halo' }, g)
      mk('circle', { r: 4.8, class: 'dot' }, g)
      let tag = null
      let tw = 0
      if (ch.tag) {
        tag = mk('g', { class: 'tg' }, g)
        const r = mk('rect', { rx: 8, height: 16, y: -26 }, tag)
        const t = mk('text', { y: -14.5 }, tag)
        t.textContent = ch.tag
        tw = Math.max(30, Math.ceil(t.getComputedTextLength()) + 14)
        r.setAttribute('width', tw)
        tag._r = r
        tag._t = t
      }
      return { g, polys, lens, total, d: ch.d, du: Math.max(total / PX, 540), tag, tw, seg: -1 }
    }

    const placePacket = (pk, t) => {
      const e = t - pk.d
      if (e < 0 || e > pk.du + 260) {
        pk.g.style.opacity = '0'
        return
      }
      const dist = Math.min(1, e / pk.du) * pk.total
      let acc = 0
      let i = 0
      for (; i < pk.polys.length; i++) {
        if (dist <= acc + pk.lens[i] + 0.001 || i === pk.polys.length - 1) break
        acc += pk.lens[i]
      }
      const completed = dist >= pk.total - 0.5 ? pk.polys.length - 1 : i - 1
      while (pk.seg < completed) {
        pk.seg++
        const P = pk.polys[pk.seg]
        ping(P[P.length - 1])
      }
      const [x, y] = along(pk.polys[i], dist - acc)
      pk.g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`)
      pk.g.style.opacity = e > pk.du ? String(Math.max(0, 1 - (e - pk.du) / 260)) : '1'
      if (pk.tag) {
        const flip = x > 1060
        pk.tag._r.setAttribute('x', flip ? -pk.tw - 8 : 8)
        pk.tag._t.setAttribute('x', flip ? -pk.tw - 1 : 15)
      }
    }

    const applyFx = (st, instant) => {
      if (st.ghosts) st.ghosts.forEach((id) => N[id]?.g.classList.add('ghost'))
      if (st.unghost) st.unghost.forEach((id) => N[id]?.g.classList.remove('ghost'))
      if (st.roles) {
        for (const id in st.roles) setRole(id, st.roles[id])
      }
      if (st.ctx) {
        for (const id in st.ctx) setCtx(id, st.ctx[id])
      }
      if (st.fsm) setFsm(st.fsm)
      if (st.log) appendLog(st.log, instant)
      if (st.chip) st.chip.forEach((c) => setChip(c[0], c[1], c[2]))
      if (st.fr) curFrame = st.fr
    }

    const renderFrame = () => {
      frameEl.textContent = ''
      const f = curFrame
      frDirEl.textContent = f ? f.dir : '—'
      if (!f) {
        const dd = document.createElement('dd')
        dd.style.gridColumn = '1 / -1'
        dd.style.color = 'var(--wf-muted)'
        dd.textContent = I18N[lang].ui.frameEmpty
        frameEl.append(dd)
        return
      }
      f.rows.forEach(([k, v], i) => {
        const dt = document.createElement('dt')
        dt.textContent = k
        const dd = document.createElement('dd')
        dd.textContent = v
        dt.style.animationDelay = dd.style.animationDelay = `${i * 36}ms`
        frameEl.append(dt, dd)
      })
    }

    const resetScenario = () => {
      Object.keys(CH).forEach(clearChip)
      cells.forEach((c) => c.remove())
      cells = []
      ;['task', 'recruit', 'send'].forEach((t) => appendLog(t, true))
      for (const id in N) N[id].g.classList.remove('ghost')
      curFrame = null
      const meta = SC_META[scId]
      if (meta.init) applyFx(meta.init, true)
    }

    const updateTicker = () => {
      const steps = SC_META[scId].steps
      const caps = I18N[lang].scenarios[scId].steps
      const pad = (x) => String(x).padStart(2, '0')
      stepNoEl.textContent = `${pad(si + 1)} / ${pad(steps.length)}`
      capEl.textContent = caps[si] || ''
      ;[...dotsEl.children].forEach((b, idx) => {
        b.classList.toggle('done', idx < si)
        b.classList.toggle('cur', idx === si)
      })
    }

    const startStep = (i) => {
      const steps = SC_META[scId].steps
      si = i
      vt = 0
      pks.forEach((p) => p.g.remove())
      pks = []
      svg.querySelectorAll('.act').forEach((e) => e.classList.remove('act', 'c-req', 'c-ok', 'c-warn', 'c-bad', 'c-cross'))
      svg.querySelectorAll('.node.hl, .node.pulse').forEach((e) => e.classList.remove('hl', 'pulse'))

      const st = steps[i]
      const prevFrame = curFrame
      applyFx(st, false)
      if (curFrame !== prevFrame || i === 0) renderFrame()

      const hl = new Set(st.hl || [])
      ;(st.ch || []).forEach((ch) => {
        const pk = makePacket(ch)
        pks.push(pk)
        ch.r.forEach((id) => {
          const k = id.replace('!', '')
          ;(RE[k] || []).forEach((e) => e.classList.add('act', `c-${ch.c}`))
          if (PIPE[k]) PIPE[k].classList.add('act')
        })
        pk.polys.forEach((p) =>
          [p[0], p[p.length - 1]].forEach((pt) => {
            const nid = nodeAt(pt[0], pt[1])
            if (nid) hl.add(nid)
          })
        )
      })

      ;(st.pulse || []).forEach((id) => {
        N[id]?.g.classList.add('pulse')
        hl.add(id)
      })
      hl.forEach((id) => N[id]?.g.classList.add('hl'))
      svg.classList.toggle('focus', hl.size > 0)

      dur = pks.length ? Math.max(...pks.map((p) => p.d + p.du)) + HOLD : 2600
      dur = Math.max(dur, 2200)
      pks.forEach((p) => placePacket(p, 0))
      updateTicker()
    }

    const rebuild = (i) => {
      resetScenario()
      svg.classList.add('instant')
      const steps = SC_META[scId].steps
      for (let j = 0; j < i; j++) applyFx(steps[j], true)
      renderFrame()
      startStep(i)
      requestAnimationFrame(() => requestAnimationFrame(() => svg.classList.remove('instant')))
    }

    const buildDots = () => {
      dotsEl.textContent = ''
      const caps = I18N[lang].scenarios[scId].steps
      SC_META[scId].steps.forEach((_, idx) => {
        const b = document.createElement('button')
        b.type = 'button'
        b.title = caps[idx] || ''
        b.setAttribute('aria-label', `Step ${idx + 1}`)
        b.addEventListener('click', () => {
          rebuild(idx)
          if (!playing) once = true
        })
        dotsEl.append(b)
      })
    }

    const applyStrings = () => {
      const dict = I18N[lang]
      tabsEl.setAttribute('aria-label', dict.ui.scenariosLabel)
      prevBtn.setAttribute('aria-label', dict.ui.prev)
      nextBtn.setAttribute('aria-label', dict.ui.next)
      playBtn.setAttribute('aria-label', playing ? dict.ui.pause : dict.ui.play)
      wrap.querySelector('[data-role="speed"]').setAttribute('aria-label', dict.ui.speedLabel)
      wrap.querySelector('.as-wf-fsm-title').textContent = dict.ui.fsmTitle
      wrap.querySelector('.as-wf-frame-title').textContent = dict.ui.frameTitle
      wrap.querySelector('[data-m-lbl="root"]').textContent = dict.ui.meterRoot
      wrap.querySelector('[data-m-lbl="sub"]').textContent = dict.ui.meterSub
      wrap.querySelector('[data-m-lbl="worker"]').textContent = dict.ui.meterWorker
      wrap.querySelector('[data-lg="req"]').textContent = dict.ui.legendReq
      wrap.querySelector('[data-lg="ok"]').textContent = dict.ui.legendOk
      wrap.querySelector('[data-lg="warn"]').textContent = dict.ui.legendWarn
      wrap.querySelector('[data-lg="bad"]').textContent = dict.ui.legendBad
      wrap.querySelector('[data-lg="cross"]').textContent = dict.ui.legendCross
      wrap.querySelector('[data-lg="pipe"]').textContent = dict.ui.legendPipe

      for (const zid in zoneTextEls) {
        zoneTextEls[zid].a.textContent = dict.zones[zid][0]
        zoneTextEls[zid].b.textContent = dict.zones[zid][1]
      }
      corridorLeftTxt.textContent = dict.zones.corridorLeft
      corridorRightTxt.textContent = dict.zones.corridorRight

      for (const nid in nodeLabels) {
        const entry = dict.nodes[nid]
        if (Array.isArray(entry)) {
          nodeLabels[nid].titleEl.textContent = entry[0]
          nodeLabels[nid].subEl.textContent = entry[1]
        } else if (entry) {
          nodeLabels[nid].titleEl.textContent = entry.title
          nodeLabels[nid].subEl.textContent = entry.sub
        }
      }
      for (const k in FSTXT) {
        FSTXT[k].l.textContent = dict.fsm[k][0]
        FSTXT[k].s.textContent = dict.fsm[k][1]
      }
      ;[...tabsEl.children].forEach((btn) => {
        btn.textContent = dict.scenarios[btn.dataset.id].name
      })
      wrap.querySelectorAll('[data-role="lang"] button').forEach((b) => {
        b.setAttribute('aria-pressed', String(b.dataset.l === lang))
      })
      buildDots()
      updateTicker()
      renderFrame()
    }

    const goScenario = (id) => {
      if (!SC_META[id]) return
      scId = id
      ;[...tabsEl.children].forEach((t) => t.setAttribute('aria-selected', String(t.dataset.id === id)))
      buildDots()
      rebuild(0)
      if (!playing) once = true
    }

    const next = (auto) => {
      const steps = SC_META[scId].steps
      if (si < steps.length - 1) startStep(si + 1)
      else rebuild(0)
      if (!auto && !playing) once = true
    }

    const prev = () => {
      rebuild(Math.max(0, si - 1))
      if (!playing) once = true
    }

    const setPlaying = (p) => {
      playing = p
      once = false
      playIco.setAttribute('d', p ? 'M4 2h3v12H4zM9 2h3v12H9z' : 'M4 2v12l10-6z')
      playBtn.setAttribute('aria-label', p ? I18N[lang].ui.pause : I18N[lang].ui.play)
      if (p && vt >= dur) next(true)
    }

    /* ---------- Wire UI Controls ---------- */
    ORDER.forEach((id) => {
      const b = document.createElement('button')
      b.className = 'as-wf-tab'
      b.type = 'button'
      b.setAttribute('role', 'tab')
      b.dataset.id = id
      b.addEventListener('click', () => goScenario(id))
      tabsEl.append(b)
    })

    playBtn.addEventListener('click', () => setPlaying(!playing))
    nextBtn.addEventListener('click', () => next(false))
    prevBtn.addEventListener('click', prev)

    wrap.querySelectorAll('[data-role="speed"] button').forEach((b) => {
      b.addEventListener('click', () => {
        speed = parseFloat(b.dataset.s)
        wrap.querySelectorAll('[data-role="speed"] button').forEach((x) => {
          x.setAttribute('aria-pressed', String(x === b))
        })
      })
    })

    wrap.querySelectorAll('[data-role="lang"] button').forEach((b) => {
      b.addEventListener('click', () => {
        lang = b.dataset.l
        applyStrings()
      })
    })

    const onKeyDown = (e) => {
      if (!wrap.offsetParent) return
      if (e.target && e.target.closest && e.target.closest('button, input, textarea, select')) return
      if (e.key === ' ') {
        e.preventDefault()
        setPlaying(!playing)
      } else if (e.key === 'ArrowRight') next(false)
      else if (e.key === 'ArrowLeft') prev()
    }
    document.addEventListener('keydown', onKeyDown)

    let last = performance.now()
    const tick = (now) => {
      const dt = Math.min(50, now - last)
      last = now
      if (wrap.offsetParent && (playing || once)) {
        vt += dt * speed
        pks.forEach((p) => placePacket(p, vt))
        if (vt >= dur) {
          if (playing) next(true)
          else once = false
        }
      }
      rafId = requestAnimationFrame(tick)
    }

    applyStrings()
    goScenario(scId)
    setPlaying(playing)
    rafId = requestAnimationFrame(tick)

    return {
      setTheme(nextTheme) {
        theme = nextTheme
        wrap.setAttribute('data-wf-theme', nextTheme)
      },
      setLang(nextLang) {
        if (I18N[nextLang]) {
          lang = nextLang
          applyStrings()
        }
      },
      goScenario,
      destroy() {
        cancelAnimationFrame(rafId)
        document.removeEventListener('keydown', onKeyDown)
      },
    }
  }

  window.mountAgentStudioWorkflow = mountAgentStudioWorkflow
})()
