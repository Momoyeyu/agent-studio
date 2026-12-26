import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../src/renderer/src/api.ts'
import { createNodeFileSource } from '../../src/renderer/src/components/chat/use-node-files.ts'

vi.mock('../../src/renderer/src/api.ts', () => ({ api: { listNodeFiles: vi.fn() } }))

const list = vi.mocked(api.listNodeFiles)
const result = (name: string) => ({
  files: [name],
  dirs: ['src'],
  truncated: false,
  source: 'git' as const,
})

afterEach(() => {
  list.mockReset()
  vi.useRealTimers()
})

describe('composer path listings', () => {
  it('isolates a late response from the previous working directory of the same node', async () => {
    const old = Promise.withResolvers<ReturnType<typeof result>>()
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(result('new.ts'))
    const before = createNodeFileSource('node', '/old')
    const after = createNodeFileSource('node', '/new')
    const previous = before.load()
    expect(before.load()).toBe(previous)
    expect((await after.load()).files).toEqual(['new.ts'])
    old.resolve(result('old.ts'))
    expect((await previous).files).toEqual(['old.ts'])
    expect((await after.load()).files).toEqual(['new.ts'])
    expect(list).toHaveBeenCalledTimes(2)
  })

  it('keeps the last good listing on a transient failure and retries on the next open', async () => {
    vi.useFakeTimers()
    list
      .mockResolvedValueOnce(result('initial'))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(result('refreshed'))
    const source = createNodeFileSource('node', '/work')
    const initial = await source.load()
    expect(await source.load()).toBe(initial)
    vi.advanceTimersByTime(15_000)
    expect(await source.load()).toBe(initial)
    expect((await source.load()).files).toEqual(['refreshed'])
    expect(list).toHaveBeenCalledTimes(3)
  })
})
