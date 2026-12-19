#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync, inflateSync } from 'node:zlib'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SOURCE_SVG = join(REPO_ROOT, 'resources', 'icon.svg')
const STABLE_PNG = join(REPO_ROOT, 'resources', 'icon.png')
const OUT_SVG = join(REPO_ROOT, 'resources', 'icon-beta.svg')
const OUT_PNG = join(REPO_ROOT, 'resources', 'icon-beta.png')
const OUT_ICNS = join(REPO_ROOT, 'resources', 'icon-beta.icns')
const OUT_ICO = join(REPO_ROOT, 'resources', 'icon-beta.ico')

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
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

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

const crc32 = (buf) => {
  let crc = 0xffffffff
  for (const byte of buf) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const pngChunk = (type, data) => {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(data.length, 0)
  header.write(type, 4, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), data])), 0)
  return Buffer.concat([header, data, crc])
}

const paeth = (a, b, c) => {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

const unfilterByte = (filter, raw, left, up, upLeft) => {
  if (filter === 1) return raw + left
  if (filter === 2) return raw + up
  if (filter === 3) return raw + Math.floor((left + up) / 2)
  if (filter === 4) return raw + paeth(left, up, upLeft)
  return raw
}

const decodePng = (buffer) => {
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('Invalid PNG signature')
  let offset = 8
  let width = 0
  let height = 0
  let channels = 0
  const idats = []
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8]
      const colorType = data[9]
      const interlace = data[12]
      if (depth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format: depth=${depth} colorType=${colorType} interlace=${interlace}`
        )
      }
      channels = colorType === 6 ? 4 : 3
    } else if (type === 'IDAT') {
      idats.push(data)
    }
    offset += 12 + length
  }
  const raw = inflateSync(Buffer.concat(idats))
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)]
    const row = y * stride
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? pixels[row + x - channels] : 0
      const up = y > 0 ? pixels[row - stride + x] : 0
      const upLeft = x >= channels && y > 0 ? pixels[row - stride + x - channels] : 0
      pixels[row + x] = unfilterByte(filter, raw[y * (stride + 1) + 1 + x], left, up, upLeft) & 0xff
    }
  }
  if (channels === 4) return { width, height, rgba: pixels }
  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0, j = 0; i < pixels.length; i += 3, j += 4) {
    pixels.copy(rgba, j, i, i + 3)
    rgba[j + 3] = 255
  }
  return { width, height, rgba }
}

const encodePng = ({ width, height, rgba }) => {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

// qlmanage composites SVGs onto opaque white; diffing beta vs orig isolates the ribbon,
// which is applied only onto fully opaque pixels of the stable icon to preserve alpha/shadows.
const compositeBetaPng = (stablePng, origPng, betaPng) => {
  const stable = decodePng(stablePng)
  const orig = decodePng(origPng)
  const beta = decodePng(betaPng)
  const sameSize = (img) => img.width === 1024 && img.height === 1024
  if (!sameSize(stable) || !sameSize(orig) || !sameSize(beta)) {
    throw new Error('Stable icon and qlmanage renders must all be 1024x1024')
  }
  const rgba = Buffer.from(stable.rgba)
  let copied = 0
  for (let i = 0; i < rgba.length; i += 4) {
    const diff = Math.max(
      Math.abs(beta.rgba[i] - orig.rgba[i]),
      Math.abs(beta.rgba[i + 1] - orig.rgba[i + 1]),
      Math.abs(beta.rgba[i + 2] - orig.rgba[i + 2])
    )
    if (diff <= 2 || stable.rgba[i + 3] !== 255) continue
    rgba[i] = beta.rgba[i]
    rgba[i + 1] = beta.rgba[i + 1]
    rgba[i + 2] = beta.rgba[i + 2]
    copied += 1
  }
  return { png: encodePng({ width: 1024, height: 1024, rgba }), copied }
}

const cornerAlphas = ({ width, height, rgba }) =>
  [0, width - 1, (height - 1) * width, height * width - 1].map((index) => rgba[index * 4 + 3])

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

const writeCheckerPreview = (png1024, previewDir, workDir) => {
  const resized = resizePng(png1024, 256, join(workDir, 'checker-src.png'))
  const icon = decodePng(readFileSync(resized))
  const rgba = Buffer.alloc(icon.rgba.length)
  for (let y = 0; y < icon.height; y += 1) {
    for (let x = 0; x < icon.width; x += 1) {
      const i = (y * icon.width + x) * 4
      const bg = (Math.floor(x / 16) + Math.floor(y / 16)) % 2 === 0 ? [22, 26, 36] : [42, 50, 68]
      const alpha = icon.rgba[i + 3]
      for (let c = 0; c < 3; c += 1) {
        rgba[i + c] = Math.round((icon.rgba[i + c] * alpha + bg[c] * (255 - alpha)) / 255)
      }
      rgba[i + 3] = 255
    }
  }
  writeFileSync(join(previewDir, 'beta-icon-256-checker.png'), encodePng({ ...icon, rgba }))
}

const verifyArtifacts = (betaSvg) => {
  const currentSvg = existsSync(OUT_SVG) ? readFileSync(OUT_SVG, 'utf8') : ''
  if (currentSvg !== betaSvg)
    throw new Error('resources/icon-beta.svg is stale; run pnpm icons:beta')
  const stable = decodePng(readFileSync(STABLE_PNG))
  const beta = decodePng(readFileSync(OUT_PNG))
  if (beta.width !== stable.width || beta.height !== stable.height) {
    throw new Error('resources/icon-beta.png dimensions differ from resources/icon.png')
  }
  const corners = cornerAlphas(beta)
  if (corners.some((alpha) => alpha !== 0)) {
    throw new Error(`resources/icon-beta.png corners must be transparent, got alpha=${corners}`)
  }
  if (beta.rgba.equals(stable.rgba)) {
    throw new Error('resources/icon-beta.png must differ from resources/icon.png')
  }
  console.log(
    JSON.stringify({
      svg: 'match',
      width: beta.width,
      height: beta.height,
      cornerAlphas: corners,
      stableCornerAlphas: cornerAlphas(stable),
      differsFromStable: true,
    })
  )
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
    verifyArtifacts(betaSvg)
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
    const origPng = rasterizeSvg(SOURCE_SVG, workDir)
    const betaPng = rasterizeSvg(OUT_SVG, workDir)
    const { png, copied } = compositeBetaPng(
      readFileSync(STABLE_PNG),
      readFileSync(origPng),
      readFileSync(betaPng)
    )
    writeFileSync(OUT_PNG, png)
    buildIcns(OUT_PNG, workDir)
    const icoEntries = ICO_SIZES.map((size) => {
      const resized = resizePng(OUT_PNG, size, join(workDir, `ico-${size}.png`))
      return { size, png: readFileSync(resized) }
    })
    writeFileSync(OUT_ICO, encodeIco(icoEntries))
    if (options.previewDir) {
      const previewDir = resolve(options.previewDir)
      mkdirSync(previewDir, { recursive: true })
      for (const size of PREVIEW_SIZES) {
        resizePng(OUT_PNG, size, join(previewDir, `beta-icon-${size}.png`))
      }
      writeCheckerPreview(OUT_PNG, previewDir, workDir)
    }
    console.log(`Generated resources/icon-beta.{svg,png,icns,ico} (ribbon pixels: ${copied})`)
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

main()
