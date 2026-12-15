import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readManagedClipboardImagePreview } from '../../src/main/clipboard-image.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'studio-clip-preview-'))
  tempDirs.push(dir)
  return dir
}

describe('readManagedClipboardImagePreview', () => {
  it('returns a PNG data URL only for managed non-symlink clipboard files within size limits', () => {
    const root = makeDir()
    const clipboardDir = join(root, '.agent-studio', 'tasks', 'task-1', 'clipboard')
    mkdirSync(clipboardDir, { recursive: true })
    const png = join(clipboardDir, '20261214-120000-abcd1234.png')
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    writeFileSync(png, bytes)

    expect(readManagedClipboardImagePreview(png, root)).toEqual({
      dataUrl: `data:image/png;base64,${bytes.toString('base64')}`,
    })
    expect(readManagedClipboardImagePreview(png, root, 2)).toEqual({ dataUrl: null })
    expect(readManagedClipboardImagePreview(join(root, 'secret.png'), root)).toEqual({
      dataUrl: null,
    })
    expect(readManagedClipboardImagePreview(join(clipboardDir, '../outside.png'), root)).toEqual({
      dataUrl: null,
    })

    const link = join(clipboardDir, '20261214-120001-abcd1234.png')
    symlinkSync(png, link)
    expect(readManagedClipboardImagePreview(link, root)).toEqual({ dataUrl: null })
  })
})
