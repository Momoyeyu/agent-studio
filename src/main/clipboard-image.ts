import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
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
