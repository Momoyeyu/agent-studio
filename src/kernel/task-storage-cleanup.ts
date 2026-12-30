import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { Task } from '../shared/types.ts'
import { resolveTaskStorageDir } from './paths.ts'

const STUDIO_OWNED_TASK_DIRS = ['logs', 'clipboard', 'handoffs'] as const

const isStrictlyInside = (root: string, target: string): boolean => {
  const rel = relative(root, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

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
