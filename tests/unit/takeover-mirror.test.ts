import { Terminal } from '@xterm/headless'
import { describe, expect, it } from 'vitest'
import {
  createTakeoverOutput,
  takeoverContentRows,
} from '../../src/renderer/src/components/chat/takeover-mirror.ts'

const output = (data: string, end: number, bootId = 'kernel-1') =>
  ({ type: 'terminal', node_id: 'leader', data, end_offset: end, boot_id: bootId }) as const

describe('chat takeover terminal', () => {
  it.each([
    ['', 0],
    ['Review access?\r\n❯ Allow\r\n  Deny', 3],
    ['\x1b[36mWaiting for approval\x1b[0m\r\n', 2],
    ['Review access?\r\n❯ Allow\r\n  Deny\x1b[2;1H', 3],
    ['Approve?\r\n  Allow\r\n❯ Deny\x1b[25;1H', 4],
    ['\x1b[?1049h\x1b[12;1H权限申请\r\n❯ 继续\r\n  退出', 14],
    [Array.from({ length: 40 }, (_, i) => String(i)).join('\r\n'), 25],
  ] as const)('follows the last content row after %j', async (data, expected) => {
    const term = new Terminal({ cols: 80, rows: 25, allowProposedApi: true })
    try {
      if (data) await new Promise<void>((resolve) => term.write(data, resolve))
      expect(takeoverContentRows(term.buffer.active, term.rows)).toBe(expected)
    } finally {
      term.dispose()
    }
  })

  it('merges a serialized screen with partial and repeated live chunks exactly once', () => {
    const writes: string[] = []
    const mirror = createTakeoverOutput((text) => writes.push(text))
    mirror.append(output('allow', 30))
    mirror.append(output('low?', 31))
    mirror.hydrate({ data: 'allow', serialized: true, total_chars: 30, boot_id: 'kernel-1' })
    mirror.append(output('?', 31))
    mirror.append(output('? y/n', 35))
    expect(writes.join('')).toBe('allow? y/n')
  })

  it('drains pending data even when history fails and accepts offsets after a restart', () => {
    const writes: string[] = []
    const mirror = createTakeoverOutput((text) => writes.push(text))
    mirror.append(output('中文', 10))
    mirror.hydrate()
    mirror.append(output('中文?', 11))
    mirror.append(output('new', 3, 'kernel-2'))
    expect(writes.join('')).toBe('中文?new')
  })

  it('ignores buffered output superseded by a new kernel snapshot', () => {
    const writes: string[] = []
    const mirror = createTakeoverOutput((text) => writes.push(text))
    mirror.append(output('old prompt', 106))
    mirror.append(output('?', 4, 'kernel-2'))
    mirror.hydrate({ data: 'new', total_chars: 3, boot_id: 'kernel-2' })
    expect(writes.join('')).toBe('new?')
  })
})
