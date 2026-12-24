#!/usr/bin/env node
// Generates the macOS installer icons (committed) and the versioned Retina DMG background TIFF.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDmgBackgroundSvg,
  buildInstallerIconSvg,
  decodePng,
  extractBrandParts,
  transferAlpha,
} from './art.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(HERE, '..', '..')
export const INSTALLER_ASSETS_DIR = join(HERE, 'Assets')

const SOURCE_ICON_SVG = join(REPO_ROOT, 'resources', 'icon.svg')
const STABLE_ICON_PNG = join(REPO_ROOT, 'resources', 'icon.png')

export const DMG_BACKGROUND_SIZE = { width: 640, height: 400 }

const ICONSET_SLOTS = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024],
]

const CHANNELS = [
  { key: 'stable', beta: false, baseName: 'installer-icon' },
  { key: 'beta', beta: true, baseName: 'installer-icon-beta' },
]

export const installerIconPath = (channelKey) => {
  const channel = CHANNELS.find((candidate) => candidate.key === channelKey)
  if (!channel) throw new Error(`Unknown installer channel: ${channelKey}`)
  return join(INSTALLER_ASSETS_DIR, `${channel.baseName}.icns`)
}

const requireDarwin = (what) => {
  if (process.platform !== 'darwin') {
    throw new Error(`${what} requires macOS (qlmanage/sips/tiffutil/iconutil)`)
  }
}

const rasterizeSvg = (svgPath, size, workDir) => {
  execFileSync('qlmanage', ['-t', '-s', String(size), '-o', workDir, svgPath], { stdio: 'pipe' })
  const rendered = join(workDir, `${basename(svgPath)}.png`)
  if (!existsSync(rendered)) throw new Error(`qlmanage did not produce ${rendered}`)
  return rendered
}

const resizePng = (sourcePng, width, height, outPath) => {
  execFileSync('sips', ['-z', String(height), String(width), sourcePng, '--out', outPath], {
    stdio: 'pipe',
  })
  return outPath
}

// qlmanage centers a non-square SVG inside a square canvas; framing it in a square first keeps
// the crop deterministic at both 1x and 2x.
const rasterizeExact = (svg, width, height, workDir, name) => {
  const side = Math.max(width, height)
  const dx = Math.round((side - width) / 2)
  const dy = Math.round((side - height) / 2)
  const attrs = (svg.match(/<svg([^>]*)>/)?.[1] ?? '').replace(
    /\s(width|height|viewBox)="[^"]*"/g,
    ''
  )
  const framed = svg
    .replace(
      /<svg[^>]*>/,
      `<svg${attrs} width="${side}" height="${side}" viewBox="0 0 ${side} ${side}"><g transform="translate(${dx},${dy})">`
    )
    .replace(/<\/svg>\s*$/, '</g></svg>')
  const svgPath = join(workDir, `${name}.svg`)
  writeFileSync(svgPath, `${framed}\n`)
  const raw = rasterizeSvg(svgPath, side, workDir)
  const cropped = join(workDir, `${name}-exact.png`)
  execFileSync('sips', ['-c', String(height), String(width), raw, '--out', cropped], {
    stdio: 'pipe',
  })
  const decoded = decodePng(readFileSync(cropped))
  if (decoded.width !== width || decoded.height !== height) {
    throw new Error(`Expected ${width}x${height} render, got ${decoded.width}x${decoded.height}`)
  }
  return cropped
}

const buildIcns = (png1024, outIcns, workDir, name) => {
  const iconset = join(workDir, `${name}.iconset`)
  mkdirSync(iconset)
  for (const [slotName, size] of ICONSET_SLOTS) {
    resizePng(png1024, size, size, join(iconset, slotName))
  }
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', outIcns], { stdio: 'pipe' })
}

const alphaSourceFor = (beta) => {
  const betaPng = join(REPO_ROOT, 'resources', 'icon-beta.png')
  return beta && existsSync(betaPng) ? betaPng : STABLE_ICON_PNG
}

