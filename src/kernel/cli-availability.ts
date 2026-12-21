import { CLI_NOT_INSTALLED_CODE, installHintForBrand } from '../shared/cli-installation.ts'
import type { CommandPreset, ResolvedLaunch } from '../shared/types.ts'
import {
  buildCliProbeEnv,
  type CliProbeTarget,
  findCliExecutable,
  pathSeparatorFor,
  presetProbeTarget,
  readExtraPath,
  startupCommandProbeTarget,
} from './cli-probe.ts'
import { resolveInLoginShell } from './cli-shell-resolve.ts'
import { readEnvPathKey } from './paths.ts'
import { StudioRpcError } from './rpc-error.ts'

export { buildCliProbeEnv, type CliProbeTarget, findCliExecutable } from './cli-probe.ts'

const DEFAULT_TTL_MS = 5000

export class CliNotInstalledError extends StudioRpcError {
  readonly command: string

  constructor(input: { command: string; label: string; installHint?: string }) {
    const hint = input.installHint?.trim() || undefined
    super(
      `CLI "${input.command}" (${input.label}) is not installed or not on PATH.${hint ? ` ${hint}` : ''}`,
      { code: CLI_NOT_INSTALLED_CODE, installHint: hint }
    )
    this.name = 'CliNotInstalledError'
    this.command = input.command
  }
}

export interface CliAvailabilityDeps {
  getUserPath: (options?: { force?: boolean }) => Promise<string>
  env?: () => NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  ttlMs?: number
  now?: () => number
  probeExecutable?: typeof findCliExecutable
  shellResolve?: typeof resolveInLoginShell
}

export interface NodeCliAvailabilityInput {
  preset?: CommandPreset | null
  launch?: Pick<ResolvedLaunch, 'command' | 'env' | 'brand'>
  startupCommand?: string | null
  presets: CommandPreset[]
  cwd?: string
  label?: string
  // Set false for read-only checks (e.g. default install action) so they never suppress the
  // `changed` flag of the next `refreshPresets` broadcast.
  recordPresetStatus?: boolean
}

export interface NodeCliAvailability {
  installed: boolean
  token: string | null
  install_hint?: string
  unverifiable: boolean
  label: string
}

export class CliAvailability {
  private readonly cache = new Map<string, { installed: boolean; expiresAt: number }>()
  private readonly presetStatus = new Map<string, boolean>()
  private readonly platform: NodeJS.Platform
  private readonly ttlMs: number
  private readonly now: () => number
  private refreshSeq = 0
  private forcedSeq = 0
  private forcedDiscovery: Promise<string> | null = null

  constructor(private readonly deps: CliAvailabilityDeps) {
    this.platform = deps.platform ?? process.platform
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS
    this.now = deps.now ?? Date.now
  }

  // `keepPresetStatus` lets preset edits keep showing the last known status until the background
  // reprobe finishes, instead of broadcasting `installed: undefined` and then broadcasting again.
  invalidate(presetId?: string, options: { keepPresetStatus?: boolean } = {}): void {
    this.cache.clear()
    if (options.keepPresetStatus) return
    if (presetId === undefined) this.presetStatus.clear()
    else this.presetStatus.delete(presetId)
  }

  getUserPath(options?: { force?: boolean }): Promise<string> {
    return this.deps.getUserPath(options)
  }

  private composePath(userPath: string, extraPath?: string): string {
    const env = buildCliProbeEnv({
      userPath,
      extraPath,
      baseEnv: this.deps.env?.(),
      platform: this.platform,
    })
    return env[readEnvPathKey(env, this.platform)] ?? ''
  }

  private probeEnv(userPath: string, target: CliProbeTarget): NodeJS.ProcessEnv {
    const env = buildCliProbeEnv({
      userPath,
      extraPath: target.prependPath,
      baseEnv: this.deps.env?.(),
      platform: this.platform,
    })
    if (target.replacePath !== undefined) {
      env[readEnvPathKey(env, this.platform)] = target.replacePath
    }
    return env
  }

  private probe(
    target: CliProbeTarget,
    userPath: string,
    options: { bypassCache: boolean }
  ): boolean {
    if (target.unverifiable || !target.token) return true
    const env = this.probeEnv(userPath, target)
    const effectivePath = env[readEnvPathKey(env, this.platform)] ?? ''
    const key = `${this.platform}\0${target.token}\0${effectivePath}\0${target.cwd ?? ''}`
    const now = this.now()
    const cached = this.cache.get(key)
    if (!options.bypassCache && cached && cached.expiresAt > now) return cached.installed
    const findExecutable = this.deps.probeExecutable ?? findCliExecutable
    const installed = findExecutable(target.token, env, this.platform, target.cwd) !== null
    this.cache.set(key, { installed, expiresAt: now + this.ttlMs })
    return installed
  }

  // Sync decoration for snapshots and `presets` broadcasts: uses only the last probe result so it
  // never blocks; `installed` stays undefined until the first probe completes.
  decoratePresets(presets: readonly CommandPreset[]): CommandPreset[] {
    return presets.map((preset) => {
      const hint = installHintForBrand(preset.base_preset_id ?? preset.id)
      const installed = this.presetStatus.get(preset.id)
      return {
        ...preset,
        ...(installed !== undefined ? { installed } : {}),
        ...(hint ? { install_hint: hint } : {}),
      }
    })
  }

