import type { Project, Task } from '../../shared/types.ts'

export const resolveTaskLegacyRoot = (
  task: Task | null,
  project: Project | null
): string | null => {
  if (!task) return null
  const storageDir = task.storage_dir?.trim()
    ? task.storage_dir.replace(/\\/g, '/').replace(/\/$/, '')
    : null
  if (!storageDir) return project?.root_dir || null
  const suffix = `/.agent-studio/tasks/${task.id}`
  return storageDir.endsWith(suffix) ? storageDir.slice(0, -suffix.length) || '/' : null
}

export interface ClipboardPreviewScope {
  taskId: string
  storageDir: string | null
  legacyRoot: string | null
}

const CLIPBOARD_SUFFIX =
  /(?:^|[\\/])tasks[\\/]([A-Za-z0-9_-]+)[\\/]clipboard[\\/](\d{8}-\d{6}-[a-z0-9]{4,16}\.png)(?=$|[\s"'`),<>])/g
const LEGACY_CLIPBOARD =
  /(?:^|[\s"'`(@])\.agent-studio[\\/]tasks[\\/]([A-Za-z0-9_-]+)[\\/]clipboard[\\/](\d{8}-\d{6}-[a-z0-9]{4,16}\.png)(?=$|[\s"'`),<>])/g

export const extractClipboardPaths = (text: string, scope: ClipboardPreviewScope): string[] => {
  const root = scope.storageDir?.trim() ? scope.storageDir.replace(/[\\/]$/, '') : null
  if (!root && !scope.legacyRoot) return []
  const found = new Set<string>()
  for (const [, taskId, filename] of text.matchAll(root ? CLIPBOARD_SUFFIX : LEGACY_CLIPBOARD)) {
    if (taskId !== scope.taskId || !filename) continue
    const storageDir = root ?? `${scope.legacyRoot}/.agent-studio/tasks/${taskId}`
    found.add(`${storageDir}/clipboard/${filename}`)
  }
  return [...found]
}
