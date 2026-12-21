import { useSyncExternalStore } from 'react'
import type { CliInstallAction, CliInstallJob, CommandPreset } from '../../shared/types.ts'
import { api } from './api.ts'
import { describeCliInstallOutcome } from './cli-install-view.ts'
import { refreshPresets } from './store-presets.ts'

export interface CliInstallToast {
  success: (message: string) => void
  error: (message: string) => void
}

export type CliInstallJobsMap = Readonly<Record<string, CliInstallJob>>

export interface CliInstallSnapshot {
  jobs: CliInstallJobsMap
  /** Presets whose `preset.install` RPC is still in flight (before `running` lands). */
  pending: ReadonlySet<string>
}

const isTerminal = (job: CliInstallJob) => job.status !== 'running'
const runKey = (job: Pick<CliInstallJob, 'preset_id' | 'started_at'>) =>
  `${job.preset_id}:${job.started_at}`

const sameJobSnapshot = (a: CliInstallJob | undefined, b: CliInstallJob): boolean =>
  Boolean(
    a &&
      a.status === b.status &&
      a.started_at === b.started_at &&
      a.finished_at === b.finished_at &&
      a.error === b.error &&
      a.output === b.output
  )

const isStaleJob = (prev: CliInstallJob | undefined, job: CliInstallJob): boolean => {
  if (!prev) return false
  if (job.started_at < prev.started_at) return true
  // A late `running` RPC reply must never regress a run already finished via WS.
  return job.started_at === prev.started_at && isTerminal(prev) && !isTerminal(job)
}

/** Local `running` jobs missing from a fresh `preset.installStatus` (e.g. kernel restarted mid-run). */
export const selectInterruptedJobs = (
  jobs: CliInstallJobsMap,
  hydrated: readonly CliInstallJob[],
  pending: ReadonlySet<string>
): CliInstallJob[] => {
  const seen = new Set(hydrated.map((job) => job?.preset_id))
  return Object.values(jobs).filter(
    (job) => job.status === 'running' && !seen.has(job.preset_id) && !pending.has(job.preset_id)
  )
}

/**
 * Module-level CLI install job store: survives closing Settings or switching tabs. Initial hydration
 * seeds history silently; toasts fire only when a run is observed leaving `running` (live WS, fast WS
 * before the RPC reply, or reconnect hydration of a run seen running), at most once per run.
 */
