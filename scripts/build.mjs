import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '..')
rmSync(resolve(root, 'out'), { recursive: true, force: true })

await build({ configFile: resolve(root, 'vite.node.config.ts'), mode: 'production' })
const { output } = await build({ configFile: resolve(root, 'vite.config.ts'), mode: 'production' })

const styles = output
  .filter((file) => file.type === 'asset' && file.fileName.endsWith('.css'))
  .map((file) => file.source)
  .join('\n')
if (!/\.flex\s*[{,]/.test(styles) || !/\.h-full\s*[{,]/.test(styles)) {
  throw new Error('Missing app layout styles. Check Tailwind source detection and src/.ignore.')
}
