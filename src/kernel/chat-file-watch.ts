import { type FSWatcher, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import type { SafeTranscriptFile } from './chat-source.ts'
import { isSqliteChatPath } from './chat-sqlite.ts'

const WATCH_DEBOUNCE_MS = 200

/** Debounced fs.watch on a transcript file (or its SQLite WAL/SHM siblings). */
export class TranscriptFileWatcher {
  private watcher: FSWatcher | null = null
  private debounceTimer: NodeJS.Timeout | null = null

  replace(file: SafeTranscriptFile, onChange: () => void): void {
    this.close()
    const schedule = () => {
      if (this.debounceTimer) return
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null
        onChange()
      }, WATCH_DEBOUNCE_MS)
      this.debounceTimer.unref()
    }
    try {
      if (!isSqliteChatPath(file.realPath)) {
        this.watcher = watch(file.path, { persistent: false }, schedule)
        return
      }
      const base = basename(file.realPath)
      const watchedNames = new Set([base, `${base}-wal`, `${base}-shm`])
      this.watcher = watch(dirname(file.realPath), { persistent: false }, (_event, filename) => {
        if (filename !== null && !watchedNames.has(filename.toString())) return
        schedule()
      })
    } catch {
      this.watcher = null
    }
  }

  close(): void {
    this.watcher?.close()
    this.watcher = null
    if (this.debounceTimer) clearTimeout(this.debounceTimer)
    this.debounceTimer = null
  }
}
