// Original Agent Studio installer artwork builders (installer app icon + DMG window background).
// Shares the brand tile, gradients, and leader/worker cluster from resources/icon.svg.
import { readFileSync } from 'node:fs'
import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex')
const FONT =
  "-apple-system, 'SF Pro Display', 'SF Pro Text', 'PingFang SC', 'Helvetica Neue', sans-serif"
const MONO = "'SF Mono', ui-monospace, Menlo, monospace"

const DEFS_OPEN = '<defs>'
const DEFS_CLOSE = '</defs>'
const CLUSTER_START = '    <g stroke-linecap="round">'
const CLUSTER_END = '    <use href="#tile" stroke="#02040A"'

/** Extracts the shared <defs> and leader/worker tile cluster from resources/icon.svg. */
export const extractBrandParts = (iconSvgPath) => {
  const source = readFileSync(iconSvgPath, 'utf8')
  const defsStart = source.indexOf(DEFS_OPEN)
  const defsEnd = source.indexOf(DEFS_CLOSE)
  const clusterStart = source.indexOf(CLUSTER_START)
  const clusterEnd = source.indexOf(CLUSTER_END)
  if (
    defsStart < 0 ||
    defsEnd < 0 ||
    clusterStart < 0 ||
    clusterEnd < 0 ||
    clusterEnd <= clusterStart
  ) {
    throw new Error('resources/icon.svg layout changed; update installer art anchors')
  }
  return {
    defs: source.slice(defsStart + DEFS_OPEN.length, defsEnd),
    cluster: source.slice(clusterStart, clusterEnd),
  }
}

const betaIconDefs = `
    <linearGradient id="betaRibbon" x1="140" y1="910" x2="900" y2="810" gradientUnits="userSpaceOnUse">
      <stop stop-color="#2848C8"/><stop offset=".38" stop-color="#3655E8"/><stop offset=".68" stop-color="#2B86C9"/><stop offset="1" stop-color="#22A69E"/>
    </linearGradient>
    <filter id="betaLabelShadow" x="-20%" y="-40%" width="140%" height="180%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#050B24" flood-opacity=".35"/>
    </filter>`

const betaIconRibbon = `<g>
      <path d="M80 876L944 800V944H80V876Z" fill="url(#betaRibbon)"/>
      <path d="M80 876L944 800" stroke="#4ED7CA" stroke-opacity=".22" stroke-width="10" filter="url(#glow)"/>
      <path d="M80 876L944 800" stroke="#BDF6FF" stroke-opacity=".55" stroke-width="2"/>
      <text x="515" y="902" text-anchor="middle" font-family="${FONT}" font-size="56" font-weight="800" letter-spacing="6" fill="#FFFFFF" fill-opacity=".97" filter="url(#betaLabelShadow)">BETA</text>
    </g>`

