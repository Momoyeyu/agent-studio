import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapKernel } from '../../src/kernel/index.ts'
import type { AgentNode } from '../../src/shared/types.ts'

type Kernel = Awaited<ReturnType<typeof bootstrapKernel>>

const fixturePath = resolve(import.meta.dirname, '../fixtures/fake-agy-cli.mjs')

const tempDirs: string[] = []
const kernels: Kernel[] = []
const savedEnv = new Map<string, string | undefined>()

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

const waitFor = async (
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 10000,
  intervalMs = 25,
  describeState?: () => string
) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(intervalMs)
  }
  throw new Error(`Timed out waiting for condition${describeState ? `: ${describeState()}` : ''}`)
}

const setEnv = (key: string, value: string | undefined) => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const makeDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const bootKernel = async (
  dbPath: string,
  home: string,
  options: { autoRestore?: boolean } = {}
): Promise<Kernel> => {
  const kernel = await bootstrapKernel({
    dbPath,
    masterToken: 'agy-tracking-token',
    autoRestore: options.autoRestore ?? false,
    recoveryOptions: { concurrency: 3, staggerMs: 100, readyTimeoutMs: 8000 },
  })
  kernels.push(kernel)
  kernel.service.upsertPreset({
    id: 'fake-agy',
    base_preset_id: 'agy',
    display_name: 'Fake AGY',
    command: process.execPath,
    args: [fixturePath],
    env: { HOME: home },
  })
  return kernel
}

const shutdownKernel = async (kernel: Kernel) => {
  await kernel.shutdown()
  const idx = kernels.indexOf(kernel)
  if (idx >= 0) kernels.splice(idx, 1)
}

const readyId = (kernel: Kernel, node: AgentNode): string => {
  const matches = [
    ...kernel.pty
      .getHistory(node)
      .matchAll(new RegExp(`AGY_READY\\[${node.name}\\]\\s+([0-9a-f-]{36})`, 'g')),
  ]
  const last = matches.at(-1)
  if (!last?.[1]) throw new Error(`Missing AGY_READY for ${node.name}`)
  return last[1]
}

