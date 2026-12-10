import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlink, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import {
  buildClipboardImageFileName,
  buildClipboardImageRelativePath,
  sanitizeClipboardTaskId,
} from '../shared/image-paste.ts'
import type { ClipboardImageResult } from '../shared/types.ts'

export interface PersistClipboardImageOptions {
  png: Buffer
  taskId?: unknown
  resolveProjectRoot: (taskId: string) => Promise<string | null> | string | null
  tempDir: string
  now?: Date
  randomPart?: string
}

export const ensureStudioGitignore = (projectRootDir: string): void => {
  const studioDir = join(projectRootDir, '.agent-studio')
  mkdirSync(studioDir, { recursive: true })
  const gitignorePath = join(studioDir, '.gitignore')
  const existing = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : ''
  const hasIgnoreAll = existing.split(/\r?\n/).some((line) => line.trim() === '*')
  if (!hasIgnoreAll) {
    const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing
    writeFileSync(gitignorePath, `${prefix}*\n`, 'utf8')
  }
}

export const persistClipboardImage = async (
  options: PersistClipboardImageOptions
): Promise<ClipboardImageResult> => {
  if (options.png.length === 0) return { hasImage: false }

  const fileName = buildClipboardImageFileName(
    options.now ?? new Date(),
    options.randomPart ?? randomUUID()
  )
  const taskId = sanitizeClipboardTaskId(options.taskId)

  if (taskId) {
    try {
      const rootDir = (await options.resolveProjectRoot(taskId))?.trim()
      const relativePath = rootDir ? buildClipboardImageRelativePath(taskId, fileName) : null
      if (rootDir && relativePath) {
        const resolvedRoot = resolve(rootDir)
        const clipboardDir = resolve(resolvedRoot, '.agent-studio', 'tasks', taskId, 'clipboard')
        if (clipboardDir.startsWith(`${resolvedRoot}${sep}`)) {
          ensureStudioGitignore(resolvedRoot)
          mkdirSync(clipboardDir, { recursive: true })
          const filePath = join(clipboardDir, fileName)
          writeFileSync(filePath, options.png)
          return { hasImage: true, filePath, relativePath }
        }
      }
    } catch {
      // Fall back to temp storage when the task was deleted or its workspace is unavailable.
    }
  }

  const tempDir = join(options.tempDir, 'agent-studio-clipboard')
  mkdirSync(tempDir, { recursive: true })
  const filePath = join(tempDir, fileName)
  writeFileSync(filePath, options.png)
  return { hasImage: true, filePath }
}

const MANAGED_PNG_NAME_RE = /^\d{8}-\d{6}-[a-z0-9]{4,16}\.png$/

export const isManagedClipboardImagePath = (
  filePath: unknown,
  tempDir: string
): filePath is string => {
  if (typeof filePath !== 'string' || !isAbsolute(filePath)) return false
  const resolved = resolve(filePath)
  if (!MANAGED_PNG_NAME_RE.test(basename(resolved))) return false
  const clipboardDir = dirname(resolved)
  if (clipboardDir === resolve(tempDir, 'agent-studio-clipboard')) return true
  if (basename(clipboardDir) !== 'clipboard') return false
  const taskDir = dirname(clipboardDir)
  if (!sanitizeClipboardTaskId(basename(taskDir))) return false
  return (
    basename(dirname(taskDir)) === 'tasks' &&
    basename(dirname(dirname(taskDir))) === '.agent-studio'
  )
}

export const scheduleUnusedClipboardImageCleanup = (options: {
  filePath?: unknown
  tempDir: string
  delayMs?: number
}): boolean => {
  if (!isManagedClipboardImagePath(options.filePath, options.tempDir)) return false
  const target = resolve(options.filePath)
  // Shortcut-based CLIs read the OS clipboard directly; give them a grace period before unlinking
  // the persisted copy that nothing references.
  const timer = setTimeout(() => {
    unlink(target, () => undefined)
  }, options.delayMs ?? 5000)
  timer.unref()
  return true
}
