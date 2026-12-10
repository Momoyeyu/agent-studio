import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isManagedClipboardImagePath,
  persistClipboardImage,
  scheduleUnusedClipboardImageCleanup,
} from '../../src/main/clipboard-image.ts'
import {
  buildClipboardImageFileName,
  buildClipboardImageRelativePath,
  encodeImagePasteShortcut,
  IMAGE_PASTE_CAPABILITIES,
  resolveImagePaste,
  resolveImagePasteBrand,
  sanitizeClipboardTaskId,
} from '../../src/shared/image-paste.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const SAMPLE_ABS =
  '/Users/dev/project/.agent-studio/tasks/t-123/clipboard/20261209-120000-abcd1234.png'
const SAMPLE_REL = '.agent-studio/tasks/t-123/clipboard/20261209-120000-abcd1234.png'

const tempDirs: string[] = []

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('image paste capability coverage', () => {
  it('declares capabilities for every built-in public CLI preset', () => {
    for (const [id, caps] of Object.entries(PUBLIC_CLI_CAPABILITIES)) {
      expect(
        IMAGE_PASTE_CAPABILITIES[caps.brand],
        `missing image paste caps for ${id}`
      ).toBeDefined()
    }
  })

  it('returns none when the clipboard had no saved image', () => {
    expect(resolveImagePaste({ presetId: 'claude', platform: 'darwin' })).toEqual({ type: 'none' })
    expect(resolveImagePaste({ presetId: 'codex', platform: 'win32', imagePath: '   ' })).toEqual({
      type: 'none',
    })
  })
})

describe('resolveImagePaste per CLI', () => {
  it('sends Ctrl+V on macOS and Alt+V on Windows for Claude Code, honoring Kitty protocol', () => {
    expect(
      resolveImagePaste({ presetId: 'claude', platform: 'darwin', imagePath: SAMPLE_ABS })
    ).toEqual({ type: 'send', data: '\u0016' })
    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'darwin',
        kittyKeyboard: true,
        imagePath: SAMPLE_ABS,
      })
    ).toEqual({ type: 'send', data: '\u001b[118;5u' })
    expect(
      resolveImagePaste({ presetId: 'claude', platform: 'win32', imagePath: SAMPLE_ABS })
    ).toEqual({ type: 'send', data: '\u001bv' })
    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'win32',
        kittyKeyboard: true,
        imagePath: SAMPLE_ABS,
      })
    ).toEqual({ type: 'send', data: '\u001b[118;3u' })
  })

  it('sends Ctrl+V on all desktop platforms for Codex and OpenCode', () => {
    for (const presetId of ['codex', 'opencode']) {
      for (const platform of ['darwin', 'win32', 'linux']) {
        expect(resolveImagePaste({ presetId, platform, imagePath: SAMPLE_ABS })).toEqual({
          type: 'send',
          data: '\u0016',
        })
      }
    }
  })

  it('uses Ctrl+V on macOS and Alt+V on Windows for Kimi, Qwen, and Antigravity', () => {
    for (const presetId of ['kimi', 'qwen', 'agy']) {
      expect(resolveImagePaste({ presetId, platform: 'darwin', imagePath: SAMPLE_ABS })).toEqual({
        type: 'send',
        data: '\u0016',
      })
      expect(resolveImagePaste({ presetId, platform: 'win32', imagePath: SAMPLE_ABS })).toEqual({
        type: 'send',
        data: '\u001bv',
      })
    }
  })

  it('pastes @relativePath for Gemini CLI (matching native paste) and falls back to Ctrl+V without a workspace path', () => {
    expect(
      resolveImagePaste({
        presetId: 'gemini',
        platform: 'darwin',
        imagePath: SAMPLE_ABS,
        relativePath: SAMPLE_REL,
      })
    ).toEqual({ type: 'paste-text', text: `@${SAMPLE_REL} ` })

    expect(
      resolveImagePaste({
        presetId: 'gemini',
        platform: 'win32',
        imagePath: 'C:\\Temp\\agent-studio-clipboard\\20261209-120000-abcd1234.png',
      })
    ).toEqual({ type: 'send', data: '\u0016' })
  })

  it('falls back to workspace path paste on Linux for CLIs that shell out to wl-paste/xclip', () => {
    for (const presetId of ['claude', 'kimi', 'qwen']) {
      expect(
        resolveImagePaste({
          presetId,
          platform: 'linux',
          imagePath: SAMPLE_ABS,
          relativePath: SAMPLE_REL,
        })
      ).toEqual({ type: 'paste-text', text: `${SAMPLE_REL} ` })
    }
  })
})