  // Accepts a table reader so `preset.list({ refresh: true })` reads the latest presets AFTER
  // login PATH discovery instead of returning a snapshot taken before a slow shell probe.
  async refreshPresets(
    presetsOrReader: readonly CommandPreset[] | (() => readonly CommandPreset[]),
    options: { refresh?: boolean } = {}
  ): Promise<{ presets: CommandPreset[]; changed: boolean }> {
    const readPresets = () =>
      typeof presetsOrReader === 'function' ? presetsOrReader() : presetsOrReader
    const force = options.refresh === true
    const seq = ++this.refreshSeq
    const forcedRun = force ? ++this.forcedSeq : 0
    let userPath: string
    if (force) {
      const discovery = this.deps.getUserPath({ force: true })
      this.forcedDiscovery = discovery
      try {
        userPath = await discovery
      } finally {
        if (this.forcedDiscovery === discovery) this.forcedDiscovery = null
      }
    } else {
      // Wait for an in-flight forced login PATH discovery so concurrent reads and post-upsert
      // reprobes observe the refreshed PATH instead of racing it with stale cached results.
      if (this.forcedDiscovery) await this.forcedDiscovery.catch(() => '')
      userPath = await this.deps.getUserPath()
    }
    // Everything after `await` is synchronous, so checking staleness here keeps both the TTL cache
    // and `presetStatus` consistent: a forced run is only superseded by a newer forced run, a
    // cached run by any newer run.
    const stale = force ? forcedRun !== this.forcedSeq : seq !== this.refreshSeq
    if (stale) {
      // Follow the newest forced login PATH discovery (its synchronous probe runs first in
      // promise-reaction order, then clears or replaces `forcedDiscovery`), so even 3+ overlapping
      // forced refreshes never read pre-refresh status. Terminates: each step awaits a newer run.
      while (force && this.forcedDiscovery) {
        await this.forcedDiscovery.catch(() => '')
      }
      return { presets: this.decoratePresets(readPresets()), changed: false }
    }
    const presets = readPresets()
    const results = presets.map((preset) => {
      const target = presetProbeTarget(preset, this.platform)
      return [preset.id, this.probe(target, userPath, { bypassCache: force })] as const
    })
    let changed = false
    for (const [id, installed] of results) {
      if (this.presetStatus.get(id) !== installed) changed = true
      this.presetStatus.set(id, installed)
    }
    return { presets: this.decoratePresets(presets), changed }
  }

  private resolveNodeTarget(input: NodeCliAvailabilityInput, userPath: string): CliProbeTarget {
    const pathSep = pathSeparatorFor(this.platform)
    const startupCommand = input.startupCommand?.trim()
    if (startupCommand) {
      const env = input.launch?.env ?? input.preset?.env
      const brand = input.launch?.brand ?? input.preset?.base_preset_id ?? input.preset?.id ?? null
      return startupCommandProbeTarget({
        startupCommand,
        presets: input.presets,
        fallbackBrand: brand,
        fallbackEnv: env,
        cwd: input.cwd,
        composedPath: this.composePath(userPath, readExtraPath(env, pathSep)),
        platform: this.platform,
      })
    }
    // `launch.command` / `preset.command` is passed verbatim to nodePty.spawn (no shell), so paths
    // with spaces must never be re-split.
    if (input.launch) {
      const token = input.launch.command.trim() || null
      return {
        token,
        label: input.label ?? input.launch.brand,
        hint: installHintForBrand(input.launch.brand),
        prependPath: readExtraPath(input.launch.env, pathSep),
        cwd: input.cwd,
        unverifiable: !token,
      }
    }
    if (input.preset) return { ...presetProbeTarget(input.preset, this.platform), cwd: input.cwd }
    return { token: null, label: input.label ?? '', unverifiable: true }
  }

  // Single judgment shared by `PtyManager.start()` and the `createTask`/`recruit`/handoff
  // pre-checks. Always probes fresh (login PATH stays cached, filesystem stat is cheap) so a CLI
  // installed seconds ago is never rejected by a stale negative TTL entry; `startup_command`
  // misses fall back to the login shell so functions/aliases (e.g. `nvm`) are not blocked.
  async getNodeCliAvailability(input: NodeCliAvailabilityInput): Promise<NodeCliAvailability> {
    const userPath = await this.deps.getUserPath()
    const target = this.resolveNodeTarget(input, userPath)
    let installed = this.probe(target, userPath, { bypassCache: true })
    if (!installed && target.allowShellFallback && target.token) {
      const resolved = await (this.deps.shellResolve ?? resolveInLoginShell)(
        target.token,
        this.probeEnv(userPath, target),
        this.platform,
        { cwd: target.cwd }
      )
      // null = shell timed out / unavailable: fail open rather than block a valid startup command.
      installed = resolved !== false
    }
    if (!input.startupCommand?.trim() && input.preset && input.recordPresetStatus !== false) {
      this.presetStatus.set(input.preset.id, installed)
    }
    return {
      installed,
      token: target.token,
      ...(target.hint ? { install_hint: target.hint } : {}),
      unverifiable: Boolean(target.unverifiable || !target.token),
      label: target.label,
    }
  }

  async assertNodeCliInstalled(input: NodeCliAvailabilityInput): Promise<void> {
    const result = await this.getNodeCliAvailability(input)
    if (result.installed || !result.token) return
    throw new CliNotInstalledError({
      command: result.token,
      label: result.label,
      installHint: result.install_hint,
    })
  }
}