/** 1024x1024 installer icon: the brand cluster lowered onto an isometric install tray. */
export const buildInstallerIconSvg = ({
  defs,
  cluster,
  beta = false,
}) => `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" fill="none">
  <defs>${defs}
    <linearGradient id="trayTop" x1="240" y1="650" x2="784" y2="810" gradientUnits="userSpaceOnUse">
      <stop stop-color="#2E3A63" stop-opacity=".92"/><stop offset=".45" stop-color="#171E38" stop-opacity=".95"/><stop offset="1" stop-color="#222C52" stop-opacity=".94"/>
    </linearGradient>
    <linearGradient id="trayLeft" x1="196" y1="722" x2="512" y2="842" gradientUnits="userSpaceOnUse">
      <stop stop-color="#1B2444"/><stop offset="1" stop-color="#0D1226"/>
    </linearGradient>
    <linearGradient id="trayRight" x1="828" y1="722" x2="512" y2="842" gradientUnits="userSpaceOnUse">
      <stop stop-color="#232F58"/><stop offset="1" stop-color="#10162E"/>
    </linearGradient>
    <linearGradient id="trayRim" x1="200" y1="650" x2="824" y2="802" gradientUnits="userSpaceOnUse">
      <stop stop-color="#9BF3FF"/><stop offset=".38" stop-color="#5FB4FF"/><stop offset=".72" stop-color="#6D7CFF"/><stop offset="1" stop-color="#4ED7CA"/>
    </linearGradient>
    <linearGradient id="beam" x1="512" y1="510" x2="512" y2="720" gradientUnits="userSpaceOnUse">
      <stop stop-color="#8FE8FF" stop-opacity="0"/><stop offset=".5" stop-color="#6FD4FF" stop-opacity=".48"/><stop offset="1" stop-color="#4ED7CA" stop-opacity=".10"/>
    </linearGradient>
    <linearGradient id="chevron" x1="470" y1="566" x2="554" y2="606" gradientUnits="userSpaceOnUse">
      <stop stop-color="#E8FBFF"/><stop offset=".55" stop-color="#8CD8FF"/><stop offset="1" stop-color="#5B8CFF"/>
    </linearGradient>
    <radialGradient id="slotGlow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(512 722) scale(220 70)">
      <stop stop-color="#5EEAD4" stop-opacity=".32"/><stop offset=".55" stop-color="#3B82F6" stop-opacity=".15"/><stop offset="1" stop-color="#1E3A8A" stop-opacity="0"/>
    </radialGradient>${beta ? betaIconDefs : ''}
  </defs>

  <use href="#tile" fill="#0B0D14" filter="url(#tileShadow)"/>
  <g clip-path="url(#tileClip)">
    <use href="#tile" fill="url(#bg)"/>
    <use href="#tile" fill="url(#cyanBounce)"/>
    <use href="#tile" fill="url(#indigoBounce)"/>
    <rect x="120" y="120" width="784" height="784" fill="url(#grid)"/>
    <rect x="152" y="220" width="720" height="620" fill="url(#isoGrid)"/>
    <g opacity=".30" stroke="#B5D8FF" stroke-width="1">
      <path d="M198 262V212H248M776 212H826V262M198 762V812H248M776 812H826V762"/>
      <path d="M512 156V182M178 512H204M820 512H846"/>
    </g>
    <path d="M438 505L586 505L614 722L410 722Z" fill="url(#beam)" opacity=".5" filter="url(#softBlur)"/>
    <ellipse cx="512" cy="822" rx="280" ry="58" fill="#3B6FFF" fill-opacity=".22" filter="url(#softBlur)"/>
    <ellipse cx="512" cy="832" rx="242" ry="42" fill="#01030A" fill-opacity=".62" filter="url(#softBlur)"/>
    <g filter="url(#deckShadow)">
      <path d="M196 722L512 818V842L196 746V722Z" fill="url(#trayLeft)"/>
      <path d="M828 722L512 818V842L828 746V722Z" fill="url(#trayRight)"/>
      <path d="M512 626L828 722L512 818L196 722L512 626Z" fill="url(#trayTop)"/>
      <path d="M512 652L752 722L512 792L272 722L512 652Z" fill="url(#slotGlow)"/>
      <path d="M512 626L828 722L512 818L196 722L512 626Z" stroke="url(#trayRim)" stroke-width="3" stroke-linejoin="round"/>
      <path d="M200 726L512 821L824 726" stroke="#A9E9FF" stroke-opacity=".56" stroke-width="2.2"/>
      <path d="M512 668L694 722L512 776L330 722L512 668Z" stroke="#8FD8FF" stroke-opacity=".28" stroke-width="1.6" stroke-dasharray="10 8"/>
    </g>
    <g transform="translate(512 372) scale(0.62) translate(-516 -524)">
${cluster}
    </g>
    <g filter="url(#glow)" opacity=".55">
      <path d="M478 556L512 578L546 556" stroke="#7DD3FC" stroke-width="10" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    </g>
    <path d="M478 556L512 578L546 556" stroke="url(#chevron)" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    <path d="M478 578L512 600L546 578" stroke="url(#chevron)" stroke-opacity=".5" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
${beta ? betaIconRibbon : ''}
    <use href="#tile" stroke="#02040A" stroke-opacity=".55" stroke-width="30" filter="url(#innerSoft)"/>
    <use href="#tile" stroke="url(#bevel)" stroke-width="3"/>
    <path d="M242 119C298 102 361 102 512 102C663 102 726 102 782 119" stroke="#EBFDFF" stroke-opacity=".52" stroke-width="1.5" stroke-linecap="round"/>
  </g>
</svg>`

const escapeXml = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * 1280x800 (@2x of a 640x400pt window) DMG background with a centered isometric plinth,
 * product name, version pill, and the bilingual double-click hint.
 *
 * Finder always draws an icon caption below the icon (no `.DS_Store` key can hide it). With
 * `DMG_ICON_CENTER.y = 136` the caption pill lands at y=421..455px, so the plinth sits 44px lower
 * (top vertex y=462px) to give that caption a clear dark band instead of straddling the cyan rim.
 */
