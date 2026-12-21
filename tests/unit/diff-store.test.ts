import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiffMode, NodeDiffFilePatch, NodeDiffSummary } from '../../src/shared/diff-types.ts'

const api = vi.hoisted(() => ({
  getNodeDiffSummary: vi.fn<(nodeId: string, mode: DiffMode) => Promise<NodeDiffSummary>>(),
  getNodeDiffFile:
    vi.fn<(nodeId: string, path: string, mode: DiffMode) => Promise<NodeDiffFilePatch>>(),
}))
vi.mock('../../src/renderer/src/api.ts', () => ({ api }))
vi.mock('react', () => ({
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}))

import {
  loadDiffFile,
  refreshDiffSummary,
  setDiffMode,
  useDiffStore,
} from '../../src/renderer/src/store-diff.ts'

const summary = (nodeId: string, mode: DiffMode, path: string): NodeDiffSummary => ({
  node_id: nodeId,
  mode,
  cwd: '/repo',
  is_git_repo: true,
  can_compare_base: true,
  branch: 'main',
  base_ref: 'base',
  head_sha: null,
  files: [{ path, status: 'modified', added: 1, deleted: 0, binary: false, untracked: false }],
  total_added: 1,
  total_deleted: 0,
  pr_url: null,
  cached_at: 0,
})

const patch = (nodeId: string, path: string, body: string): NodeDiffFilePatch => ({
  node_id: nodeId,
  path,
  patch: body,
  status: 'modified',
  added: 1,
  deleted: 0,
  binary: false,
  truncated: false,
  too_large: false,
})

beforeEach(() => vi.resetAllMocks())

describe('Diff state shown in the drawer', () => {
  it('shows new patch bytes after refresh even when the path and line counts are unchanged', async () => {
    const nodeId = 'n-refresh'
    const path = 'same.ts'
    api.getNodeDiffSummary.mockResolvedValue(summary(nodeId, 'workspace', path))
    api.getNodeDiffFile
      .mockResolvedValueOnce(patch(nodeId, path, '+v1'))
      .mockResolvedValueOnce(patch(nodeId, path, '+v2'))
    await refreshDiffSummary(nodeId)
    await loadDiffFile(nodeId, path, 'workspace')
    expect(useDiffStore(nodeId).selectedPatch?.patch).toBe('+v1')

    await refreshDiffSummary(nodeId, 'workspace', true)
    await loadDiffFile(nodeId, path, 'workspace')
    expect(useDiffStore(nodeId).selectedPatch?.patch).toBe('+v2')
    expect(api.getNodeDiffFile).toHaveBeenCalledTimes(2)
  })

  it('discards a summary for the previous mode that resolves last', async () => {
    const nodeId = 'n-mode'
    const previous = Promise.withResolvers<NodeDiffSummary>()
    api.getNodeDiffSummary
      .mockReturnValueOnce(previous.promise)
      .mockResolvedValueOnce(summary(nodeId, 'base', 'base.ts'))
    const pending = refreshDiffSummary(nodeId, 'workspace')
    await refreshDiffSummary(nodeId, 'base')
    previous.resolve(summary(nodeId, 'workspace', 'workspace.ts'))
    await pending

    expect(useDiffStore(nodeId)).toMatchObject({
      mode: 'base',
      selectedPath: 'base.ts',
      summaryError: null,
    })
  })

  it('does not surface pre-refresh patches that finish before the new file request', async () => {
    const nodeId = 'n-late-patch'
    const path = 'same.ts'
    const previous = Promise.withResolvers<NodeDiffFilePatch>()
    api.getNodeDiffSummary.mockResolvedValue(summary(nodeId, 'workspace', path))
    api.getNodeDiffFile.mockReturnValueOnce(previous.promise)
    await refreshDiffSummary(nodeId)
    const pending = loadDiffFile(nodeId, path, 'workspace')
    await refreshDiffSummary(nodeId, 'workspace', true)
    previous.resolve(patch(nodeId, path, '+obsolete'))
    await pending

    expect(useDiffStore(nodeId).selectedPatch).toBeNull()
  })

  it('keeps the cached bytes and reports a resolved stale summary after a failed refresh', async () => {
    const nodeId = 'n-stale'
    const path = 'same.ts'
    const cached = summary(nodeId, 'workspace', path)
    api.getNodeDiffSummary
      .mockResolvedValueOnce(cached)
      .mockResolvedValueOnce({ ...cached, stale: true, error: 'git failed' })
    api.getNodeDiffFile.mockResolvedValue(patch(nodeId, path, '+last known'))
    await refreshDiffSummary(nodeId)
    await loadDiffFile(nodeId, path, 'workspace')
    await refreshDiffSummary(nodeId, 'workspace', true)

    expect(useDiffStore(nodeId).selectedPatch?.patch).toBe('+last known')
    expect(useDiffStore(nodeId).summaryError).toContain('已保留上次结果')
    expect(api.getNodeDiffFile).toHaveBeenCalledTimes(1)
  })

  it('selects a valid cached file when switching back to a mode with different paths', async () => {
    const nodeId = 'n-mode-cached'
    api.getNodeDiffSummary
      .mockResolvedValueOnce(summary(nodeId, 'workspace', 'workspace.ts'))
      .mockResolvedValueOnce(summary(nodeId, 'base', 'base.ts'))
    await refreshDiffSummary(nodeId, 'workspace')
    await refreshDiffSummary(nodeId, 'base')
    setDiffMode(nodeId, 'workspace')

    expect(useDiffStore(nodeId).selectedPath).toBe('workspace.ts')
  })
})
