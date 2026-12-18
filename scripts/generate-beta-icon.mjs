#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_SVG = join(REPO_ROOT, 'resources', 'icon.svg')
const OUT_SVG = join(REPO_ROOT, 'resources', 'icon-beta.svg')
const OUT_PNG = join(REPO_ROOT, 'resources', 'icon-beta.png')
const OUT_ICNS = join(REPO_ROOT, 'resources', 'icon-beta.icns')
const OUT_ICO = join(REPO_ROOT, 'resources', 'icon-beta.ico')

const ICO_SIZES = [16, 32, 48, 64, 128, 256]
const PREVIEW_SIZES = [16, 32, 64, 128, 256, 512]
const BEVEL_ANCHOR =
  '    <use href="#tile" stroke="#02040A" stroke-opacity=".55" stroke-width="30" filter="url(#innerSoft)"/>'

const BETA_DEFS = `    <linearGradient id="betaRibbon" x1="140" y1="910" x2="900" y2="810" gradientUnits="userSpaceOnUse">
      <stop stop-color="#2848C8"/><stop offset=".38" stop-color="#3655E8"/><stop offset=".68" stop-color="#2B86C9"/><stop offset="1" stop-color="#22A69E"/>
    </linearGradient>
    <filter id="betaLabelShadow" x="-20%" y="-40%" width="140%" height="180%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#050B24" flood-opacity=".35"/>
    </filter>
  </defs>`

// Left-low -> right-high diagonal sash clipped by #tileClip; at x=622 its top edge (y=828)
// stays 25px below the teal worker tile bottom (y=803), leaving all leader/worker tiles intact.
const BETA_RIBBON = `    <g>
      <path d="M80 876L944 800V944H80V876Z" fill="url(#betaRibbon)"/>
      <path d="M80 876L944 800" stroke="#4ED7CA" stroke-opacity=".22" stroke-width="10" filter="url(#glow)"/>
      <path d="M80 876L944 800" stroke="#BDF6FF" stroke-opacity=".55" stroke-width="2"/>
      <text x="515" y="902" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif" font-size="56" font-weight="800" letter-spacing="6" fill="#FFFFFF" fill-opacity=".97" filter="url(#betaLabelShadow)">BETA</text>
    </g>
${BEVEL_ANCHOR}`

const renderBetaSvg = (sourceSvg) => {
  if (!sourceSvg.includes('</defs>') || !sourceSvg.includes(BEVEL_ANCHOR)) {
    throw new Error(
      'resources/icon.svg layout changed; update Beta ribbon anchors before regenerating'
    )
  }
  return sourceSvg.replace('  </defs>', BETA_DEFS).replace(BEVEL_ANCHOR, BETA_RIBBON)
}

const encodeIco = (entries) => {
  const headerSize = 6 + entries.length * 16
  const header = Buffer.alloc(headerSize)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  let offset = headerSize
  entries.forEach(({ size, png }, index) => {
    const entry = 6 + index * 16
    header[entry] = size >= 256 ? 0 : size
    header[entry + 1] = size >= 256 ? 0 : size
    header.writeUInt16LE(1, entry + 4)
    header.writeUInt16LE(32, entry + 6)
    header.writeUInt32LE(png.length, entry + 8)
    header.writeUInt32LE(offset, entry + 12)
    offset += png.length
  })
  return Buffer.concat([header, ...entries.map((entry) => entry.png)])
}

const resizePng = (sourcePng, size, outPath) => {
  execFileSync('sips', ['-z', String(size), String(size), sourcePng, '--out', outPath], {
    stdio: 'pipe',
  })
  return outPath
}

const rasterizeSvg = (svgPath, workDir) => {
  execFileSync('qlmanage', ['-t', '-s', '1024', '-o', workDir, svgPath], { stdio: 'pipe' })
  const rendered = join(workDir, `${basename(svgPath)}.png`)
  if (!existsSync(rendered)) throw new Error(`qlmanage did not produce ${rendered}`)
  return rendered
}

const buildIcns = (png1024, workDir) => {
  const iconset = join(workDir, 'icon-beta.iconset')
  mkdirSync(iconset)
  const slots = [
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
  for (const [name, size] of slots) resizePng(png1024, size, join(iconset, name))
  execFileSync('iconutil', ['-c', 'icns', iconset, '-o', OUT_ICNS], { stdio: 'pipe' })
}

const parseArgs = (argv) => {
  const options = { svgOnly: false, check: false, previewDir: '' }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--svg-only') options.svgOnly = true
    else if (arg === '--check') options.check = true
    else if (arg === '--preview-dir') options.previewDir = argv[++i] ?? ''
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

const main = () => {
  const options = parseArgs(process.argv.slice(2))
  const betaSvg = renderBetaSvg(readFileSync(SOURCE_SVG, 'utf8'))
  if (options.check) {
    const current = existsSync(OUT_SVG) ? readFileSync(OUT_SVG, 'utf8') : ''
    if (current !== betaSvg)
      throw new Error('resources/icon-beta.svg is stale; run pnpm icons:beta')
    console.log('resources/icon-beta.svg matches resources/icon.svg + Beta ribbon')
    return
  }
  writeFileSync(OUT_SVG, betaSvg)
  if (options.svgOnly) {
    console.log('Wrote resources/icon-beta.svg')
    return
  }
  if (process.platform !== 'darwin') {
    throw new Error(
      'Rasterizing Beta icons requires macOS (qlmanage/sips/iconutil); use --svg-only elsewhere'
    )
  }

  const workDir = mkdtempSync(join(tmpdir(), 'studio-beta-icon-'))
  try {
    const png1024 = rasterizeSvg(OUT_SVG, workDir)
    writeFileSync(OUT_PNG, readFileSync(png1024))
    buildIcns(png1024, workDir)
    const icoEntries = ICO_SIZES.map((size) => {
      const resized = resizePng(png1024, size, join(workDir, `ico-${size}.png`))
      return { size, png: readFileSync(resized) }
    })
    writeFileSync(OUT_ICO, encodeIco(icoEntries))
    if (options.previewDir) {
      const previewDir = resolve(options.previewDir)
      mkdirSync(previewDir, { recursive: true })
      for (const size of PREVIEW_SIZES) {
        resizePng(png1024, size, join(previewDir, `beta-icon-${size}.png`))
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
  console.log('Generated resources/icon-beta.{svg,png,icns,ico}')
}

main()
