import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { build } from 'vite'

const root = resolve(import.meta.dirname, '..')
// Start from a clean `out/` so no stale Electron main/preload bundles survive into staging.
rmSync(resolve(root, 'out'), { recursive: true, force: true })

await build({ configFile: resolve(root, 'vite.node.config.ts'), mode: 'production' })
await build({ configFile: resolve(root, 'vite.config.ts'), mode: 'production' })