export const createCliInstallStore = (deps: {
  installPreset: (id: string, action?: CliInstallAction) => Promise<CliInstallJob>
  listPresetInstalls: () => Promise<CliInstallJob[]>
  onSucceeded?: () => void
}) => {
  let snapshot: CliInstallSnapshot = { jobs: {}, pending: new Set() }
  let toast: CliInstallToast | null = null
  const listeners = new Set<() => void>()
  const presetNames = new Map<string, string>()
  const pendingStarts = new Set<string>()
  const toastedRuns = new Set<string>()
  const dismissedRuns = new Set<string>()

  const publish = (jobs: Record<string, CliInstallJob> = snapshot.jobs) => {
    snapshot = { jobs, pending: new Set(pendingStarts) }
    for (const listener of [...listeners]) listener()
  }

  const notifyOutcome = (job: CliInstallJob) => {
    const key = runKey(job)
    if (toastedRuns.has(key)) return
    toastedRuns.add(key)
    const outcome = describeCliInstallOutcome(job, presetNames.get(job.preset_id) ?? job.preset_id)
    if (outcome.kind === 'success') toast?.success(outcome.message)
    else toast?.error(outcome.message)
  }

  const applyJob = (job: CliInstallJob, source: 'hydrate' | 'live', silent = false) => {
    if (!job || typeof job.preset_id !== 'string' || !job.preset_id) return
    if (source === 'hydrate' && dismissedRuns.has(runKey(job))) return
    const prev = snapshot.jobs[job.preset_id]
    if (isStaleJob(prev, job)) return
    const wasRunning = prev?.status === 'running' && prev.started_at === job.started_at
    const startedHere = pendingStarts.has(job.preset_id)
    const changed = !sameJobSnapshot(prev, job)
    const pendingCleared = isTerminal(job) && pendingStarts.delete(job.preset_id)
    if (changed) publish({ ...snapshot.jobs, [job.preset_id]: job })
    else if (pendingCleared) publish()
    if (!isTerminal(job) || silent) return
    if (changed && job.status === 'succeeded' && (source === 'live' || wasRunning)) {
      deps.onSucceeded?.()
    }
    if (wasRunning || startedHere) notifyOutcome(job)
  }

  const isRunning = (presetId: string) => snapshot.jobs[presetId]?.status === 'running'

  const start = async (presetId: string, action: CliInstallAction): Promise<void> => {
    if (isRunning(presetId) || pendingStarts.has(presetId)) return
    pendingStarts.add(presetId)
    publish()
    try {
      applyJob(await deps.installPreset(presetId, action), 'live')
    } catch (err) {
      if (!isRunning(presetId)) toast?.error(err instanceof Error ? err.message : String(err))
    } finally {
      // Clear once the RPC settles (applyJob already read `startedHere` for instant completions),
      // so a later kernel restart can detect the running job as interrupted.
      if (pendingStarts.delete(presetId)) publish()
    }
  }

  const hydrate = async (): Promise<void> => {
    let list: CliInstallJob[]
    try {
      list = await deps.listPresetInstalls()
    } catch {
      // Kernel may be restarting; WS events and the next reconnect re-hydrate.
      return
    }
    if (!Array.isArray(list)) return
    for (const job of list) applyJob(job, 'hydrate')
    // Fail forgotten in-flight jobs silently so their rows never spin forever.
    for (const local of selectInterruptedJobs(snapshot.jobs, list, pendingStarts)) {
      const verb = local.action === 'install' ? '安装' : '更新'
      const interrupted: CliInstallJob = {
        ...local,
        status: 'failed',
        finished_at: Date.now(),
        error: `${verb}已中断（内核已重启）`,
      }
      applyJob(interrupted, 'hydrate', true)
    }
  }

  return {
    getSnapshot: (): CliInstallSnapshot => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setToast: (next: CliInstallToast) => {
      toast = next
      return () => {
        if (toast === next) toast = null
      }
    },
    rememberPresets: (presets: readonly CommandPreset[]) => {
      for (const preset of presets) presetNames.set(preset.id, preset.display_name)
    },
    applyLive: (job: CliInstallJob) => applyJob(job, 'live'),
    hydrate,
    start,
    dismiss: (presetId: string) => {
      const current = snapshot.jobs[presetId]
      if (!current || !isTerminal(current)) return
      dismissedRuns.add(runKey(current))
      const rest = { ...snapshot.jobs }
      delete rest[presetId]
      publish(rest)
    },
  }
}

const store = createCliInstallStore({
  installPreset: (id, action) => api.installPreset(id, action),
  listPresetInstalls: () => api.listPresetInstalls(),
  onSucceeded: () => {
    void refreshPresets({ force: true })
  },
})

export const applyCliInstallEvent = (job: CliInstallJob): void => store.applyLive(job)
export const hydrateCliInstallJobs = (): Promise<void> => store.hydrate()
export const rememberCliInstallPresetNames = (presets: readonly CommandPreset[]): void =>
  store.rememberPresets(presets)
export const bindCliInstallToast = (toast: CliInstallToast): (() => void) => store.setToast(toast)
export const startCliInstall = (presetId: string, action: CliInstallAction): Promise<void> =>
  store.start(presetId, action)
export const dismissCliInstallJob = (presetId: string): void => store.dismiss(presetId)

export const useCliInstallJobs = () => {
  const { jobs, pending } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot
  )
  return { jobsByPreset: jobs, pendingPresetIds: pending, startCliInstall, dismissCliInstallJob }
}