afterEach(async () => {
  for (const kernel of kernels.splice(0)) await kernel.shutdown()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  savedEnv.clear()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('agy full-lifecycle session tracking (real PTY + shared last_conversations.json)', () => {
  it('keeps 3 same-cwd agy nodes isolated when one runs /clear (no stdout UUID) and resumes all latest IDs after reboot', async () => {
    const home = makeDir('studio-agy-e2e-home-')
    const rootDir = makeDir('studio-agy-e2e-ws-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    setEnv('ANTIGRAVITY_CONVERSATION_ID', '99999999-9999-4999-8999-999999999999')
    const dbPath = join(home, 'studio.db')

    const k1 = await bootKernel(dbPath, home)
    const project = k1.service.createProject({ name: 'artifact', root_dir: rootDir })
    const { task, root: pdf } = await k1.service.createTask({
      project_id: project.id,
      name: 'artifact-team',
      preset_id: 'fake-agy',
      root_name: 'pdf',
    })
    await waitFor(() => k1.pty.getHistory(pdf).includes('AGY_READY[pdf]'))
    const pdfInitial = readyId(k1, pdf)
    await waitFor(() => k1.db.getNode(pdf.id)?.session_id === pdfInitial)

    const ppt = await k1.service.recruit({
      task_id: task.id,
      parent_id: pdf.id,
      name: 'ppt',
      preset_id: 'fake-agy',
    })
    await waitFor(() => k1.pty.getHistory(ppt).includes('AGY_READY[ppt]'))
    const pptInitial = readyId(k1, ppt)
    await waitFor(() => k1.db.getNode(ppt.id)?.session_id === pptInitial)

    const threeD = await k1.service.recruit({
      task_id: task.id,
      parent_id: pdf.id,
      name: '3d',
      preset_id: 'fake-agy',
    })
    await waitFor(() => k1.pty.getHistory(threeD).includes('AGY_READY[3d]'))
    const threeDInitial = readyId(k1, threeD)
    await waitFor(() => k1.db.getNode(threeD.id)?.session_id === threeDInitial)

    expect(new Set([pdfInitial, pptInitial, threeDInitial]).size).toBe(3)

    // Sibling chat output quoting another node's --conversation flag must not hijack session_id.
    k1.pty.writeInput(ppt.id, `QUOTE ${pdfInitial}\r`)
    await waitFor(() => k1.pty.getHistory(ppt).includes(`agy --conversation=${pdfInitial}`))
    k1.pty.flushSessionCapture(ppt.id)
    k1.pty.flushSessionCapture(threeD.id)
    expect(k1.db.getNode(ppt.id)?.session_id).toBe(pptInitial)
    expect(k1.db.getNode(threeD.id)?.session_id).toBe(threeDInitial)

    // pdf starts a new conversation via /clear; agy only updates last_conversations.json + a new .db.
    k1.pty.writeInput(pdf.id, '/clear\r')
    await waitFor(() => k1.pty.getHistory(pdf).includes('CLEARED[pdf]'))
    await waitFor(
      () => {
        const current = k1.db.getNode(pdf.id)?.session_id
        return Boolean(current && current !== pdfInitial)
      },
      10000,
      50,
      () =>
        `nodes=${k1.db
          .listNodes(task.id)
          .map((n) => `${n.name}=${n.session_id}`)
          .join(', ')}`
    )
    const pdfCleared = k1.db.getNode(pdf.id)?.session_id
    expect(pdfCleared).toMatch(/^[0-9a-f-]{36}$/)

    // Keep ppt and 3d actively writing to their own DBs; neither may adopt pdf's new conversation.
    k1.pty.writeInput(ppt.id, 'still on ppt\r')
    k1.pty.writeInput(threeD.id, 'still on 3d\r')
    await waitFor(
      () =>
        k1.pty.getHistory(ppt).includes('ACK[ppt] still on ppt') &&
        k1.pty.getHistory(threeD).includes('ACK[3d] still on 3d')
    )
    for (const n of [pdf, ppt, threeD]) k1.pty.flushSessionCapture(n.id)
    expect(k1.db.getNode(ppt.id)?.session_id).toBe(pptInitial)
    expect(k1.db.getNode(threeD.id)?.session_id).toBe(threeDInitial)

    await shutdownKernel(k1)

    const k2 = await bootKernel(dbPath, home, { autoRestore: true })
    await waitFor(() => {
      const phase = k2.recovery.getStatus().phase
      return phase === 'completed' || phase === 'cancelled'
    })
    for (const [node, expected] of [
      [pdf, pdfCleared],
      [ppt, pptInitial],
      [threeD, threeDInitial],
    ] as const) {
      await waitFor(
        () => k2.pty.getHistory(node).includes(`RESUME_ARG[${node.name}]=`),
        10000,
        50,
        () =>
          `node=${node.name} recovery=${JSON.stringify(k2.recovery.getStatus())} nodes=${JSON.stringify(
            k2.db.listNodes(task.id).map((n) => ({
              name: n.name,
              status: n.status,
              sid: n.session_id,
              hist: k2.pty.getHistory(n).slice(-300),
            }))
          )}`
      )
      expect(k2.pty.getHistory(node)).toContain(`RESUME_ARG[${node.name}]=${expected}`)
      await waitFor(() => k2.db.getNode(node.id)?.session_id === expected)
    }
  }, 30000)

  it('resumes the latest tracked session on restart when launched via a custom startup_command without resume flags', async () => {
    const home = makeDir('studio-agy-cmd-home-')
    const rootDir = makeDir('studio-agy-cmd-ws-')
    setEnv('AGENT_STUDIO_HOME', home)
    setEnv('HOME', home)
    const dbPath = join(home, 'studio.db')

    const agyRoot = join(home, '.gemini', 'antigravity-cli')
    mkdirSync(join(agyRoot, 'conversations'), { recursive: true })
    mkdirSync(join(agyRoot, 'cache'), { recursive: true })

    const kernel = await bootKernel(dbPath, home)
    const isWin = process.platform === 'win32'
    const wrapperPath = join(rootDir, isWin ? 'custom-agy-wrapper.cmd' : 'custom-agy-wrapper')
    writeFileSync(
      wrapperPath,
      isWin
        ? `@echo off\r\n"${process.execPath}" "${fixturePath}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`
    )
    if (!isWin) chmodSync(wrapperPath, 0o755)
    const project = kernel.service.createProject({ name: 'cmd-p', root_dir: rootDir })
    const { root } = await kernel.service.createTask({
      project_id: project.id,
      name: 'cmd-t',
      preset_id: 'agy',
      startup_command: `"${wrapperPath}"`,
      root_name: 'cmd-agy',
    })
    await waitFor(() => kernel.pty.getHistory(root).includes('AGY_READY[cmd-agy]'))
    const initial = readyId(kernel, root)
    await waitFor(() => kernel.db.getNode(root.id)?.session_id === initial)

    kernel.pty.writeInput(root.id, '/clear\r')
    await waitFor(() => kernel.pty.getHistory(root).includes('CLEARED[cmd-agy]'))
    await waitFor(() => {
      const current = kernel.db.getNode(root.id)?.session_id
      return Boolean(current && current !== initial)
    })
    const cleared = kernel.db.getNode(root.id)?.session_id
    expect(cleared).toBeTruthy()

    // Restart the single node; startup_command must now target the /clear session, not start fresh.
    kernel.pty.flushSessionCapture(root.id)
    expect(kernel.db.getNode(root.id)?.session_id).toBe(cleared)
    await kernel.pty.stop(root.id)
    await kernel.pty.start(root.id)
    // The CLI prints its arguments before it opens the conversation and reports readiness.
    await waitFor(() => kernel.pty.getHistory(root).includes(`AGY_READY[${root.name}] ${cleared}`))
    const history = kernel.pty.getHistory(root)
    const resumeMatches = [...history.matchAll(/RESUME_ARG\[cmd-agy\]=([^\r\n]+)/g)]
    expect(resumeMatches.at(-1)?.[1]).toBe(cleared)
    expect(readyId(kernel, root)).toBe(cleared)
  }, 20000)
})