describe('preset alias and command inference', () => {
  it('inherits capabilities through base_preset_id for custom aliases', () => {
    expect(
      resolveImagePaste({
        presetId: 'company-claude-wrapper',
        basePresetId: 'claude',
        platform: 'win32',
        imagePath: SAMPLE_ABS,
      })
    ).toEqual({ type: 'send', data: '\u001bv' })
  })

  it('infers the CLI from binary paths, wrappers, env prefixes, and Windows executables', () => {
    expect(resolveImagePasteBrand({ command: '/usr/local/bin/codex --full-auto' })).toBe('codex')
    expect(resolveImagePasteBrand({ command: '"C:\\Tools\\claude.cmd" --model sonnet' })).toBe(
      'claude'
    )
    expect(resolveImagePasteBrand({ command: 'npx -y @qwen-code/qwen-code' })).toBe('qwen')
    expect(resolveImagePasteBrand({ command: 'bunx @google/gemini-cli' })).toBe('gemini')
    expect(resolveImagePasteBrand({ command: 'FOO=1 /opt/homebrew/bin/kimi' })).toBe('kimi')
    expect(resolveImagePasteBrand({ presetId: 'opencode-work' })).toBe('opencode')
  })
})

describe('path paste formatting and fallbacks', () => {
  it('pastes a quoted path for unknown presets or plain shells', () => {
    expect(
      resolveImagePaste({
        presetId: 'custom',
        command: 'python my_agent.py',
        platform: 'darwin',
        imagePath: SAMPLE_ABS,
        relativePath: SAMPLE_REL,
      })
    ).toEqual({ type: 'paste-text', text: SAMPLE_REL })

    expect(
      resolveImagePaste({
        platform: 'darwin',
        imagePath: "/Users/dev/My Project's/img.png",
      })
    ).toEqual({ type: 'paste-text', text: `'/Users/dev/My Project'\\''s/img.png'` })

    expect(
      resolveImagePaste({
        platform: 'win32',
        imagePath: 'C:\\Users\\Foo Bar\\AppData\\Local\\Temp\\img.png',
      })
    ).toEqual({ type: 'paste-text', text: '"C:\\Users\\Foo Bar\\AppData\\Local\\Temp\\img.png"' })
  })

  it('doubles trailing backslashes before closing quotes on Windows and quotes @mentions with spaces', () => {
    expect(
      resolveImagePaste({
        platform: 'win32',
        imagePath: 'C:\\My Folder\\',
      })
    ).toEqual({ type: 'paste-text', text: '"C:\\My Folder\\\\"' })

    expect(
      resolveImagePaste({
        presetId: 'opencode',
        platform: 'win32',
        imagePath: 'C:\\My Folder\\img.png',
        relativePath: '.agent-studio/tasks/t-1/clipboard/my img.png',
        preferFilePath: true,
      })
    ).toEqual({
      type: 'paste-text',
      text: '@".agent-studio/tasks/t-1/clipboard/my img.png" ',
    })
  })

  it('honors preferFilePath and preferRelativePath overrides', () => {
    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'darwin',
        imagePath: SAMPLE_ABS,
        relativePath: SAMPLE_REL,
        preferFilePath: true,
      })
    ).toEqual({ type: 'paste-text', text: `${SAMPLE_REL} ` })

    expect(
      resolveImagePaste({
        presetId: 'claude',
        platform: 'darwin',
        imagePath: '/Users/dev/My Project/.agent-studio/tasks/t-1/clipboard/a.png',
        relativePath: SAMPLE_REL,
        preferFilePath: true,
        preferRelativePath: false,
      })
    ).toEqual({
      type: 'paste-text',
      text: `'/Users/dev/My Project/.agent-studio/tasks/t-1/clipboard/a.png' `,
    })
  })

  it('encodes shortcuts in legacy and Kitty keyboard protocols', () => {
    expect(encodeImagePasteShortcut('ctrl+v', false)).toBe('\u0016')
    expect(encodeImagePasteShortcut('ctrl+v', true)).toBe('\u001b[118;5u')
    expect(encodeImagePasteShortcut('alt+v', false)).toBe('\u001bv')
    expect(encodeImagePasteShortcut('alt+v', true)).toBe('\u001b[118;3u')
  })
})

