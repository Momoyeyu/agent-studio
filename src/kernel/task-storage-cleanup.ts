import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { Task } from '../shared/types.ts'
import { resolveTaskStorageDir } from './paths.ts'

// Studio-owned per-task artifacts only. worktrees/, workspace/, and agent scratch dirs
// (qa-*, dist-*, recovered-sessions/, ...) are deliberately left untouched.
const STUDIO_OWNED_TASK_DIRS = ['logs', 'clipboard', 'handoffs'] as const

const isStrictlyInside = (root: string, target: string): boolean => {
  const rel = relative(root, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// Only a plain, non-symlink directory whose realpath is a direct child of the task storage root.
const resolveSafeTaskSubdir = (realRoot: string, name: string): string | null => {
  const target = join(realRoot, name)
  try {
    const stat = lstatSync(target)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null
    const realTarget = realpathSync(target)
    if (!isStrictlyInside(realRoot, realTarget) || dirname(realTarget) !== realRoot) return null
    return realTarget
  } catch {
    return null
  }
}

// Best-effort removal of Studio-owned dirs when a task is deleted; never throws.
export const cleanupStudioTaskDirs = (task: Pick<Task, 'id' | 'storage_dir'>): void => {
  if (process.platform !== 'win32' && process.getuid?.() === 0) return
  let realRoot: string
  try {
    const root = resolveTaskStorageDir(task)
    const stat = lstatSync(root)
    if (stat.isSymbolicLink() || !stat.isDirectory()) return
    realRoot = realpathSync(root)
  } catch {
    return
  }
  // Every storage layout ends in the task id; refuse anything else (e.g. a corrupt storage_dir).
  if (basename(realRoot) !== task.id) return
  for (const name of STUDIO_OWNED_TASK_DIRS) {
    const target = resolveSafeTaskSubdir(realRoot, name)
    if (!target) continue
    try {
      rmSync(target, { recursive: true, force: true })
    } catch (error) {
      console.warn(
        `[task-removal] Failed to remove ${name} for task ${task.id}: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
}
