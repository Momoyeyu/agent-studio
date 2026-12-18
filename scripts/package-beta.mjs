#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BETA_APP_ID = 'dev.agentstudio.app.beta'
const BETA_PRODUCT_NAME = 'Agent Studio Beta'
const BETA_PLATFORMS = {
  mac: { flag: '--mac', icon: 'resources/icon-beta.icns' },
  win: { flag: '--win', icon: 'resources/icon-beta.ico' },
  linux: { flag: '--linux', icon: 'resources/icon-beta.png' },
}

const parseArgs = (argv) => {
  const options = { platform: 'mac', target: 'default', outDir: '', dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--platform') options.platform = argv[++i] ?? 'mac'
    else if (arg === '--target') options.target = argv[++i] ?? 'default'
    else if (arg === '--out-dir') options.outDir = argv[++i] ?? ''
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const resolveGitSha = () => {
  const explicit = process.env.AGENT_STUDIO_BUILD_SHA?.trim()
  if (explicit) return explicit.slice(0, 12)
  return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  }).trim()
}

const isSameOrInside = (parent, child) => {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const assertSafeOutputDir = (outDir) => {
  const resolved = resolve(outDir)
  const forbidden = [
    '/Applications',
    join(homedir(), 'Applications'),
    join(homedir(), '.agent-studio'),
  ]
  const hit = forbidden.find((dir) => isSameOrInside(resolve(dir), resolved))
  if (hit) throw new Error(`Refusing to package Beta into protected path ${resolve(hit)}`)
  return resolved
}

const run = (args, env) => {
  const result = spawnSync('pnpm', ['exec', ...args], { cwd: REPO_ROOT, env, stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  const platformSpec = BETA_PLATFORMS[options.platform]
  if (!platformSpec) {
    throw new Error(`Unsupported platform: ${options.platform}`)
  }
  if (!existsSync(join(REPO_ROOT, platformSpec.icon))) {
    throw new Error(`Missing ${platformSpec.icon}; run pnpm icons:beta first`)
  }
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const baseVersion = String(pkg.version).split('-')[0]
  const sha = resolveGitSha()
  const shortSha = sha.slice(0, 7)
  const betaVersion = `${baseVersion}-beta.${shortSha}`
  const outDir = assertSafeOutputDir(
    options.outDir ||
      process.env.AGENT_STUDIO_BETA_OUT_DIR ||
      join(REPO_ROOT, 'release-beta', betaVersion)
  )
  const buildEnv = {
    ...process.env,
    AGENT_STUDIO_CHANNEL: 'beta',
    AGENT_STUDIO_BUILD_SHA: shortSha,
  }
  const builderArgs = [
    'electron-builder',
    platformSpec.flag,
    ...(options.target === 'default' ? [] : [options.target]),
    '--config',
    'electron-builder-beta.yml',
    `-c.appId=${BETA_APP_ID}`,
    `-c.productName=${BETA_PRODUCT_NAME}`,
    `-c.directories.output=${outDir}`,
    `-c.extraMetadata.version=${betaVersion}`,
    `-c.artifactName=Agent-Studio-Beta-\${version}-\${arch}.\${ext}`,
    `-c.nsis.shortcutName=${BETA_PRODUCT_NAME}`,
  ]
  if (options.dryRun) {
    console.log(JSON.stringify({ betaVersion, outDir, builderArgs }, null, 2))
    return
  }
  run(['electron-vite', 'build'], buildEnv)
  run(builderArgs, buildEnv)
  console.log(JSON.stringify({ channel: 'beta', version: betaVersion, sha, outDir }, null, 2))
  console.log('Note: out/ now contains a Beta build; run pnpm build before packaging stable.')
}

main()