describe('clipboard path validation helpers', () => {
  it('accepts safe task IDs and rejects traversal or special characters', () => {
    expect(sanitizeClipboardTaskId('1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e')).toBe(
      '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e'
    )
    expect(sanitizeClipboardTaskId(' t-abc_123 ')).toBe('t-abc_123')
    expect(sanitizeClipboardTaskId('a')).toBe('a')
    expect(sanitizeClipboardTaskId('a'.repeat(80))).toBe('a'.repeat(80))
    for (const bad of [
      '',
      '   ',
      '..',
      '../etc',
      'a/b',
      'a\\b',
      'a\u0000b',
      '-leading-dash',
      '_leading_underscore',
      'a.b',
      42,
      null,
    ]) {
      expect(sanitizeClipboardTaskId(bad)).toBeNull()
    }
    expect(sanitizeClipboardTaskId('a'.repeat(81))).toBeNull()
  })

  it('builds sortable, filesystem-safe PNG filenames and workspace-relative paths', () => {
    const name = buildClipboardImageFileName(new Date(2026, 11, 9, 8, 5, 3), 'ABCD-1234-zzzz')
    expect(name).toBe('20261209-080503-abcd1234.png')
    expect(buildClipboardImageRelativePath('t-123', name)).toBe(
      '.agent-studio/tasks/t-123/clipboard/20261209-080503-abcd1234.png'
    )
    expect(buildClipboardImageRelativePath('../escape', name)).toBeNull()
    expect(buildClipboardImageRelativePath('t-123', '../../evil.png')).toBeNull()
  })
})

