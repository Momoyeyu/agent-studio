import { CLI_NOT_INSTALLED_CODE, installHintForBrand } from '../shared/cli-installation.ts'
import type { AgentNode, CommandPreset, ResolvedLaunch } from '../shared/types.ts'
import {
  buildCliProbeEnv,
  type CliProbeTarget,
  findCliExecutable,
  pathSeparatorFor,
  presetProbeTarget,
  readEnvPathKey,
  readExtraPath,
  resolveInLoginShell,
  startupCommandProbeTarget,
} from './cli-probe.ts'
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

export class CliAvailability {
  private readonly cache = new Map<string, { installed: boolean; expiresAt: number }>()
  private readonly presetStatus = new Map<string, boolean>()
  private readonly platform: NodeJS.Platform
  private readonly ttlMs: number
  private readonly now: () => number
  private refreshSeq = 0
  private forcedSeq = 0
  private forcedInFlight = 0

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

  async refreshPresets(
    presets: readonly CommandPreset[],
    options: { refresh?: boolean } = {}
  ): Promise<{ presets: CommandPreset[]; changed: boolean }> {
    const force = options.refresh === true
    const seq = ++this.refreshSeq
    const forcedRun = force ? ++this.forcedSeq : 0
    if (force) this.forcedInFlight += 1
    let userPath: string
    try {
      userPath = await this.deps.getUserPath(force ? { force: true } : undefined)
    } finally {
      if (force) this.forcedInFlight -= 1
    }
    // A forced refresh is only superseded by a newer forced refresh; a cached read is superseded
    // by any newer refresh or an in-flight forced refresh. Everything after `await` is synchronous,
    // so checking staleness here keeps both the TTL cache and `presetStatus` consistent.
    const stale = force
      ? forcedRun !== this.forcedSeq
      : seq !== this.refreshSeq || this.forcedInFlight > 0
    if (stale) return { presets: this.decoratePresets(presets), changed: false }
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

  private buildStartupTarget(input: {
    startupCommand: string
    presets: CommandPreset[]
    brand?: string | null
    env?: Record<string, string>
    cwd?: string
    userPath: string
  }): CliProbeTarget {
    const extraPath = readExtraPath(input.env, pathSeparatorFor(this.platform))
    return startupCommandProbeTarget({
      startupCommand: input.startupCommand,
      presets: input.presets,
      fallbackBrand: input.brand,
      fallbackEnv: input.env,
      cwd: input.cwd,
      composedPath: this.composePath(input.userPath, extraPath),
      platform: this.platform,
    })
  }

  // Start-time checks always probe fresh (login PATH stays cached, filesystem stat is cheap) so a
  // CLI installed seconds ago is never rejected by a stale negative TTL entry. `startup_command`
  // misses fall back to the login shell so shell functions/aliases (e.g. `nvm`) are not blocked.
  private async assertTarget(target: CliProbeTarget, userPath: string): Promise<boolean> {
    let installed = this.probe(target, userPath, { bypassCache: true })
    if (!installed && target.allowShellFallback && target.token) {
      const resolved = await (this.deps.shellResolve ?? resolveInLoginShell)(
        target.token,
        this.probeEnv(userPath, target),
        this.platform
      )
      // null = shell timed out / unavailable: fail open rather than block a valid startup command.
      installed = resolved !== false
    }
    if (!installed && target.token) {
      throw new CliNotInstalledError({
        command: target.token,
        label: target.label,
        installHint: target.hint,
      })
    }
    return installed
  }

  async assertPresetLaunchable(input: {
    preset?: CommandPreset | null
    startupCommand?: string | null
    presets: CommandPreset[]
    cwd?: string
  }): Promise<void> {
    const userPath = await this.deps.getUserPath()
    const startupCommand = input.startupCommand?.trim()
    if (startupCommand) {
      await this.assertTarget(
        this.buildStartupTarget({
          startupCommand,
          presets: input.presets,
          brand: input.preset?.base_preset_id ?? input.preset?.id ?? null,
          env: input.preset?.env,
          cwd: input.cwd,
          userPath,
        }),
        userPath
      )
      return
    }
    if (!input.preset) return
    const target = { ...presetProbeTarget(input.preset, this.platform), cwd: input.cwd }
    this.presetStatus.set(input.preset.id, await this.assertTarget(target, userPath))
  }

  async assertNodeLaunchable(node: AgentNode, launch: ResolvedLaunch): Promise<void> {
    const userPath = await this.deps.getUserPath()
    const startupCommand = node.startup_command?.trim()
    if (startupCommand) {
      await this.assertTarget(
        this.buildStartupTarget({
          startupCommand,
          presets: [],
          brand: launch.brand,
          env: launch.env,
          cwd: node.cwd,
          userPath,
        }),
        userPath
      )
      return
    }
    // `launch.command` is passed verbatim to nodePty.spawn (no shell): never re-split on spaces.
    const token = launch.command.trim() || null
    const target: CliProbeTarget = {
      token,
      label: node.preset_id,
      hint: installHintForBrand(launch.brand),
      prependPath: readExtraPath(launch.env, pathSeparatorFor(this.platform)),
      cwd: node.cwd,
      unverifiable: !token,
    }
    await this.assertTarget(target, userPath)
  }
}
