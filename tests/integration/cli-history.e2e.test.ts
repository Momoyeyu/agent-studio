import { execFile } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import { resolveTaskStorageDir } from '../../src/kernel/paths.ts'
import type { SessionHistoryPage } from '../../src/shared/session-history.ts'
import type { HandoffNodeResult } from '../../src/shared/types.ts'

const execFileAsync = promisify(execFile)
const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-cli.mjs')
const studioCliPath = resolve(import.meta.dirname, '../../src/cli/studio.ts')
const POINTER = 'Older handoffs if needed: studio history.'
const MINUTE = String.raw`\d{4}-\d\d-\d\dT\d\d:\d\dZ`
const tempDirs: string[] = []

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 8000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for condition')
}

describe('studio history end-to-end (real kernel, SQLite, PTY and CLI)', () => {
  let kernel: Awaited<ReturnType<typeof bootstrapKernel>>
  let rootDir: string
  let prevHome: string | undefined

  beforeEach(async () => {
    const home = mkdtempSync(join(tmpdir(), 'studio-home-'))
    rootDir = mkdtempSync(join(tmpdir(), 'studio-root-'))
    tempDirs.push(home, rootDir)
    prevHome = process.env.HOME
    process.env.HOME = home
    process.env.AGENT_STUDIO_HOME = home
    kernel = await bootstrapKernel({ dbPath: ':memory:', masterToken: 'master-test-token' })
    const args = [fixturePath]
    kernel.service.upsertPreset({
      id: 'fake-cli',
      display_name: 'Fake CLI',
      command: process.execPath,
      args,
    })
    kernel.service.upsertPreset({
      id: 'fake-cli-b',
      display_name: 'Fake CLI B',
      command: process.execPath,
      args,
    })
  })

  afterEach(async () => {
    await kernel.shutdown()
    delete process.env.AGENT_STUDIO_HOME
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const tokenOf = (nodeId: string) => kernel.db.getNodeAuthToken(nodeId) ?? 'missing-token'

  const runCli = async (nodeId: string, args: string[]) => {
    const { stdout } = await execFileAsync(process.execPath, [studioCliPath, ...args], {
      env: {
        ...process.env,
        AGENT_STUDIO_URL: kernel.server.url,
        AGENT_STUDIO_TOKEN: tokenOf(nodeId),
        AGENT_STUDIO_NODE_ID: nodeId,
      },
      timeout: 8000,
    })
    return stdout
  }

  const rawRpc = async (token: string, method: string, body: Record<string, unknown>) => {
    const res = await fetch(`${kernel.server.url}/rpc/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    return (await res.json()) as { ok: boolean; data?: SessionHistoryPage; error?: string }
  }

  const createTeam = async () => {
    const project = kernel.service.createProject({ name: 'history-e2e', root_dir: rootDir })
    const { task, root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'history',
      root_name: 'boss',
      preset_id: 'fake-cli',
    })
    await waitFor(() => kernel.pty.peek(root, 20).includes('FAKE READY boss'))
    return { task, root }
  }

  const handoff = async (taskId: string, nodeId: string, preset: string, note: string) => {
    const result: HandoffNodeResult = await kernel.service.handoffNode({
      task_id: taskId,
      target: nodeId,
      preset_id: preset,
      handoff: true,
      handoff_note: note,
    })
    const delivered = () =>
      kernel.service.snapshot().handoffs?.find((h) => h.node_id === nodeId)?.status === 'delivered'
    await waitFor(delivered, 10000)
    return result
  }

  it('lists only the caller’s sessions, resolves validated sources and never exposes the return', async () => {
    const { task, root } = await createTeam()
    const worker = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'worker-a', preset_id: 'fake-cli' },
      root.id
    )
    await waitFor(() => kernel.pty.peek(worker, 20).includes('FAKE READY worker-a'))

    const first = await handoff(task.id, worker.id, 'fake-cli-b', 'Scope: first leg only.')
    expect(first.handoff_state?.prompt).not.toContain('studio history')
    const second = await handoff(task.id, worker.id, 'fake-cli', 'Scope: second leg only.')
    expect(second.handoff_state?.prompt.split('\n')).toContain(POINTER)

    const listed = (await runCli(worker.id, ['history'])).trimEnd().split('\n')
    const expected = [
      `#3 handoff fake-cli session=none ${MINUTE}–open from=#2 outcome=switched · Fake CLI B → Fake CLI`,
      `#2 handoff fake-cli-b session=none ${MINUTE}–(?:${MINUTE}|\\d\\d:\\d\\dZ) from=#1 outcome=switched · Fake CLI → Fake CLI B`,
      `#1 launch fake-cli session=none ${MINUTE}–(?:${MINUTE}|\\d\\d:\\d\\dZ)`,
      'No older entries · Sources: studio history <seq>',
    ]
    expect(listed).toHaveLength(expected.length)
    expected.forEach((pattern, index) => {
      expect(listed[index]).toMatch(new RegExp(`^${pattern}$`))
    })

    const page = JSON.parse(await runCli(worker.id, ['history', '--json'])) as SessionHistoryPage
    expect(Object.keys(page).sort()).toEqual(['entries', 'next_before_seq', 'node_id'])
    expect(page.node_id).toBe(worker.id)
    expect(page.entries.map((entry) => [entry.seq, entry.kind])).toEqual([
      [3, 'handoff'],
      [2, 'handoff'],
      [1, 'launch'],
    ])

    const sources = (await runCli(worker.id, ['history', '3'])).trimEnd().split('\n')
    const brief = realpathSync(second.handoff_file ?? '')
    expect(brief.startsWith(realpathSync(join(resolveTaskStorageDir(task), 'handoffs')))).toBe(true)
    expect(sources[0]).toBe(listed[0])
    expect(sources).toContain(`handoff_file=${brief}`)
    expect(sources.at(-1)).toBe('Read only targeted excerpts.')
    expect(sources.join('\n')).not.toContain('second leg only')
    expect((await runCli(worker.id, ['history', '1'])).trimEnd().split('\n')[1]).toBe(
      'No validated sources.'
    )

    // Scoping is enforced by the kernel, not just by the CLI having no target argument.
    const workerToken = tokenOf(worker.id)
    const peer = await rawRpc(workerToken, 'node.sessionHistory', { target: '@boss' })
    expect(peer).toMatchObject({ ok: false, error: expect.stringMatching(/Permission denied/) })
    const rootSegment = kernel.db.db
      .prepare('SELECT id FROM node_session_segments WHERE node_id = ? LIMIT 1')
      .get(root.id) as { id: string }
    const peerSources = await rawRpc(workerToken, 'node.sessionSources', {
      segment_id: rootSegment.id,
    })
    expect(peerSources).toMatchObject({ ok: false, error: 'Unknown session segment' })
    await expect(runCli(worker.id, ['history', '@boss'])).rejects.toMatchObject({
      stderr: expect.stringContaining('Usage: studio history'),
    })
    const desktop = await rawRpc('master-test-token', 'node.sessionHistory', {
      task_id: task.id,
      target: worker.id,
    })
    expect(desktop.data).toHaveProperty('return_eligibility')
    const agent = await rawRpc(workerToken, 'node.sessionHistory', {})
    expect(agent.data).not.toHaveProperty('return_eligibility')

    // A handoff row without a link renders as legacy and never gains a guessed predecessor. Its
    // stored label is withheld: legacy labels may embed a raw custom startup command.
    kernel.db.db
      .prepare('DELETE FROM node_handoff_links WHERE segment_id = ?')
      .run(page.entries[1]?.segment_id ?? '')
    const relisted = (await runCli(worker.id, ['history'])).split('\n')
    expect(relisted[1]).toMatch(/^#2 handoff fake-cli-b session=none .* legacy$/)
    expect(relisted[1]).not.toContain('from=')
  }, 60000)

  it('keeps pages, lines and source output bounded on a long history', async () => {
    const { task, root } = await createTeam()
    const idle = await kernel.service.recruit(
      { task_id: task.id, parent_id: root.id, name: 'idle', preset_id: 'fake-cli', start: false },
      root.id
    )
    const db = kernel.db.db
    db.prepare('DELETE FROM node_session_segments WHERE node_id = ?').run(idle.id)
    const insert = db.prepare(
      `INSERT INTO node_session_segments
         (id, node_id, task_id, seq, kind, preset_id, session_id, cwd, note, started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, 'fake-cli', ?, ?, ?, ?, ?)`
    )
    const start = Date.UTC(2026, 11, 22, 8)
    for (let seq = 1; seq <= 60; seq++) {
      const kind = seq % 3 === 0 ? 'handoff' : 'resume'
      const note = kind === 'handoff' ? `${'Wrapper --flag '.repeat(40)}\n→ Fake CLI` : null
      const at = start + seq * 60_000
      insert.run(`seg-${seq}`, idle.id, task.id, seq, kind, `sess-${seq}`, idle.cwd, note, at, at)
    }

    const firstPage = (await runCli(idle.id, ['history'])).trimEnd().split('\n')
    expect(firstPage).toHaveLength(21)
    expect(firstPage[0]).toMatch(/^#60 handoff fake-cli session=sess-60 .* legacy$/)
    expect(firstPage.join('\n')).not.toContain('Wrapper --flag')
    expect(firstPage.at(-1)).toBe(
      'Older: studio history --before 41 · Sources: studio history <seq>'
    )
    for (const line of firstPage) expect(Array.from(line).length).toBeLessThanOrEqual(160)

    const seen: number[] = []
    let before: number | null = null
    do {
      const args = ['history', '--limit', '500', '--json']
      if (before !== null) args.push('--before', String(before))
      const page = JSON.parse(await runCli(idle.id, args)) as SessionHistoryPage
      expect(page.entries.length).toBeLessThanOrEqual(50)
      seen.push(...page.entries.map((entry) => entry.seq))
      before = page.next_before_seq
    } while (before !== null)
    expect(seen).toEqual(Array.from({ length: 60 }, (_, index) => 60 - index))

    const legacySources = (await runCli(idle.id, ['history', '30'])).trimEnd().split('\n')
    expect(legacySources).toHaveLength(2)
    expect(legacySources[1]).toBe('No validated sources.')
  }, 60000)
})
