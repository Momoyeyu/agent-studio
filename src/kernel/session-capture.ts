import { existsSync, globSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, sep } from 'node:path'
import type { SessionCaptureSpec } from '../shared/types.ts'
import { stripAnsi } from './ansi.ts'

const expandPattern = (pattern: string, cwd: string): string => {
  const cwdSlug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  let expanded = pattern.replaceAll('{cwd_slug}', cwdSlug).replaceAll('{cwd}', cwd)
  if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = join(homedir(), expanded.slice(2))
  }
  if (process.env.CODEX_HOME && expanded.startsWith(join(homedir(), '.codex'))) {
    expanded = expanded.replace(join(homedir(), '.codex'), process.env.CODEX_HOME)
  }
  return expanded
}

const listCandidateFiles = (pattern: string, cwd: string): string[] => {
  const expanded = expandPattern(pattern, cwd)
  const segments = expanded.split(/[\\/]/)
  const wildcardIndex = segments.findIndex((seg) => /[*?[\]]/.test(seg))
  const staticRoot = wildcardIndex <= 0 ? sep : segments.slice(0, wildcardIndex).join(sep) || sep
  if (!existsSync(staticRoot)) return []
  try {
    return globSync(expanded).filter((file) => {
      try {
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  } catch {
    return []
  }
}

const TRAILING_UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

const sessionIdFromFile = (file: string): string => {
  if (file.endsWith('.jsonl') || file.endsWith('.json')) {
    const stem = basename(file, extname(file))
    const uuid = TRAILING_UUID.exec(stem)?.[0]
    return uuid ?? stem
  }
  return basename(dirname(file)) || basename(file, extname(file)) || file
}

export const captureSessionId = async (input: {
  spec: SessionCaptureSpec | undefined
  cwd: string
  startedAt: number
  getOutput: () => string
  signal: AbortSignal
  onCapture: (sessionId: string) => void
}): Promise<void> => {
  const { spec, cwd, startedAt, signal, onCapture } = input
  if (!spec) return
  if (spec.kind === 'stdout-regex') {
    const regex = new RegExp(spec.pattern)
    const deadline = Date.now() + 25000
    while (!signal.aborted && Date.now() < deadline) {
      const match = regex.exec(stripAnsi(input.getOutput()))
      if (match?.[1]) {
        onCapture(match[1])
        return
      }
      await new Promise((r) => setTimeout(r, 300))
    }
    return
  }

  const existing = new Set(listCandidateFiles(spec.pattern, cwd))
  const deadline = Date.now() + 25000
  while (!signal.aborted && Date.now() < deadline) {
    const files = listCandidateFiles(spec.pattern, cwd)
    let newest: { file: string; mtimeMs: number } | null = null
    for (const file of files) {
      if (existing.has(file)) continue
      try {
        const stat = statSync(file)
        if (stat.mtimeMs >= startedAt - 2000 && (!newest || stat.mtimeMs > newest.mtimeMs)) {
          newest = { file, mtimeMs: stat.mtimeMs }
        }
      } catch {}
    }
    if (newest) {
      onCapture(sessionIdFromFile(newest.file))
      return
    }
    await new Promise((r) => setTimeout(r, 300))
  }
}
