#!/usr/bin/env node
/**
 * Agent Studio Runtime & Concurrency Ruler (v0.6.2)
 *
 * Runs real Electron + real Node kernel + real PTY workloads in a throwaway sandbox
 * (`/tmp/as-perf-v062-*` / `%TEMP%\as-perf-v062-*`). Never touches the user's real
 * ~/.agent-studio and only signals processes in its own spawned process group.
 *
 * Measurements (no src/** edits; driven via HTTP/WS RPC, window.agentStudio IPC, and CDP):
 *   1. Startup: kernel bootstrap->ready, snapshot RPC p50/p95; Electron spawn->app ready->
 *      DOMContentLoaded / FCP / first terminal frame paint; xterm first write->paint.
 *   2. Render: 5000-line (~500KB ANSI) foreground burst write->last frame paint, frame intervals,
 *      long tasks; 50-node batch status update React commits + long tasks.
 *   3. Concurrency (N = 1 / 20 / 50 real PTYs, 4 active @ ~50KB/s + rest idle):
 *      per-process RSS (kernel / Electron main / renderer / GPU / helpers / PTY agents),
 *      marginal RSS per node, 5s idle & 5s active CPU%, kernel event-loop delay p50/p99,
 *      WS broadcast bytes/s, foreground input->echo RTT p50/p95 (kernel WS & full UI paint).
 *
 * Usage (on a macOS/Linux GUI host such as build-host):
 *   node scripts/bench-runtime.mjs --runs 3 --out baseline-runtime.json
 *   node scripts/bench-runtime.mjs --runs 3 --baseline baseline-runtime.json --out current.json
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { arch, cpus, hostname, loadavg, platform, tmpdir, totalmem } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { acquireBenchLock, DEFAULT_LOCK_ROOT, releaseBenchLock } from './bench-lock.mjs'
import { safeRmSync } from './safe-rm.mjs'

const require = createRequire(import.meta.url)
const { WebSocket } = require('ws')

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BENCH_CLI = join(REPO_ROOT, 'tests', 'fixtures', 'bench-cli.mjs')
const KERNEL_ENTRY = join(REPO_ROOT, 'out', 'main', 'kernel', 'index.js')

const nowEpoch = () => performance.timeOrigin + performance.now()
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
const round = (n, digits = 2) => (Number.isFinite(n) ? Number(n.toFixed(digits)) : null)

const percentile = (values, p) => {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

const median = (values) =>
  percentile(
    values.filter((v) => Number.isFinite(v)),
    50
  )

const waitFor = async (fn, timeoutMs = 15000, intervalMs = 50) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await sleep(intervalMs)
  }
  throw new Error(`Timed out after ${timeoutMs}ms in waitFor`)
}

const parseArgs = (argv) => {
  const out = {
    runs: 1,
    out: '',
    baseline: '',
    commit: '',
    levels: [1, 20, 50],
    keepSandbox: false,
    lockDir: DEFAULT_LOCK_ROOT,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i]
    const val = argv[i + 1]
    if (key === '--runs') {
      out.runs = Math.max(1, Number(val) || 1)
      i += 1
    } else if (key === '--out') {
      out.out = val
      i += 1
    } else if (key === '--baseline') {
      out.baseline = val
      i += 1
    } else if (key === '--commit') {
      out.commit = val
      i += 1
    } else if (key === '--levels') {
      out.levels = String(val)
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => n >= 1)
      i += 1
    } else if (key === '--lock-dir') {
      out.lockDir = val
      i += 1
    } else if (key === '--no-lock') {
      out.lockDir = ''
    } else if (key === '--keep-sandbox') out.keepSandbox = true
  }
  return out
}

// ---------------------------------------------------------------------------
// Out-of-band probes (injected via NODE_OPTIONS / CDP; zero src/** changes)
// ---------------------------------------------------------------------------

const buildNodeProbeSource = (sandbox) => `
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const SANDBOX = ${JSON.stringify(sandbox)};
const writeJson = (file, data) => {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
};
if (process.versions.electron && process.type === 'browser') {
  setImmediate(() => {
    try {
      const { app } = require('electron');
      const pinPaths = () => {
        for (const name of ['userData', 'sessionData', 'cache', 'logs', 'crashDumps']) {
          const target = path.join(SANDBOX, name);
          fs.mkdirSync(target, { recursive: true });
          app.setPath(name, target);
        }
      };
      pinPaths();
      if (process.platform === 'win32') {
        try {
          const { BaseWindow } = require('electron');
          const origShow = BaseWindow.prototype.show;
          BaseWindow.prototype.show = function () {
            try { this.setPosition(-32000, -32000); } catch {}
            return origShow.call(this);
          };
        } catch {}
      }
      // Registered before the app's own whenReady handler, so the kernel and PTYs
      // spawned afterwards inherit the sandbox profile on Windows.
      app.whenReady().then(() => {
        try {
          pinPaths();
          if (process.platform === 'win32') {
            process.env.USERPROFILE = path.join(SANDBOX, 'home');
            process.env.APPDATA = path.join(SANDBOX, 'appdata');
            process.env.LOCALAPPDATA = path.join(SANDBOX, 'localappdata');
          }
          writeJson(path.join(SANDBOX, 'main-ready.json'), {
            pid: process.pid,
            readyAt: performance.timeOrigin + performance.now(),
          });
        } catch {}
      });
    } catch {}
  });
} else if (!process.versions.electron && /kernel[\\\\/]index\\.[cm]?js$/.test(process.argv[1] || '')) {
  delete process.env.NODE_OPTIONS;
  const hist = monitorEventLoopDelay({ resolution: 10 });
  hist.enable();
  let eluBase = performance.eventLoopUtilization();
  let ptyPipeBytes = 0;
  let ptyPipeChunks = 0;
  try {
    const net = require('node:net');
    const origEmit = net.Socket.prototype.emit;
    net.Socket.prototype.emit = function (event, ...args) {
      if (event === 'data' && !this.remoteAddress) {
        const buf = args[0];
        ptyPipeBytes += typeof buf === 'string' ? Buffer.byteLength(buf) : (buf?.length ?? 0);
        ptyPipeChunks += 1;
      }
      return origEmit.call(this, event, ...args);
    };
  } catch {}
  const state = {
    pid: process.pid,
    timeOrigin: performance.timeOrigin,
    probePort: 0,
    controlPort: 0,
    masterToken: process.env.AGENT_STUDIO_MASTER_TOKEN || '',
  };
  const publish = () => {
    if (state.probePort && state.controlPort) {
      try { writeJson(path.join(SANDBOX, 'kernel-probe.json'), state); } catch {}
    }
  };
  const origListen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    const result = origListen.apply(this, args);
    this.once('listening', () => {
      const addr = this.address();
      if (addr && typeof addr === 'object' && addr.port !== state.probePort && !state.controlPort) {
        state.controlPort = addr.port;
        publish();
      }
    });
    return result;
  };
  const probe = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const elu = performance.eventLoopUtilization();
    const payload = {
      pid: process.pid,
      now: performance.timeOrigin + performance.now(),
      rss_bytes: mem.rss,
      heap_used_bytes: mem.heapUsed,
      heap_total_bytes: mem.heapTotal,
      array_buffers_bytes: mem.arrayBuffers,
      external_bytes: mem.external,
      cpu_user_us: cpu.user,
      cpu_system_us: cpu.system,
      elu_utilization: elu.utilization,
      eld_p50_ms: hist.percentile(50) / 1e6,
      eld_p95_ms: hist.percentile(95) / 1e6,
      eld_p99_ms: hist.percentile(99) / 1e6,
      eld_max_ms: hist.max / 1e6,
      resources: process.getActiveResourcesInfo ? process.getActiveResourcesInfo().length : 0,
      pty_pipe_bytes: ptyPipeBytes,
      pty_pipe_chunks: ptyPipeChunks,
    };
    if (url.searchParams.get('reset') === '1') {
      hist.reset();
      process.cpuUsage();
      eluBase = performance.eventLoopUtilization(eluBase);
      ptyPipeBytes = 0;
      ptyPipeChunks = 0;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  probe.unref();
  probe.listen(0, '127.0.0.1', () => {
    state.probePort = probe.address().port;
    publish();
  });
}
`

const RENDERER_PROBE_SOURCE = `(() => {
  const commits = [];
  const longTasks = [];
  const frames = [];
  window.__bench = { commits, longTasks, frames, raf: false };
  window.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    isDisabled: false,
    supportsFiber: true,
    renderers: new Map(),
    inject() { return 1; },
    checkDCE() {},
    onCommitFiberRoot(id, root) {
      commits.push({
        t: performance.now(),
        pending: typeof root?.pendingLanes === 'number' ? root.pendingLanes : 0,
      });
      if (commits.length > 5000) commits.splice(0, 1000);
    },
    onCommitFiberUnmount() {},
    onPostCommitFiberRoot() {},
  };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) longTasks.push({ t: e.startTime, d: e.duration });
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  window.__benchStartFrames = () => {
    if (window.__bench.raf) return;
    window.__bench.raf = true;
    const tick = (ts) => {
      if (!window.__bench.raf) return;
      frames.push(ts);
      if (frames.length > 20000) frames.splice(0, 5000);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  };
  window.__benchStopFrames = () => { window.__bench.raf = false; };
})();`

// ---------------------------------------------------------------------------
// OS process sampling (scoped strictly to our spawned process group + PTY pids)
// ---------------------------------------------------------------------------

const parsePsTime = (raw) => {
  const trimmed = raw.trim()
  if (!trimmed) return 0
  const [hms, frac = '0'] = trimmed.split('.')
  const [dayPart, clockPart] = hms.includes('-') ? hms.split('-') : ['0', hms]
  const parts = clockPart.split(':').map(Number)
  let sec = 0
  for (const part of parts) sec = sec * 60 + (Number.isFinite(part) ? part : 0)
  return Number(dayPart) * 86400 + sec + Number(`0.${frac}`)
}

const readPosixProcessTable = () => {
  const res = spawnSync('ps', ['-eo', 'pid=,pgid=,rss=,time=,args='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  if (res.status !== 0) return []
  const rows = []
  for (const line of res.stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line)
    if (!match) continue
    rows.push({
      pid: Number(match[1]),
      ppid: 0,
      pgid: Number(match[2]),
      rssBytes: Number(match[3]) * 1024,
      cpuSec: parsePsTime(match[4]),
      args: match[5] ?? '',
    })
  }
  return rows
}

const readWindowsProcessTable = () => {
  const psExe = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const res = spawnSync(
    psExe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime,CommandLine | ConvertTo-Json -Compress',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true }
  )
  if (res.status !== 0 || !res.stdout.trim()) return []
  const parsed = JSON.parse(res.stdout)
  const list = Array.isArray(parsed) ? parsed : [parsed]
  return list.map((row) => ({
    pid: Number(row.ProcessId),
    ppid: Number(row.ParentProcessId),
    pgid: 0,
    rssBytes: Number(row.WorkingSetSize || 0),
    // Win32_Process times are 100-ns ticks.
    cpuSec: (Number(row.KernelModeTime || 0) + Number(row.UserModeTime || 0)) / 1e7,
    args: row.CommandLine ?? '',
  }))
}

const collectDescendants = (rows, roots) => {
  const byParent = new Map()
  for (const row of rows) {
    const list = byParent.get(row.ppid) ?? []
    list.push(row.pid)
    byParent.set(row.ppid, list)
  }
  const found = new Set()
  const stack = [...roots]
  while (stack.length > 0) {
    const pid = stack.pop()
    if (found.has(pid)) continue
    found.add(pid)
    for (const childPid of byParent.get(pid) ?? []) stack.push(childPid)
  }
  return found
}

const sampleProcesses = (pgid, kernelPid, agentPids) => {
  const isWin = platform() === 'win32'
  const rows = isWin ? readWindowsProcessTable() : readPosixProcessTable()
  const groups = {
    kernel: { rss: 0, cpu: 0 },
    electron_main: { rss: 0, cpu: 0 },
    renderer: { rss: 0, cpu: 0 },
    gpu: { rss: 0, cpu: 0 },
    helpers: { rss: 0, cpu: 0 },
    pty_agents: { rss: 0, cpu: 0 },
  }
  const add = (bucket, row) => {
    bucket.rss += row.rssBytes
    bucket.cpu += row.cpuSec
  }
  const agentSet = new Set(agentPids)
  const kernelTree = isWin ? collectDescendants(rows, [kernelPid]) : null
  const electronTree = isWin ? collectDescendants(rows, [pgid]) : null
  const ptyTree = isWin ? collectDescendants(rows, [...agentPids]) : null
  for (const row of rows) {
    if (isWin) {
      if (row.pid === kernelPid) {
        add(groups.kernel, row)
        continue
      }
      // Everything else under the kernel (PTY agents + conhost.exe) belongs to the agents.
      if (ptyTree.has(row.pid) || kernelTree.has(row.pid)) {
        add(groups.pty_agents, row)
        continue
      }
      if (!electronTree.has(row.pid)) continue
      if (row.pid === pgid) add(groups.electron_main, row)
      else if (row.args.includes('--type=renderer')) add(groups.renderer, row)
      else if (row.args.includes('--type=gpu-process')) add(groups.gpu, row)
      else add(groups.helpers, row)
      continue
    }
    if (agentSet.has(row.pid)) add(groups.pty_agents, row)
    if (row.pgid !== pgid) continue
    if (row.pid === kernelPid) add(groups.kernel, row)
    else if (row.pid === pgid) add(groups.electron_main, row)
    else if (row.args.includes('--type=renderer')) add(groups.renderer, row)
    else if (row.args.includes('--type=gpu-process')) add(groups.gpu, row)
    else add(groups.helpers, row)
  }
  return { at: nowEpoch(), groups }
}

const diffProcessWindow = (start, end) => {
  const wallSec = Math.max(0.001, (end.at - start.at) / 1000)
  const rssMb = {}
  const cpuPct = {}
  let totalRss = 0
  let totalCpu = 0
  let frameworkRss = 0
  let frameworkCpu = 0
  for (const [name, endGroup] of Object.entries(end.groups)) {
    const startGroup = start.groups[name] ?? { rss: 0, cpu: 0 }
    const mb = endGroup.rss / (1024 * 1024)
    const cpu = Math.max(0, (endGroup.cpu - startGroup.cpu) / wallSec) * 100
    rssMb[name] = round(mb)
    cpuPct[name] = round(cpu)
    totalRss += mb
    totalCpu += cpu
    if (name !== 'pty_agents') {
      frameworkRss += mb
      frameworkCpu += cpu
    }
  }
  rssMb.framework_total = round(frameworkRss)
  rssMb.grand_total = round(totalRss)
  cpuPct.framework_total = round(frameworkCpu)
  cpuPct.grand_total = round(totalCpu)
  return { rss_mb: rssMb, cpu_pct: cpuPct, wall_sec: round(wallSec, 3) }
}

// ---------------------------------------------------------------------------
// Sandbox + kernel RPC/WS helpers
// ---------------------------------------------------------------------------

const createSandbox = () => {
  const root = mkdtempSync(join(tmpdir(), 'as-perf-v062-run-'))
  if (!root.includes('as-perf-v062-')) throw new Error(`Unexpected sandbox path: ${root}`)
  const dirs = {
    root,
    home: join(root, 'home'),
    studioHome: join(root, 'home', '.agent-studio'),
    db: join(root, 'home', '.agent-studio', 'studio.db'),
    project: join(root, 'project'),
    appData: join(root, 'appdata'),
    localAppData: join(root, 'localappdata'),
    tmp: join(root, 'tmp'),
    pids: join(root, 'pids'),
    userData: join(root, 'userData'),
    probeFile: join(root, 'probe.cjs'),
  }
  for (const dir of Object.values(dirs)) {
    if (!dir.endsWith('.cjs') && !dir.endsWith('.db')) mkdirSync(dir, { recursive: true })
  }
  writeFileSync(dirs.probeFile, buildNodeProbeSource(root), 'utf8')
  return dirs
}

const buildSandboxEnv = (sandbox, extra = {}, { keepWindowsProfile = false } = {}) => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('AGENT_STUDIO_') ||
      key.startsWith('CLAUDE_') ||
      key === 'ELECTRON_RUN_AS_NODE' ||
      key === 'ELECTRON_RENDERER_URL'
    ) {
      delete env[key]
    }
  }
  const existingNodeOptions = env.NODE_OPTIONS ?? ''
  // Chromium resolves appData via SHGetFolderPath, which fails if USERPROFILE is not a real profile.
  const winProfile =
    platform() === 'win32' && keepWindowsProfile
      ? {}
      : { USERPROFILE: sandbox.home, APPDATA: sandbox.appData, LOCALAPPDATA: sandbox.localAppData }
  return {
    ...env,
    HOME: sandbox.home,
    ...winProfile,
    TMPDIR: sandbox.tmp,
    TEMP: sandbox.tmp,
    TMP: sandbox.tmp,
    AGENT_STUDIO_HOME: sandbox.studioHome,
    AGENT_STUDIO_DB: sandbox.db,
    NODE_OPTIONS: `${existingNodeOptions} --require ${JSON.stringify(sandbox.probeFile)}`.trim(),
    ...extra,
  }
}

class KernelObserver {
  constructor(url, token) {
    this.baseUrl = url
    this.token = token
    this.ws = null
    this.wsBytes = 0
    this.wsMessages = 0
    this.listeners = new Set()
  }

  async rpc(method, body = {}) {
    const res = await fetch(`${this.baseUrl}/rpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify(body),
    })
    const payload = await res.json()
    if (!res.ok || !payload.ok)
      throw new Error(payload.error ?? `RPC ${method} failed (${res.status})`)
    return payload.data
  }

  async connectWs(subscribeNodeId = null) {
    if (this.ws) return
    const wsUrl = `${this.baseUrl.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(this.token)}&subscribe=${encodeURIComponent(subscribeNodeId ?? '__none__')}`
    const ws = new WebSocket(wsUrl)
    this.ws = ws
    ws.on('message', (raw) => {
      const size = Buffer.isBuffer(raw) ? raw.length : Buffer.byteLength(String(raw))
      this.wsBytes += size
      this.wsMessages += 1
      try {
        const event = JSON.parse(raw.toString('utf8'))
        for (const fn of this.listeners) fn(event)
      } catch {
        // ignore malformed frames
      }
    })
    await new Promise((resolveOpen, rejectOpen) => {
      ws.once('open', resolveOpen)
      ws.once('error', rejectOpen)
    })
  }

  subscribeTerminal(nodeId) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'subscribe_terminal', node_id: nodeId }))
    }
  }

  sendInput(nodeId, data) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'terminal_input', node_id: nodeId, data }))
    }
  }

  close() {
    try {
      this.ws?.close()
    } catch {}
    this.ws = null
  }
}

const fetchKernelMetrics = async (probePort, reset = false) => {
  const res = await fetch(`http://127.0.0.1:${probePort}/metrics${reset ? '?reset=1' : ''}`)
  return res.json()
}

// ---------------------------------------------------------------------------
// Minimal CDP client
// ---------------------------------------------------------------------------

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl)
    this.seq = 0
    this.pending = new Map()
    this.ws.on('message', (raw) => {
      let msg
      try {
        msg = JSON.parse(raw.toString('utf8'))
      } catch {
        return
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve: res, reject: rej } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) rej(new Error(msg.error.message ?? 'CDP error'))
        else res(msg.result)
      }
    })
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise((resolveOpen, rejectOpen) => {
      this.ws.once('open', resolveOpen)
      this.ws.once('error', rejectOpen)
    })
  }

  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? 'Renderer eval failed')
    }
    return result.result?.value
  }

  close() {
    try {
      this.ws.close()
    } catch {}
  }
}

const findFileRecursive = (dir, name, depth = 0) => {
  if (depth > 5 || !existsSync(dir)) return null
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return null
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isFile() && entry.name === name) return full
    if (entry.isDirectory()) {
      const found = findFileRecursive(full, name, depth + 1)
      if (found) return found
    }
  }
  return null
}

const readCdpPort = (sandbox, stderr) => {
  const portFile = findFileRecursive(sandbox.root, 'DevToolsActivePort')
  if (portFile) {
    const [portLine] = readFileSync(portFile, 'utf8').split('\n')
    const port = Number(portLine.trim())
    if (port > 0) return port
  }
  const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr)
  return match ? Number(match[1]) : 0
}

const waitForRendererCdp = async (sandbox, getStderr = () => '') => {
  const port = await waitFor(() => {
    const found = readCdpPort(sandbox, getStderr())
    return found > 0 ? found : null
  }, 20000).catch((err) => {
    throw new Error(`${err.message} waiting for CDP port\nElectron stderr:\n${getStderr()}`)
  })
  const pageTarget = await waitFor(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const targets = await res.json()
      return targets.find((t) => t.type === 'page' && t.url.includes('renderer/index.html'))
    } catch {
      return null
    }
  }, 20000)
  const cdp = new CdpClient(pageTarget.webSocketDebuggerUrl)
  await cdp.open()
  return { cdp, port }
}

// ---------------------------------------------------------------------------
// Phase 1: standalone kernel bootstrap
// ---------------------------------------------------------------------------

const setupWorkspaceViaKernel = async (sandbox) => {
  const env = buildSandboxEnv(sandbox, {
    AGENT_STUDIO_MASTER_TOKEN: 'bench-bootstrap-token',
    AGENT_STUDIO_NO_RESTORE: '1',
  })
  const spawnAt = nowEpoch()
  const child = spawn(process.execPath, [KERNEL_ENTRY], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: platform() !== 'win32',
  })
  try {
    const readyAt = await new Promise((resolveReady, rejectReady) => {
      let buf = ''
      const timer = setTimeout(() => rejectReady(new Error('Kernel bootstrap timeout')), 20000)
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.includes('studio-kernel-ready')) {
          clearTimeout(timer)
          resolveReady(nowEpoch())
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        rejectReady(new Error(`Kernel exited early (${code})`))
      })
    })
    const observer = new KernelObserver('http://127.0.0.1:0', 'bench-bootstrap-token')
    await waitFor(async () => {
      if (!existsSync(join(sandbox.root, 'kernel-probe.json'))) return null
      const info = JSON.parse(readFileSync(join(sandbox.root, 'kernel-probe.json'), 'utf8'))
      if (!info.controlPort) return null
      observer.baseUrl = `http://127.0.0.1:${info.controlPort}`
      return info
    })
    const rpcSamples = []
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now()
      await observer.rpc('snapshot')
      rpcSamples.push(performance.now() - t0)
    }
    await observer.rpc('preset.upsert', {
      id: 'bench-cli',
      base_preset_id: 'claude',
      display_name: 'Bench CLI',
      command: process.execPath,
      args: [BENCH_CLI],
      env: { FAKE_CLI_PID_DIR: sandbox.pids },
    })
    const project = await observer.rpc('project.create', {
      name: 'bench',
      root_dir: sandbox.project,
    })
    const { task, root } = await observer.rpc('task.create', {
      project_id: project.id,
      name: 'perf-team',
      root_name: 'boss',
      preset_id: 'bench-cli',
    })
    await waitFor(async () => {
      const peek = await observer.rpc('node.peek', { task_id: task.id, target: root.id, lines: 5 })
      return String(peek?.[0]?.output ?? '').includes('BENCH_CLI_READY')
    }, 10000)
    await observer.rpc('shutdown')
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, 10000)
    rmSync(join(sandbox.root, 'kernel-probe.json'), { force: true })
    rmSync(join(sandbox.root, 'main-ready.json'), { force: true })
    return {
      kernel_bootstrap_ready_ms: round(readyAt - spawnAt),
      kernel_rpc_snapshot_p50_ms: round(percentile(rpcSamples, 50)),
      kernel_rpc_snapshot_p95_ms: round(percentile(rpcSamples, 95)),
      taskId: task.id,
      rootId: root.id,
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (platform() === 'win32') {
          spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
        } else {
          process.kill(-child.pid, 'SIGKILL')
        }
      } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// Phase 2: Electron app lifecycle + renderer instrumentation
// ---------------------------------------------------------------------------

const resolveElectronBinary = () => {
  const electronPkg = require('electron')
  if (typeof electronPkg === 'string') return electronPkg
  throw new Error('Could not resolve electron binary from node_modules/electron')
}

const launchElectron = (sandbox) => {
  const electronBin = resolveElectronBinary()
  const env = buildSandboxEnv(sandbox, {}, { keepWindowsProfile: true })
  const spawnAt = nowEpoch()
  const extraFlags =
    platform() === 'win32'
      ? [
          '--disable-backgrounding-occluded-windows',
          '--disable-renderer-backgrounding',
          '--disable-background-timer-throttling',
          // Session 0 has no interactive display compositor or hardware GPU.
          '--disable-gpu',
        ]
      : []
  const child = spawn(
    electronBin,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${sandbox.userData}`,
      '--disable-session-crashed-bubble',
      '--no-first-run',
      ...extraFlags,
      REPO_ROOT,
    ],
    { env, stdio: ['ignore', 'pipe', 'pipe'], detached: platform() !== 'win32', windowsHide: true }
  )
  let stderrTail = ''
  child.stderr?.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4000)
  })
  return { child, pgid: child.pid, spawnAt, getStderr: () => stderrTail }
}

const installRendererProbes = async (cdp) => {
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: RENDERER_PROBE_SOURCE })
  await cdp.send('Page.reload', { ignoreCache: false })
  await waitFor(async () => {
    try {
      return await cdp.eval(
        'Boolean(window.__bench && window.agentStudio && document.querySelector(".xterm"))'
      )
    } catch {
      return false
    }
  }, 20000)
  await cdp.eval('window.__benchStartFrames(); true')
}

const measureAppStartup = async (cdp, spawnAt) => {
  const mainReady = JSON.parse(readFileSync(join(cdp.sandbox.root, 'main-ready.json'), 'utf8'))
  const nav = await cdp.eval(`(async () => {
    let paints = performance.getEntriesByType('paint');
    if (!paints.some((p) => p.name === 'first-contentful-paint')) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 5000);
        const obs = new PerformanceObserver((list) => {
          if (list.getEntries().some((p) => p.name === 'first-contentful-paint')) {
            clearTimeout(timer);
            obs.disconnect();
            resolve();
          }
        });
        obs.observe({ type: 'paint', buffered: true });
      });
      paints = performance.getEntriesByType('paint');
    }
    const n = performance.getEntriesByType('navigation')[0];
    const fp = paints.find((p) => p.name === 'first-paint');
    const fcp = paints.find((p) => p.name === 'first-contentful-paint');
    return {
      timeOrigin: performance.timeOrigin,
      dcl: n ? n.domContentLoadedEventEnd : null,
      load: n ? n.loadEventEnd : null,
      fp: fp ? fp.startTime : null,
      fcp: fcp ? fcp.startTime : null,
    };
  })()`)
  return {
    electron_spawn_to_app_ready_ms: round(mainReady.readyAt - spawnAt),
    app_ready_to_dom_content_loaded_ms:
      nav.dcl !== null ? round(nav.timeOrigin + nav.dcl - mainReady.readyAt) : null,
    app_ready_to_first_paint_ms:
      nav.fp !== null ? round(nav.timeOrigin + nav.fp - mainReady.readyAt) : null,
    app_ready_to_first_contentful_paint_ms:
      nav.fcp !== null ? round(nav.timeOrigin + nav.fcp - mainReady.readyAt) : null,
    spawn_to_first_contentful_paint_ms:
      nav.fcp !== null ? round(nav.timeOrigin + nav.fcp - spawnAt) : null,
  }
}

const measureFirstTerminalFrame = async (cdp, rootId) => {
  return cdp.eval(`(async () => {
    const rootId = ${JSON.stringify(rootId)};
    await window.agentStudio.setActiveTerminal(rootId);
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    const tWrite = performance.now();
    let firstChunkAt = null;
    const unsub = window.agentStudio.onEvent((ev) => {
      if (ev.type !== 'terminal' || ev.node_id !== rootId) return;
      if (!ev.data.includes('FIRST_FRAME_MARK')) return;
      if (firstChunkAt === null) {
        firstChunkAt = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          resolveDone({ write_to_paint_ms: performance.now() - firstChunkAt });
        }));
      }
    });
    await window.agentStudio.terminalInput(rootId, 'PING FIRST_FRAME_MARK\\r');
    const res = await Promise.race([done, new Promise((r) => setTimeout(() => r(null), 5000))]);
    unsub();
    return { send_at: tWrite, ...(res || {}) };
  })()`)
}

// ---------------------------------------------------------------------------
// Phase 3: burst rendering & 50-node batch status updates
// ---------------------------------------------------------------------------

const measureBurstRender = async (cdp, observer, rootId, lines = 5000, lineBytes = 100) => {
  const tag = `${Date.now()}`
  const setup = await cdp.eval(`(() => {
    window.__burst = { tag: ${JSON.stringify(tag)}, firstAt: null, doneAt: null, paintAt: null, chunks: 0, bytes: 0 };
    const b = window.__burst;
    b.unsub = window.agentStudio.onEvent((ev) => {
      if (ev.type !== 'terminal' || ev.node_id !== ${JSON.stringify(rootId)}) return;
      if (b.doneAt !== null) return;
      if (b.firstAt === null) b.firstAt = performance.now();
      b.chunks += 1;
      b.bytes += ev.data.length;
      if (ev.data.includes('BURST_DONE_' + b.tag)) {
        b.doneAt = performance.now();
        requestAnimationFrame(() => requestAnimationFrame(() => {
          b.paintAt = performance.now();
        }));
      }
    });
    return true;
  })()`)
  if (!setup) throw new Error('Failed to install burst listener')
  const c0 = await cdp.eval(
    '({ commits: window.__bench.commits.length, lt: window.__bench.longTasks.length, fr: window.__bench.frames.length })'
  )
  const sendAt = nowEpoch()
  observer.sendInput(rootId, `BURST ${lines} ${lineBytes} ${tag}\r`)
  await waitFor(async () => cdp.eval('window.__burst.paintAt !== null'), 30000, 25).catch(
    async (err) => {
      const state = await cdp.eval(
        '({ ...window.__burst, unsub: undefined, visibility: document.visibilityState, frames: window.__bench.frames.length })'
      )
      throw new Error(`${err.message} in burst render: ${JSON.stringify(state)}`)
    }
  )
  const c1 = await cdp.eval(
    '({ commits: window.__bench.commits.length, lt: window.__bench.longTasks.length, fr: window.__bench.frames.length })'
  )
  const detail = await cdp.eval(`(() => {
    const b = window.__burst;
    b.unsub();
    const lts = window.__bench.longTasks.slice(${c0.lt}, ${c1.lt});
    const frames = window.__bench.frames.slice(${c0.fr}, ${c1.fr});
    const deltas = [];
    for (let i = 1; i < frames.length; i += 1) deltas.push(frames[i] - frames[i - 1]);
    return {
      first_to_done_ms: b.doneAt - b.firstAt,
      first_to_paint_ms: b.paintAt - b.firstAt,
      done_to_paint_ms: b.paintAt - b.doneAt,
      chunks: b.chunks,
      bytes_received: b.bytes,
      frames: deltas.length,
      avg_frame_ms: deltas.length ? deltas.reduce((s, x) => s + x, 0) / deltas.length : null,
      p95_frame_ms: deltas.sort((a, c) => a - c)[Math.floor(deltas.length * 0.95)] ?? null,
      long_task_count: lts.length,
      long_task_total_ms: lts.reduce((s, x) => s + x.d, 0),
      max_long_task_ms: lts.reduce((m, x) => Math.max(m, x.d), 0),
      react_commits: ${c1.commits - c0.commits},
    };
  })()`)
  return {
    lines,
    bytes_sent: lines * lineBytes,
    send_to_last_frame_paint_ms: round(nowEpoch() - sendAt),
    first_chunk_to_last_frame_paint_ms: round(detail.first_to_paint_ms),
    first_chunk_to_last_marker_ms: round(detail.first_to_done_ms),
    last_marker_to_paint_ms: round(detail.done_to_paint_ms),
    ipc_chunks: detail.chunks,
    bytes_received: detail.bytes_received,
    frames_rendered: detail.frames,
    avg_frame_interval_ms: round(detail.avg_frame_ms),
    p95_frame_interval_ms: round(detail.p95_frame_ms),
    long_task_count: detail.long_task_count,
    long_task_total_ms: round(detail.long_task_total_ms),
    max_long_task_ms: round(detail.max_long_task_ms),
    react_commits: detail.react_commits,
  }
}

const runStatusWave = async (cdp, observer, nodes, command, isTargetStatus) => {
  const start = nowEpoch()
  await cdp.eval(`(() => {
    window.__wave = {
      c0: window.__bench.commits.length,
      l0: window.__bench.longTasks.length,
      events: [],
    };
    return true;
  })()`)
  await Promise.all(
    nodes.map((n) => observer.rpc('terminal.input', { node_id: n.id, data: `${command}\r` }))
  )
  await waitFor(
    async () => {
      const tree = await observer.rpc('node.tree', { task_id: nodes[0].task_id })
      return tree.nodes.every(isTargetStatus) ? true : null
    },
    8000,
    50
  )
  const kernelMs = nowEpoch() - start
  await sleep(250)
  const stats = await cdp.eval(`(() => {
    const w = window.__wave;
    const commits = window.__bench.commits.slice(w.c0);
    const lts = window.__bench.longTasks.slice(w.l0);
    const durations = w.events.map((t) => {
      const first = commits.find((c) => c.t >= t);
      return first ? first.t - t : null;
    }).filter((x) => x !== null);
    return {
      events: w.events,
      first_event: w.events.length ? Math.min(...w.events) : null,
      last_commit: commits.length ? Math.max(...commits.map((c) => c.t)) : null,
      react_commits: commits.length,
      event_to_commit_ms: durations,
      long_task_count: lts.length,
      long_task_total_ms: lts.reduce((s, x) => s + x.d, 0),
      max_long_task_ms: lts.reduce((m, x) => Math.max(m, x.d), 0),
    };
  })()`)
  const durations = stats.event_to_commit_ms
  const settleMs =
    stats.first_event !== null && stats.last_commit !== null
      ? Math.max(0, stats.last_commit - stats.first_event)
      : null
  return {
    kernel_detect_ms: round(kernelMs),
    renderer_events: stats.events.length,
    react_commits: stats.react_commits,
    event_to_commit_p50_ms: round(percentile(durations, 50)),
    event_to_commit_p95_ms: round(percentile(durations, 95)),
    first_event_to_last_commit_ms: round(settleMs),
    long_task_count: stats.long_task_count,
    long_task_total_ms: round(stats.long_task_total_ms),
    max_long_task_ms: round(stats.max_long_task_ms),
  }
}

const measureBatchNodeStatus = async (cdp, observer, nodes) => {
  await cdp.eval(`(() => {
    window.__nodesUnsub?.();
    window.__nodesUnsub = window.agentStudio.onEvent((ev) => {
      if (ev.type === 'nodes' && window.__wave) window.__wave.events.push(performance.now());
    });
    return true;
  })()`)
  const totalStart = nowEpoch()
  const busy = await runStatusWave(
    cdp,
    observer,
    nodes,
    'BUSY',
    (n) => n.status === 'running' || n.status === 'busy'
  )
  const idle = await runStatusWave(cdp, observer, nodes, 'IDLE', (n) => n.status === 'idle')
  await cdp.eval('window.__nodesUnsub?.(); true')
  return {
    node_count: nodes.length,
    total_roundtrip_ms: round(nowEpoch() - totalStart),
    busy,
    idle,
  }
}

// ---------------------------------------------------------------------------
// Phase 4: concurrency levels (N = 1 / 20 / 50 real PTYs)
// ---------------------------------------------------------------------------

const scaleNodesTo = async (observer, taskId, parentId, targetCount) => {
  const tree = await observer.rpc('node.tree', { task_id: taskId })
  const existing = tree.nodes
  const missing = targetCount - existing.length
  const created = [...existing]
  const batchSize = 5
  for (let i = 0; i < missing; i += batchSize) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(batchSize, missing - i) }, (_, k) =>
        observer.rpc('node.recruit', {
          task_id: taskId,
          parent: parentId,
          name: `w${existing.length + i + k + 1}`,
          preset_id: 'bench-cli',
          start: true,
        })
      )
    )
    created.push(...batch)
  }
  await waitFor(
    async () => {
      const pidFiles = existsSync(observer.sandbox.pids) ? readdirSync(observer.sandbox.pids) : []
      return pidFiles.length >= targetCount ? true : null
    },
    30000,
    100
  )
  await waitFor(
    async () => {
      const t = await observer.rpc('node.tree', { task_id: taskId })
      return t.nodes.length >= targetCount &&
        t.nodes.every((n) => n.status === 'idle' || n.status === 'running')
        ? true
        : null
    },
    30000,
    100
  )
  const recruited = created.slice(existing.length)
  let lastPeekSample = null
  await waitFor(
    async () => {
      const peeks = await Promise.all(
        recruited.map((n) =>
          observer.rpc('node.peek', { task_id: taskId, target: n.id, lines: 10 })
        )
      )
      lastPeekSample = peeks.find((p) => !p?.[0]?.output?.includes('BENCH_CLI_READY')) ?? peeks[0]
      return peeks.every((p) => p?.[0]?.output?.includes('BENCH_CLI_READY')) ? true : null
    },
    30000,
    100
  ).catch((err) => {
    throw new Error(
      `${err.message} waiting for BENCH_CLI_READY in node.peek; sample=${JSON.stringify(lastPeekSample)?.slice(0, 300)}`
    )
  })
  await sleep(platform() === 'win32' ? 2000 : 400)
  return created
}

const measureWindow = async (pgid, kernelProbe, observer, agentPids, durationMs = 5000) => {
  const pre = await fetchKernelMetrics(kernelProbe.probePort, true)
  const wsStart = observer.wsBytes
  const msgStart = observer.wsMessages
  const p0 = sampleProcesses(pgid, kernelProbe.pid, agentPids)
  await sleep(durationMs)
  const p1 = sampleProcesses(pgid, kernelProbe.pid, agentPids)
  const post = await fetchKernelMetrics(kernelProbe.probePort, false)
  const proc = diffProcessWindow(p0, p1)
  return {
    rss_mb: proc.rss_mb,
    cpu_pct: proc.cpu_pct,
    kernel_heap_used_mb: round(post.heap_used_bytes / (1024 * 1024)),
    kernel_heap_total_mb: round(post.heap_total_bytes / (1024 * 1024)),
    kernel_external_mb: round(post.external_bytes / (1024 * 1024)),
    kernel_array_buffers_mb: round(post.array_buffers_bytes / (1024 * 1024)),
    kernel_elu_utilization: round(post.elu_utilization, 4),
    event_loop_delay_p50_ms: round(post.eld_p50_ms),
    event_loop_delay_p95_ms: round(post.eld_p95_ms),
    event_loop_delay_p99_ms: round(post.eld_p99_ms),
    event_loop_delay_max_ms: round(post.eld_max_ms),
    ws_broadcast_bytes_per_sec: round((observer.wsBytes - wsStart) / proc.wall_sec, 0),
    ws_broadcast_messages_per_sec: round((observer.wsMessages - msgStart) / proc.wall_sec, 1),
    pty_read_bytes_per_sec: round((post.pty_pipe_bytes ?? 0) / proc.wall_sec, 0),
    pty_read_chunks_per_sec: round((post.pty_pipe_chunks ?? 0) / proc.wall_sec, 1),
    cpu_sample_span_ms: round(post.now - pre.now, 0),
  }
}

const measureInputEcho = async (cdp, observer, rootId, samples = 25) => {
  const wsLatencies = []
  for (let i = 0; i < samples; i += 1) {
    const token = `ws${Date.now()}_${i}`
    const t0 = performance.now()
    await new Promise((resolveEcho) => {
      const onEvent = (ev) => {
        if (ev.type === 'terminal' && ev.node_id === rootId && ev.data.includes(`PONG[${token}]`)) {
          observer.listeners.delete(onEvent)
          wsLatencies.push(performance.now() - t0)
          resolveEcho()
        }
      }
      observer.listeners.add(onEvent)
      observer.sendInput(rootId, `PING ${token}\r`)
    })
    await sleep(25)
  }
  const uiLatencies = await cdp.eval(`(async () => {
    const rootId = ${JSON.stringify(rootId)};
    const out = [];
    for (let i = 0; i < ${samples}; i += 1) {
      const token = 'ui' + Date.now() + '_' + i;
      const t0 = performance.now();
      await new Promise((resolveOne) => {
        let seen = false;
        const unsub = window.agentStudio.onEvent((ev) => {
          if (seen || ev.type !== 'terminal' || ev.node_id !== rootId) return;
          if (!ev.data.includes('PONG[' + token + ']')) return;
          seen = true;
          unsub();
          requestAnimationFrame(() => requestAnimationFrame(() => {
            out.push(performance.now() - t0);
            resolveOne();
          }));
        });
        window.agentStudio.terminalInput(rootId, 'PING ' + token + '\\r');
      });
      await new Promise((r) => setTimeout(r, 25));
    }
    return out;
  })()`)
  return {
    samples,
    kernel_ws_p50_ms: round(percentile(wsLatencies, 50)),
    kernel_ws_p95_ms: round(percentile(wsLatencies, 95)),
    ui_paint_p50_ms: round(percentile(uiLatencies, 50)),
    ui_paint_p95_ms: round(percentile(uiLatencies, 95)),
  }
}

const measureConcurrencyLevel = async ({
  level,
  observer,
  cdp,
  pgid,
  kernelProbe,
  nodes,
  rootId,
  taskId,
}) => {
  observer.subscribeTerminal(rootId)
  const agentPids = nodes
    .map((n) => {
      const file = join(observer.sandbox.pids, `${n.id}.pid`)
      return existsSync(file) ? Number(readFileSync(file, 'utf8').trim()) : 0
    })
    .filter((pid) => pid > 0)

  const idle5s = await measureWindow(pgid, kernelProbe, observer, agentPids, 5000)

  const streamerIds = [
    rootId,
    ...nodes
      .filter((n) => n.id !== rootId)
      .slice(0, 3)
      .map((n) => n.id),
  ]
  for (const id of streamerIds) observer.sendInput(id, 'RATE 50000\r')
  await sleep(300)
  const active5s = await measureWindow(pgid, kernelProbe, observer, agentPids, 5000)
  const inputEcho = await measureInputEcho(cdp, observer, rootId, 25)
  for (const id of streamerIds) observer.sendInput(id, 'STOP\r')
  await sleep(400)

  const snapSamples = []
  for (let i = 0; i < 15; i += 1) {
    const t0 = performance.now()
    await observer.rpc('snapshot')
    snapSamples.push(performance.now() - t0)
  }
  return {
    nodes: level,
    active_streamers: streamerIds.length,
    rss_mb: active5s.rss_mb,
    idle_5s: idle5s,
    active_5s: active5s,
    input_echo: inputEcho,
    snapshot_rpc_p50_ms: round(percentile(snapSamples, 50)),
    snapshot_rpc_p95_ms: round(percentile(snapSamples, 95)),
    _taskId: taskId,
  }
}

// ---------------------------------------------------------------------------
// Run orchestration & aggregation
// ---------------------------------------------------------------------------

const stopProcessGroup = async (pgid, child) => {
  if (platform() === 'win32') {
    if (child.pid)
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
    return
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    try {
      process.kill(-pgid, signal)
    } catch {
      return
    }
    const exited = await Promise.race([
      new Promise((r) => child.once('exit', () => r(true))),
      sleep(3000).then(() => false),
    ])
    if (exited) break
  }
}

const marginalRssPerNode = (levels, key) => {
  if (levels.length < 2) return null
  const first = levels[0]
  const last = levels[levels.length - 1]
  return round((last.rss_mb[key] - first.rss_mb[key]) / (last.nodes - first.nodes))
}

const readHostCpuLoadPct = () => {
  if (platform() !== 'win32') return null
  const psExe = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  const res = spawnSync(
    psExe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '(Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
    ],
    { encoding: 'utf8', windowsHide: true }
  )
  const val = Number(res.stdout.trim())
  return Number.isFinite(val) ? round(val) : null
}

const measurePass = async (sandbox, boot, app, session) => {
  const hostCpuLoadPct = readHostCpuLoadPct()
  const kernelProbe = await waitFor(() => {
    if (!existsSync(join(sandbox.root, 'kernel-probe.json'))) return null
    const parsed = JSON.parse(readFileSync(join(sandbox.root, 'kernel-probe.json'), 'utf8'))
    return parsed.controlPort ? parsed : null
  }, 20000).catch((err) => {
    throw new Error(`${err.message} waiting for kernel probe\nElectron stderr:\n${app.getStderr()}`)
  })
  await waitFor(() => existsSync(join(sandbox.root, 'main-ready.json')), 20000)
  const { cdp } = await waitForRendererCdp(sandbox, app.getStderr)
  session.cdp = cdp
  cdp.sandbox = sandbox
  await waitFor(async () => {
    try {
      return await cdp.eval('Boolean(window.agentStudio && document.querySelector(".xterm"))')
    } catch {
      return false
    }
  }, 20000)
  const appStartup = await measureAppStartup(cdp, app.spawnAt)
  const firstFrame = await measureFirstTerminalFrame(cdp, boot.rootId)
  await installRendererProbes(cdp)

  const observer = new KernelObserver(
    `http://127.0.0.1:${kernelProbe.controlPort}`,
    kernelProbe.masterToken
  )
  session.observer = observer
  observer.sandbox = sandbox
  await observer.connectWs(boot.rootId)

  const burst = await measureBurstRender(cdp, observer, boot.rootId)
  const concurrencyLevels = []
  let nodes = [{ id: boot.rootId, task_id: boot.taskId }]
  for (const level of boot.levels) {
    nodes = await scaleNodesTo(observer, boot.taskId, boot.rootId, level)
    const measured = await measureConcurrencyLevel({
      level,
      observer,
      cdp,
      pgid: app.pgid,
      kernelProbe,
      nodes,
      rootId: boot.rootId,
      taskId: boot.taskId,
    })
    delete measured._taskId
    concurrencyLevels.push(measured)
  }
  const batchStatus = nodes.length >= 50 ? await measureBatchNodeStatus(cdp, observer, nodes) : null
  return {
    loadavg: loadavg().map((n) => round(n)),
    host_cpu_load_pct: hostCpuLoadPct,
    startup: {
      kernel_bootstrap_ready_ms: boot.kernel_bootstrap_ready_ms,
      kernel_rpc_snapshot_p50_ms: boot.kernel_rpc_snapshot_p50_ms,
      kernel_rpc_snapshot_p95_ms: boot.kernel_rpc_snapshot_p95_ms,
      ...appStartup,
      xterm_first_write_to_paint_ms: round(firstFrame?.write_to_paint_ms),
    },
    render: { burst_5000_lines: burst, nodes_50_batch_status: batchStatus },
    concurrency: {
      levels: concurrencyLevels,
      marginal_rss_per_node_mb: marginalRssPerNode(concurrencyLevels, 'framework_total'),
      marginal_kernel_rss_per_node_mb: marginalRssPerNode(concurrencyLevels, 'kernel'),
      marginal_renderer_rss_per_node_mb: marginalRssPerNode(concurrencyLevels, 'renderer'),
    },
  }
}

const cleanupPass = async (sandbox, app, session) => {
  session.observer?.close()
  if (session.cdp) {
    try {
      await Promise.race([session.cdp.send('Browser.close'), sleep(2500)])
    } catch {}
    session.cdp.close()
  }
  await stopProcessGroup(app.pgid, app.child)
  const leftoverAgents = existsSync(sandbox.pids) ? readdirSync(sandbox.pids) : []
  for (const file of leftoverAgents) {
    const pid = Number(readFileSync(join(sandbox.pids, file), 'utf8').trim())
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
  }
}

const runSinglePass = async (levels, keepSandbox) => {
  const sandbox = createSandbox()
  const boot = { ...(await setupWorkspaceViaKernel(sandbox)), levels }
  const app = launchElectron(sandbox)
  const session = { cdp: null, observer: null }
  try {
    return await measurePass(sandbox, boot, app, session)
  } finally {
    await cleanupPass(sandbox, app, session)
    if (!keepSandbox) safeRmSync(sandbox.root)
  }
}

const gitInfo = (overrideCommit = '') => {
  try {
    const commit =
      overrideCommit ||
      spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      }).stdout.trim() ||
      'unknown'
    const dirty = overrideCommit
      ? false
      : spawnSync('git', ['status', '--porcelain'], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        }).stdout.trim().length > 0
    return { commit, dirty }
  } catch {
    return { commit: overrideCommit || 'unknown', dirty: false }
  }
}

const collectLeafPaths = (obj, prefix = '', out = []) => {
  for (const [key, val] of Object.entries(obj ?? {})) {
    if (key.startsWith('_')) continue
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof val === 'number') out.push(path)
    else if (Array.isArray(val)) {
      val.forEach((item, idx) => {
        if (typeof item === 'number') out.push(`${path}[${idx}]`)
        else if (item && typeof item === 'object') collectLeafPaths(item, `${path}[${idx}]`, out)
      })
    } else if (val && typeof val === 'object') collectLeafPaths(val, path, out)
  }
  return out
}

const getByPath = (obj, path) => {
  const normalized = path.replace(/\[(\d+)\]/g, '.$1')
  return normalized.split('.').reduce((acc, key) => (acc == null ? undefined : acc[key]), obj)
}

const setByPath = (obj, path, value) => {
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.')
  let cur = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const key = parts[i]
    const nextKey = parts[i + 1]
    if (cur[key] === undefined) cur[key] = /^\d+$/.test(nextKey) ? [] : {}
    cur = cur[key]
  }
  cur[parts[parts.length - 1]] = value
}

const summarizeRuns = (runs) => {
  if (runs.length === 1) return runs[0]
  const summary = {}
  for (const path of collectLeafPaths(runs[0])) {
    const vals = runs.map((r) => getByPath(r, path)).filter((v) => typeof v === 'number')
    if (vals.length > 0) setByPath(summary, path, round(median(vals)))
  }
  return summary
}

const main = async () => {
  const args = parseArgs(process.argv.slice(2))
  if (platform() === 'win32' && process.cwd().startsWith('\\\\')) {
    process.chdir(REPO_ROOT)
  }
  if (!existsSync(KERNEL_ENTRY) || !existsSync(join(REPO_ROOT, 'out', 'renderer', 'index.html'))) {
    throw new Error('Build output missing in out/. Run `pnpm build` first.')
  }
  const lock = await acquireBenchLock(
    args.lockDir,
    `bench-runtime runs=${args.runs} levels=${args.levels.join(',')}`
  )
  const runs = []
  try {
    for (let i = 0; i < args.runs; i += 1) {
      const started = Date.now()
      const result = await runSinglePass(args.levels, args.keepSandbox)
      result.elapsed_ms = Date.now() - started
      runs.push(result)
      console.log(
        `[run ${i + 1}/${args.runs}] kernel boot=${result.startup.kernel_bootstrap_ready_ms}ms, FCP=${result.startup.spawn_to_first_contentful_paint_ms}ms, burst=${result.render.burst_5000_lines.first_chunk_to_last_frame_paint_ms}ms, marginal RSS=${result.concurrency.marginal_rss_per_node_mb}MB/node (loadavg=${result.loadavg.join(' ')})`
      )
    }
  } finally {
    releaseBenchLock(lock)
  }
  const medians = summarizeRuns(runs)
  const report = {
    measured_at: new Date().toISOString(),
    host: {
      hostname: hostname(),
      platform: platform(),
      arch: arch(),
      cpu: cpus()[0]?.model ?? 'unknown',
      cores: cpus().length,
      total_mem_bytes: totalmem(),
      node: process.version,
    },
    git: gitInfo(args.commit),
    runs_count: runs.length,
    medians,
    runs,
  }
  if (args.baseline && existsSync(args.baseline)) {
    const base = JSON.parse(readFileSync(args.baseline, 'utf8'))
    const baseRoot = base.medians ?? base
    report.vs_baseline = {}
    for (const path of collectLeafPaths(medians)) {
      const b = getByPath(baseRoot, path)
      const c = getByPath(medians, path)
      if (typeof b === 'number' && typeof c === 'number' && b !== 0) {
        report.vs_baseline[path] = round(c / b, 4)
      }
    }
  }
  if (args.out) writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`)
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