describe('persistClipboardImage', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03])
  const fixedNow = new Date(2026, 11, 9, 12, 0, 0)

  it('writes PNG into the gitignored task workspace and returns forward-slash relativePath', async () => {
    const projectRoot = makeTempDir('studio-clip-proj-')
    const osTemp = makeTempDir('studio-clip-tmp-')
    const taskId = '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e'

    const result = await persistClipboardImage({
      png,
      taskId,
      resolveProjectRoot: (id) => (id === taskId ? projectRoot : null),
      tempDir: osTemp,
      now: fixedNow,
      randomPart: 'deadbeefcafe',
    })

    expect(result.hasImage).toBe(true)
    expect(result.relativePath).toBe(
      `.agent-studio/tasks/${taskId}/clipboard/20261209-120000-deadbeef.png`
    )
    expect(result.filePath).toBe(join(projectRoot, ...(result.relativePath ?? '').split('/')))
    expect(readFileSync(result.filePath ?? '')).toEqual(png)
    expect(readFileSync(join(projectRoot, '.agent-studio', '.gitignore'), 'utf8')).toBe('*\n')
  })

  it('ensures .agent-studio/.gitignore ignores everything without clobbering existing lines', async () => {
    const projectRoot = makeTempDir('studio-clip-proj-')
    const osTemp = makeTempDir('studio-clip-tmp-')
    const studioDir = join(projectRoot, '.agent-studio')
    const { mkdirSync } = await import('node:fs')
    mkdirSync(studioDir, { recursive: true })
    writeFileSync(join(studioDir, '.gitignore'), '# custom\n!keep', 'utf8')

    await persistClipboardImage({
      png,
      taskId: 't-1',
      resolveProjectRoot: () => projectRoot,
      tempDir: osTemp,
      now: fixedNow,
      randomPart: 'cafe1234',
    })

    expect(readFileSync(join(studioDir, '.gitignore'), 'utf8')).toBe('# custom\n!keep\n*\n')
  })

  it('falls back to temp storage for missing, unknown, or traversal task IDs', async () => {
    const projectRoot = makeTempDir('studio-clip-proj-')
    const osTemp = makeTempDir('studio-clip-tmp-')

    for (const taskId of [undefined, '../../outside', 'deleted-task']) {
      const result = await persistClipboardImage({
        png,
        taskId,
        resolveProjectRoot: (id) => (id === 'known-task' ? projectRoot : null),
        tempDir: osTemp,
        now: fixedNow,
        randomPart: 'feedface00',
      })
      expect(result.hasImage).toBe(true)
      expect(result.relativePath).toBeUndefined()
      expect(result.filePath).toBe(
        join(osTemp, 'agent-studio-clipboard', '20261209-120000-feedface.png')
      )
      expect(existsSync(result.filePath ?? '')).toBe(true)
    }
    expect(existsSync(join(projectRoot, '.agent-studio'))).toBe(false)
  })

  it('falls back to temp storage when snapshot lookup fails and returns hasImage=false for empty PNG', async () => {
    const osTemp = makeTempDir('studio-clip-tmp-')
    const result = await persistClipboardImage({
      png,
      taskId: 't-1',
      resolveProjectRoot: () => {
        throw new Error('kernel offline')
      },
      tempDir: osTemp,
      now: fixedNow,
      randomPart: 'abcd1234',
    })
    expect(result.hasImage).toBe(true)
    expect(result.filePath).toContain(join(osTemp, 'agent-studio-clipboard'))

    const empty = await persistClipboardImage({
      png: Buffer.alloc(0),
      taskId: 't-1',
      resolveProjectRoot: () => null,
      tempDir: osTemp,
    })
    expect(empty).toEqual({ hasImage: false })
  })

  it('schedules cleanup only for managed clipboard PNGs and leaves unrelated files intact', async () => {
    const projectRoot = makeTempDir('studio-clip-proj-')
    const osTemp = makeTempDir('studio-clip-tmp-')
    const taskId = '1a7ae9c9-2e74-485a-9f6e-43d3946fbf4e'

    const taskImage = await persistClipboardImage({
      png,
      taskId,
      resolveProjectRoot: () => projectRoot,
      tempDir: osTemp,
      now: fixedNow,
      randomPart: 'abcd1234',
    })
    const tempImage = await persistClipboardImage({
      png,
      taskId: undefined,
      resolveProjectRoot: () => null,
      tempDir: osTemp,
      now: fixedNow,
      randomPart: 'ef567890',
    })
    const unrelated = join(projectRoot, '20261209-120000-abcd1234.png')
    writeFileSync(unrelated, png)

    expect(isManagedClipboardImagePath(taskImage.filePath, osTemp)).toBe(true)
    expect(isManagedClipboardImagePath(tempImage.filePath, osTemp)).toBe(true)
    expect(isManagedClipboardImagePath(unrelated, osTemp)).toBe(false)
    expect(isManagedClipboardImagePath('/tmp/notes.txt', osTemp)).toBe(false)
    expect(isManagedClipboardImagePath('relative/path.png', osTemp)).toBe(false)
    expect(isManagedClipboardImagePath(null, osTemp)).toBe(false)

    expect(
      scheduleUnusedClipboardImageCleanup({
        filePath: taskImage.filePath,
        tempDir: osTemp,
        delayMs: 5,
      })
    ).toBe(true)
    expect(
      scheduleUnusedClipboardImageCleanup({
        filePath: tempImage.filePath,
        tempDir: osTemp,
        delayMs: 5,
      })
    ).toBe(true)
    expect(
      scheduleUnusedClipboardImageCleanup({ filePath: unrelated, tempDir: osTemp, delayMs: 5 })
    ).toBe(false)

    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(existsSync(taskImage.filePath ?? '')).toBe(false)
    expect(existsSync(tempImage.filePath ?? '')).toBe(false)
    expect(existsSync(unrelated)).toBe(true)
  })
})