export const buildDmgBackgroundSvg = ({ productName, version, beta = false }) => {
  const label = escapeXml(productName)
  const versionText = escapeXml(`v${version}`)
  const pillWidth = Math.max(112, Math.round(versionText.length * 10.5 + 36))
  const pillHalf = Math.round(pillWidth / 2)
  const betaBadge = beta
    ? `  <g transform="translate(1136 54)">
    <rect x="-64" y="-19" width="128" height="38" rx="19" fill="url(#betaTag)"/>
    <text x="0" y="6" text-anchor="middle" font-family="${FONT}" font-size="19" font-weight="800" letter-spacing="3.5" fill="#FFFFFF">BETA</text>
  </g>`
    : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800" viewBox="0 0 1280 800" fill="none">
  <defs>
    <linearGradient id="dmgBg" x1="180" y1="0" x2="1100" y2="800" gradientUnits="userSpaceOnUse">
      <stop stop-color="#141A2E"/><stop offset=".38" stop-color="#0C101E"/><stop offset=".72" stop-color="#151D38"/><stop offset="1" stop-color="#090C15"/>
    </linearGradient>
    <radialGradient id="dmgCyan" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(190 120) rotate(28) scale(700 520)">
      <stop stop-color="#5FD3F3" stop-opacity=".17"/><stop offset=".45" stop-color="#2B6C96" stop-opacity=".06"/><stop offset="1" stop-color="#0B0F1C" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="dmgIndigo" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(1100 700) rotate(-150) scale(680 500)">
      <stop stop-color="#535BFF" stop-opacity=".24"/><stop offset=".45" stop-color="#3B3AAE" stop-opacity=".09"/><stop offset="1" stop-color="#0B0E1A" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="dmgVignette" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(640 380) scale(760 500)">
      <stop stop-color="#000000" stop-opacity="0"/><stop offset=".66" stop-color="#000000" stop-opacity="0"/><stop offset="1" stop-color="#02040A" stop-opacity=".55"/>
    </radialGradient>
    <pattern id="dmgIso" width="96" height="56" patternUnits="userSpaceOnUse" patternTransform="translate(16 8)">
      <path d="M0 28L48 0L96 28L48 56L0 28ZM48 0V56" stroke="#B5D5FF" stroke-opacity=".05" stroke-width="1"/>
    </pattern>
    <radialGradient id="isoFade" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(640 390) scale(660 410)">
      <stop stop-color="#FFFFFF" stop-opacity="1"/><stop offset=".6" stop-color="#FFFFFF" stop-opacity=".5"/><stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
    <mask id="isoMask"><rect width="1280" height="800" fill="url(#isoFade)"/></mask>
    <linearGradient id="plinthTop" x1="380" y1="430" x2="900" y2="586" gradientUnits="userSpaceOnUse">
      <stop stop-color="#28345F" stop-opacity=".86"/><stop offset=".5" stop-color="#161E3A" stop-opacity=".92"/><stop offset="1" stop-color="#212D56" stop-opacity=".88"/>
    </linearGradient>
    <linearGradient id="plinthRim" x1="370" y1="450" x2="910" y2="560" gradientUnits="userSpaceOnUse">
      <stop stop-color="#9BF3FF" stop-opacity=".95"/><stop offset=".4" stop-color="#5FB4FF" stop-opacity=".8"/><stop offset=".75" stop-color="#6D7CFF" stop-opacity=".85"/><stop offset="1" stop-color="#4ED7CA" stop-opacity=".9"/>
    </linearGradient>
    <radialGradient id="plinthGlow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(640 520) scale(370 110)">
      <stop stop-color="#5EEAD4" stop-opacity=".28"/><stop offset=".5" stop-color="#3B82F6" stop-opacity=".15"/><stop offset="1" stop-color="#1E3A8A" stop-opacity="0"/>
    </radialGradient>
    <filter id="blur28" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="28"/></filter>
    <filter id="blur10" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="10"/></filter>
    <linearGradient id="betaTag" x1="-64" y1="0" x2="64" y2="0" gradientUnits="userSpaceOnUse">
      <stop stop-color="#2848C8"/><stop offset=".5" stop-color="#3655E8"/><stop offset="1" stop-color="#22A69E"/>
    </linearGradient>
  </defs>

  <rect width="1280" height="800" fill="url(#dmgBg)"/>
  <rect width="1280" height="800" fill="url(#dmgCyan)"/>
  <rect width="1280" height="800" fill="url(#dmgIndigo)"/>
  <rect width="1280" height="800" fill="url(#dmgIso)" mask="url(#isoMask)"/>
  <rect width="1280" height="800" fill="url(#dmgVignette)"/>
  <g opacity=".26" stroke="#B5D8FF" stroke-width="1.5" fill="none">
    <path d="M64 132V84H112M1168 84H1216V132M64 668V716H112M1168 716H1216V668"/>
  </g>
  <g transform="translate(0 44)">
    <ellipse cx="640" cy="516" rx="345" ry="98" fill="url(#plinthGlow)" filter="url(#blur28)"/>
    <ellipse cx="640" cy="524" rx="272" ry="58" fill="#01030A" fill-opacity=".5" filter="url(#blur28)"/>
    <g>
      <path d="M380 496L640 574V592L380 514V496Z" fill="#0E1428" fill-opacity=".92"/>
      <path d="M900 496L640 574V592L900 514V496Z" fill="#141C38" fill-opacity=".92"/>
      <path d="M640 418L900 496L640 574L380 496L640 418Z" fill="url(#plinthTop)"/>
      <path d="M640 418L900 496L640 574L380 496L640 418Z" stroke="url(#plinthRim)" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M640 446L808 496L640 546L472 496L640 446Z" stroke="#8FD8FF" stroke-opacity=".28" stroke-width="1.5" stroke-dasharray="9 8"/>
    </g>
    <ellipse cx="640" cy="468" rx="152" ry="34" fill="#6FE3FF" fill-opacity=".18" filter="url(#blur10)"/>
    <ellipse cx="640" cy="476" rx="118" ry="26" fill="#01030A" fill-opacity=".45" filter="url(#blur10)"/>
  </g>
  <g transform="translate(640 676)">
    <text x="0" y="0" text-anchor="middle" font-family="${FONT}" font-size="28" font-weight="600" letter-spacing="0.4" fill="#FFFFFF" fill-opacity=".9">${label}</text>
    <g transform="translate(0 34)">
      <rect x="${-pillHalf}" y="-18" width="${pillWidth}" height="28" rx="14" fill="#FFFFFF" fill-opacity=".06" stroke="#FFFFFF" stroke-opacity=".13" stroke-width="1"/>
      <text x="0" y="1" text-anchor="middle" font-family="${MONO}" font-size="16" font-weight="500" fill="#B8D4FF" fill-opacity=".85">${versionText}</text>
    </g>
    <g transform="translate(0 74)" opacity=".7">
      <circle cx="-158" cy="-6" r="9" stroke="#9BD8FF" stroke-opacity=".55" stroke-width="1.6"/>
      <circle cx="-158" cy="-6" r="3.5" fill="#CFEFFF" fill-opacity=".9"/>
      <text x="14" y="0" text-anchor="middle" font-family="${FONT}" font-size="19" font-weight="400" fill="#C7D6F0" fill-opacity=".75">双击安装 · Double-click to install</text>
    </g>
  </g>
${betaBadge}
</svg>`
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

const unfilter = (filter, raw, left, up, upLeft) => {
  if (filter === 1) return raw + left
  if (filter === 2) return raw + up
  if (filter === 3) return raw + ((left + up) >> 1)
  if (filter === 4) return raw + paeth(left, up, upLeft)
  return raw
}

export const decodePng = (buffer) => {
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
      if (data[8] !== 8 || (data[9] !== 6 && data[9] !== 2) || data[12] !== 0) {
        throw new Error(`Unsupported PNG: depth=${data[8]} color=${data[9]} interlace=${data[12]}`)
      }
      channels = data[9] === 6 ? 4 : 3
    } else if (type === 'IDAT') idats.push(data)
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
      pixels[row + x] = unfilter(filter, raw[y * (stride + 1) + 1 + x], left, up, upLeft) & 0xff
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

export const encodePng = ({ width, height, rgba }) => {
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
    pngChunk('IDAT', deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** Replaces an opaque qlmanage render's alpha channel with the app icon's squircle + shadow. */
export const transferAlpha = (renderedPng, alphaSourcePng) => {
  const rendered = decodePng(renderedPng)
  const alpha = decodePng(alphaSourcePng)
  if (rendered.width !== alpha.width || rendered.height !== alpha.height) {
    throw new Error(
      `Alpha mask size mismatch: ${rendered.width}x${rendered.height} vs ${alpha.width}x${alpha.height}`
    )
  }
  const rgba = Buffer.from(rendered.rgba)
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = alpha.rgba[i]
  return encodePng({ width: rendered.width, height: rendered.height, rgba })
}
