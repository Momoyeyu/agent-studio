import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { isPathSafeSessionId, locateSegmentTranscript } from '../../src/kernel/chat-source.ts'
import { type CallerContext, dispatchRpc, type RpcBody } from '../../src/kernel/control-rpc.ts'
import { StudioDb } from '../../src/kernel/db.ts'
import { claimNodeSession } from '../../src/kernel/db-session-guard.ts'
import { latestSegment } from '../../src/kernel/db-session-segments.ts'
import { PtyManager } from '../../src/kernel/pty-manager.ts'
import { StudioService } from '../../src/kernel/service.ts'
import type { AgentNode, ChatSessionSegment, SessionSources } from '../../src/shared/types.ts'

const DESKTOP: CallerContext = { isMaster: true, node: null }
const dirs: string[] = []
const dbs: StudioDb[] = []
let claudeHome = ''

const makeDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}

beforeEach(() => {
  claudeHome = makeDir('studio-sources-claude-')
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome)
  vi.stubEnv('HOME', makeDir('studio-sources-home-'))
  vi.stubEnv('AGENT_STUDIO_HOME', makeDir('studio-sources-studio-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  for (const db of dbs.splice(0)) db.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const writeTranscript = (slug: string, sessionId: string) => {
  const file = join(claudeHome, 'projects', slug, `${sessionId}.jsonl`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `{"type":"user","sessionId":"${sessionId}"}\n`)
  return file
}

/** One desktop handoff through the real coordinator, so the kernel writes the real artifact. */
const createLinkedHandoff = async () => {
  const cwd = makeDir('studio-sources-cwd-')
  const db = new StudioDb(':memory:')
  dbs.push(db)
  const project = db.createProject({ name: 'p', root_dir: cwd })
  const now = Date.now()
  const root = {
    id: 'n-root',
    task_id: 't-1',
    parent_id: null,
    name: 'root',
    role: 'leader',
    emoji: null,
    preset_id: 'claude',
    model: 'a-model',
    mode: 'default',
    startup_command: null,
    cwd,
    status: 'idle',
    session_id: null,
    sort_order: 0,
    unread_count: 0,
    last_active_at: null,
    exit_code: null,
    created_at: now,
    updated_at: now,
  } satisfies AgentNode
  const task = { id: 't-1', project_id: project.id, name: 't-1', root_node_id: root.id }
  db.insertTaskWithRoot({ ...task, created_at: now, updated_at: now }, root, 'secret')
  const pty = new PtyManager(db, { onTerminal: () => {}, onNodesChanged: () => {} }, () => ({}))
  vi.spyOn(pty, 'flushSessionCapture').mockImplementation(() => null)
  vi.spyOn(pty, 'isLive').mockReturnValue(true)
  vi.spyOn(pty, 'stop').mockResolvedValue()
  vi.spyOn(pty, 'start').mockResolvedValue()
  vi.spyOn(pty, 'appendNotice').mockImplementation(() => null)
  vi.spyOn(pty, 'submitPrompt').mockResolvedValue('delivered')
  const service = new StudioService(db, pty, {
    projects: () => {},
    tasks: () => {},
    nodes: () => {},
    presets: () => {},
  })
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  const bind = (sessionId: string) => {
    expect(claimNodeSession(db, root.id, sessionId).ok).toBe(true)
    writeTranscript(slug, sessionId)
  }
  bind('sess-a')
  await service.handoffNode({ task_id: 't-1', target: root.id, handoff: true, model: 'b-model' })
  bind('sess-b')
  const destination = latestSegment(db.db, root.id) as ChatSessionSegment
  const sources = (segmentId = destination.id) =>
    dispatchRpc(
      'node.sessionSources',
      { task_id: 't-1', target: root.id, segment_id: segmentId } satisfies RpcBody,
      DESKTOP,
      { service, broadcast: () => {} }
    ) as Promise<SessionSources>
  const setLocator = (file: string) =>
    db.db
      .prepare('UPDATE node_handoff_links SET handoff_file = ? WHERE segment_id = ?')
      .run(file, destination.id)
  return { db, root, service, slug, destination, sources, setLocator }
}

describe('session id tokens', () => {
  it('accepts plain ids from every CLI and rejects path or glob syntax', () => {
    for (const id of [
      '11111111-2222-4333-8444-555555555555',
      'ses_01JF8ZK3Q2',
      'sess-a',
      'legacy.v2_id',
    ]) {
      expect(isPathSafeSessionId(id), id).toBe(true)
    }
    for (const id of [
      '../other/victim',
      '..\\other\\victim',
      'a/b',
      'a\\b',
      '..',
      '*',
      'abc?',
      '[ab]',
      '{a,b}',
      'C:victim',
      'file.jsonl:stream',
      'a\u0000b',
      'line\nbreak',
      'x'.repeat(257),
    ]) {
      expect(isPathSafeSessionId(id), JSON.stringify(id)).toBe(false)
    }
  })

  it('never resolves a traversal or glob session id to another transcript in the CLI root', async () => {
    const { db, root, slug, destination, sources } = await createLinkedHandoff()
    writeTranscript('-other-project', 'victim')
    const node = db.getNode(root.id) as AgentNode
    const at = (sessionId: string) => ({ ...destination, session_id: sessionId })
    expect(locateSegmentTranscript(db, node, at('sess-b'))?.realPath).toBe(
      realpathSync(join(claudeHome, 'projects', slug, 'sess-b.jsonl'))
    )
    expect(locateSegmentTranscript(db, node, at('../-other-project/victim'))).toBeNull()
    expect(locateSegmentTranscript(db, node, at('*'))).toBeNull()
    db.db
      .prepare('UPDATE node_session_segments SET session_id = ? WHERE id = ?')
      .run('../-other-project/victim', destination.id)
    expect((await sources()).transcripts).toEqual([])
  })
})

describe('node.sessionSources artifact validation', () => {
  it('offers the kernel-written artifact, but no symlink swapped in at the file or directory', async () => {
    const { sources } = await createLinkedHandoff()
    const original = await sources()
    const brief = original.handoff_file ?? ''
    expect(basename(brief)).toBe('handoff.md')
    expect(basename(dirname(brief))).toMatch(/^\d{8}T\d{6}Z-n-root-[A-Za-z0-9]+$/)

    // The file itself replaced by a link to another file of the same node still escapes review.
    const copy = join(dirname(dirname(brief)), `${basename(dirname(brief))}-copy`)
    mkdirSync(copy)
    writeFileSync(join(copy, 'handoff.md'), 'another brief')
    renameSync(brief, `${brief}.orig`)
    symlinkSync(join(copy, 'handoff.md'), brief)
    expect(await sources()).toMatchObject({ handoff_file: null, note_file: null })
    rmSync(brief)
    renameSync(`${brief}.orig`, brief)
    expect((await sources()).handoff_file).toBe(brief)

    // So does the artifact directory replaced by a link to a look-alike directory.
    const dir = dirname(brief)
    renameSync(dir, `${dir}.orig`)
    symlinkSync(`${dir}.orig`, dir)
    expect((await sources()).handoff_file).toBeNull()
  })

  it('requires the stamped artifact directory of this node directly under the task handoffs', async () => {
    const { sources, setLocator } = await createLinkedHandoff()
    const brief = (await sources()).handoff_file ?? ''
    const handoffs = dirname(dirname(brief))
    const plant = (relative: string) => {
      const file = join(handoffs, relative, 'handoff.md')
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'planted')
      setLocator(file)
      return sources()
    }
    expect((await plant('20261222T101010Z-n-other-abc123')).handoff_file).toBeNull()
    expect((await plant('x-n-root-abc123')).handoff_file).toBeNull()
    expect((await plant('20261222T101010Z-n-root-abc123/nested')).handoff_file).toBeNull()
    expect((await plant('20261222T101010Z-n-root-ab_12')).handoff_file).toBeNull()
    const legacy = await plant('20261222T101010Z-n-root')
    expect(legacy.handoff_file).toBe(join(handoffs, '20261222T101010Z-n-root', 'handoff.md'))
    setLocator('handoff.md')
    expect((await sources()).handoff_file).toBeNull()
  })

  it.runIf(process.platform === 'win32')(
    'accepts a locator whose separators or drive-letter case differ from the task path',
    async () => {
      const { sources, setLocator } = await createLinkedHandoff()
      const brief = (await sources()).handoff_file ?? ''
      const flipped = brief.replace(/^[a-z]:/i, (drive) =>
        drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase()
      )
      setLocator(flipped.replaceAll('\\', '/'))
      expect((await sources()).handoff_file?.toLowerCase()).toBe(brief.toLowerCase())
    }
  )
})
