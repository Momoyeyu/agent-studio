import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { StudioDb } from '../../src/kernel/db.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'

const tempDirs: string[] = []
const managers: PtyManager[] = []
const dbs: StudioDb[] = []

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

afterEach(async () => {
  for (const pty of managers.splice(0)) await pty.stopAll({ graceful: false })
  for (const db of dbs.splice(0)) db.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('getSnapshotAsync before first PTY output', () => {
  it.each([
    false,
    true,
  ])('respects session boundaries before first output (freshScreen=%s)', async (freshScreen) => {
    const rootDir = mkdtempSync(join(tmpdir(), 'studio-snap-fallback-'))
    tempDirs.push(rootDir)
    const db = new StudioDb(':memory:')
    dbs.push(db)
    const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
    managers.push(pty)
    const realStart = pty.start.bind(pty)
    pty.start = async () => {}
    const service = new StudioService(db, pty, {
      projects: () => {},
      tasks: () => {},
      nodes: () => {},
      presets: () => {},
    })
    const project = service.createProject({ name: 'demo', root_dir: rootDir })
    service.upsertPreset({
      id: 'slow-cli',
      display_name: 'slow-cli',
      command: process.execPath,
      args: [
        '-e',
        'setTimeout(() => console.log("FIRST_LIVE_OUTPUT"), 800); setInterval(() => {}, 1000)',
      ],
    })
    const { root: node } = await service.createTask({
      project_id: project.id,
      name: 'task',
      root_name: 'boss',
      preset_id: 'slow-cli',
    })
    pty.start = realStart

    const logPath = pty.getLogFileInfo(node).path
    appendFileSync(logPath, 'PREVIOUS_SESSION_TAIL_LINE\r\n')
    await pty.start(node.id, { freshScreen })

    const early = await pty.getSnapshotAsync(node)
    const liveOffset = pty.liveNodes.get(node.id)!.totalCharOffset
    expect(Boolean(early.startup_preview)).toBe(!freshScreen)
    if (freshScreen) {
      expect(early.data).not.toContain('PREVIOUS_SESSION_TAIL_LINE')
    } else {
      expect(early.serialized).toBe(false)
      expect(early.data).toContain('PREVIOUS_SESSION_TAIL_LINE')
    }
    expect(early.total_chars).toBe(liveOffset)

    const deadline = Date.now() + 6000
    while (Date.now() < deadline && !pty.getHistory(node).includes('FIRST_LIVE_OUTPUT')) {
      await sleep(30)
    }
    await sleep(150)
    const after = await pty.getSnapshotAsync(node)
    expect(after.serialized).toBe(true)
    expect(after.startup_preview).toBeUndefined()
    expect(after.total_chars).toBeGreaterThan(early.total_chars)
    expect(pty.getRenderedScreen(node.id)).toContain('FIRST_LIVE_OUTPUT')
  }, 15000)
})