const generateIcons = ({ check }) => {
  const brand = extractBrandParts(SOURCE_ICON_SVG)
  if (check) {
    for (const channel of CHANNELS) {
      const svgPath = join(INSTALLER_ASSETS_DIR, `${channel.baseName}.svg`)
      const icnsPath = installerIconPath(channel.key)
      const expected = buildInstallerIconSvg({ ...brand, beta: channel.beta })
      if (!existsSync(svgPath) || readFileSync(svgPath, 'utf8') !== expected) {
        throw new Error(`${basename(svgPath)} is stale; run pnpm icons:installer`)
      }
      if (!existsSync(icnsPath) || readFileSync(icnsPath).subarray(0, 4).toString() !== 'icns') {
        throw new Error(`${basename(icnsPath)} is missing or invalid; run pnpm icons:installer`)
      }
    }
    console.log('Installer icons match resources/icon.svg')
    return
  }
  requireDarwin('Generating installer icons')
  mkdirSync(INSTALLER_ASSETS_DIR, { recursive: true })
  const workDir = mkdtempSync(join(tmpdir(), 'studio-installer-icons-'))
  try {
    for (const channel of CHANNELS) {
      const svg = buildInstallerIconSvg({ ...brand, beta: channel.beta })
      const svgPath = join(INSTALLER_ASSETS_DIR, `${channel.baseName}.svg`)
      writeFileSync(svgPath, svg)
      const raw = rasterizeSvg(svgPath, 1024, workDir)
      const pngPath = join(workDir, `${channel.baseName}-1024.png`)
      writeFileSync(
        pngPath,
        transferAlpha(readFileSync(raw), readFileSync(alphaSourceFor(channel.beta)))
      )
      buildIcns(pngPath, installerIconPath(channel.key), workDir, channel.baseName)
    }
    console.log('Generated scripts/mac-installer/Assets/installer-icon{,-beta}.{svg,icns}')
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

/** Renders the 1x + 2x DMG window background into a single Retina TIFF at `outPath`. */
export const renderDmgBackgroundTiff = ({ productName, version, beta, outPath }) => {
  requireDarwin('Rendering the DMG background')
  const { width, height } = DMG_BACKGROUND_SIZE
  const workDir = mkdtempSync(join(tmpdir(), 'studio-dmg-bg-'))
  try {
    const svg = buildDmgBackgroundSvg({ productName, version, beta })
    const png2x = rasterizeExact(svg, width * 2, height * 2, workDir, 'dmg-bg@2x')
    const png1x = resizePng(png2x, width, height, join(workDir, 'dmg-bg.png'))
    mkdirSync(dirname(outPath), { recursive: true })
    execFileSync('tiffutil', ['-cathidpicheck', png1x, png2x, '-out', outPath], { stdio: 'pipe' })
    if (!existsSync(outPath)) throw new Error(`tiffutil did not produce ${outPath}`)
    return outPath
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

const parseArgs = (argv) => {
  const [command, ...rest] = argv
  const options = { command: command ?? 'icons', check: false, channel: 'stable', version: '' }
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (arg === '--check') options.check = true
    else if (arg === '--channel') options.channel = rest[++i] ?? ''
    else if (arg === '--version') options.version = rest[++i] ?? ''
    else if (arg === '--out') options.out = rest[++i] ?? ''
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  if (options.command === 'icons') {
    generateIcons({ check: options.check })
    return
  }
  if (options.command === 'background') {
    if (!options.version || !options.out) {
      throw new Error('background requires --version <v> and --out <path.tiff>')
    }
    const beta = options.channel === 'beta'
    const productName = beta ? 'Agent Studio Beta' : 'Agent Studio'
    renderDmgBackgroundTiff({
      productName,
      version: options.version,
      beta,
      outPath: resolve(options.out),
    })
    console.log(`Wrote ${resolve(options.out)}`)
    return
  }
  throw new Error(`Unknown command: ${options.command} (expected "icons" or "background")`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
