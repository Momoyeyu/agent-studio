import { describe, expect, it } from 'vitest'
import {
  encodeImagePasteShortcut,
  IMAGE_PASTE_CAPABILITIES,
  resolveImagePaste,
  resolveImagePasteBrand,
} from '../../src/shared/image-paste.ts'
import { PUBLIC_CLI_CAPABILITIES } from '../../src/shared/presets.ts'

const SAMPLE_ABS =
  '/Users/dev/project/.agent-studio/tasks/t-123/clipboard/20261209-120000-abcd1234.png'
const SAMPLE_REL = '.agent-studio/tasks/t-123/clipboard/20261209-120000-abcd1234.png'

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
