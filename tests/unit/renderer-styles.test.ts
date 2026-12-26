import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'
import { expect, it } from 'vitest'

it('scans renderer and shared UI sources inside an ignored archive directory', async () => {
  const cwd = process.cwd()
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'studio-style-scan-')))
  const archive = join(parent, 'archive')
  const src = join(archive, 'src')
  const root = join(src, 'renderer')
  const entry = join(root, 'src', 'index.css')
  try {
    // Windows AppData can ignore the entire build, including an unpacked source archive.
    writeFileSync(join(parent, '.gitignore'), '*\n')
    mkdirSync(join(root, 'src', 'components'), { recursive: true })
    mkdirSync(join(src, 'ui'), { recursive: true })
    copyFileSync(new URL('../../src/.ignore', import.meta.url), join(src, '.ignore'))
    writeFileSync(entry, '@tailwind utilities; @source "../../ui";')
    writeFileSync(join(root, 'src', 'components', 'Layout.tsx'), '<div className="flex" />')
    writeFileSync(join(src, 'ui', 'Button.tsx'), '<button className="inline-grid" />')

    // The scanner discovers ancestor ignore files from the build's working directory.
    process.chdir(archive)
    const result = await build({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [tailwindcss()],
      build: { write: false, rollupOptions: { input: entry } },
    })
    if (!('output' in result)) throw new Error('Expected a single renderer build')
    const css = result.output.find((item) => item.fileName.endsWith('.css'))
    if (css?.type !== 'asset') throw new Error('Missing renderer stylesheet')
    expect(css.source).toMatch(/\.flex\s*\{/)
    expect(css.source).toMatch(/\.inline-grid\s*\{/)
  } finally {
    process.chdir(cwd)
    rmSync(parent, { recursive: true, force: true })
  }
})
