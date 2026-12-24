// Programmatic Finder `.DS_Store` (Buddy allocator + single-leaf DSDB B-tree) and Alias v2
// writer for headless DMG packaging — no Finder AppleScript, no third-party dependencies.
import { encodeBinaryPlist, plistInt, plistReal } from './bplist.mjs'

const MAC_EPOCH_OFFSET_SECONDS = 2082844800
const ALLOCATOR_OFFSET = 0x800
const ALLOCATOR_SIZE = 0x800
const ALLOCATOR_ADDR = 0x80b
const DSDB_HEADER_ADDR = 0x25
const ROOT_NODE_ADDR = 0x200d
const ROOT_NODE_SIZE = 0x2000
const DSDB_PAGE_SIZE = 4096
const FILE_SIZE = 0x4004
const ALIAS_HEADER_SIZE = 0x96

const toMacEpoch = (date) => Math.floor(date.getTime() / 1000) + MAC_EPOCH_OFFSET_SECONDS

const decodeAddr = (addr) => ({ offset: (addr & ~0x1f) + 4, size: 1 << (addr & 0x1f) })

const toUtf16Be = (text) => {
  const buf = Buffer.alloc(text.length * 2)
  for (let i = 0; i < text.length; i += 1) buf.writeUInt16BE(text.charCodeAt(i), i * 2)
  return buf
}

const fromUtf16Be = (buf) => Buffer.from(buf).swap16().toString('utf16le')

const writePascalString = (target, offset, fieldSize, text) => {
  const bytes = Buffer.from(text, 'latin1').subarray(0, fieldSize - 1)
  target[offset] = bytes.length
  bytes.copy(target, offset + 1)
}

const encodeTlv = (tag, value) => {
  const padding = value.length % 2 === 1 ? 1 : 0
  const out = Buffer.alloc(4 + value.length + padding)
  out.writeUInt16BE(tag, 0)
  out.writeUInt16BE(value.length, 2)
  value.copy(out, 4)
  return out
}

const encodeUtf16Counted = (text) => {
  const body = toUtf16Be(text)
  const out = Buffer.alloc(2 + body.length)
  out.writeUInt16BE(text.length, 0)
  body.copy(out, 2)
  return out
}

/**
 * Builds a minimal Alias v2 record pointing at a file on a mounted HFS+ DMG volume.
 * Finder resolves DMG background aliases by volume name + POSIX path, so CNIDs stay 0/root.
 */
export const encodeAliasRecord = ({
  volumeName,
  targetName,
  relativePath,
  absoluteVolumePath,
  timestamp = new Date(),
}) => {
  const macTime = toMacEpoch(timestamp)
  const header = Buffer.alloc(ALIAS_HEADER_SIZE)
  header.writeUInt16BE(2, 0x06)
  header.writeUInt16BE(0, 0x08)
  writePascalString(header, 0x0a, 28, volumeName)
  header.writeUInt32BE(macTime, 0x26)
  header.write('H+', 0x2a, 'ascii')
  header.writeUInt16BE(0, 0x2c)
  header.writeUInt32BE(2, 0x2e)
  writePascalString(header, 0x32, 64, targetName)
  header.writeUInt32BE(macTime, 0x72)
  header.writeUInt32BE(macTime, 0x76)
  header.writeUInt32BE(0xffffffff, 0x82)

  const dateValue = Buffer.alloc(8)
  dateValue.writeUInt32BE(macTime, 2)
  const records = [
    encodeTlv(0x0000, Buffer.from(volumeName, 'latin1')),
    encodeTlv(0x0010, dateValue),
    encodeTlv(0x0011, dateValue),
    encodeTlv(0x0002, Buffer.from(`${volumeName}:${targetName}`, 'latin1')),
    encodeTlv(0x000e, encodeUtf16Counted(targetName)),
    encodeTlv(0x000f, encodeUtf16Counted(volumeName)),
    encodeTlv(0x0012, Buffer.from(relativePath, 'utf8')),
    encodeTlv(0x0013, Buffer.from(absoluteVolumePath, 'utf8')),
    Buffer.from([0xff, 0xff, 0x00, 0x00]),
  ]
  const out = Buffer.concat([header, ...records])
  if (out.length > 0xffff) throw new Error(`Alias record too large: ${out.length}`)
  out.writeUInt16BE(out.length, 0x04)
  return out
}

export const decodeAliasRecord = (buf) => {
  const aliasSize = buf.readUInt16BE(0x04)
  const version = buf.readUInt16BE(0x06)
  const readPascal = (offset) => buf.toString('latin1', offset + 1, offset + 1 + buf[offset])
  const tags = new Map()
  let cursor = ALIAS_HEADER_SIZE
  while (cursor + 4 <= aliasSize) {
    const tag = buf.readUInt16BE(cursor)
    const length = buf.readUInt16BE(cursor + 2)
    if (tag === 0xffff) break
    tags.set(tag, Buffer.from(buf.subarray(cursor + 4, cursor + 4 + length)))
    cursor += 4 + length + (length % 2)
  }
  const utf16Tag = tags.get(0x000e)
  return {
    aliasSize,
    version,
    volumeName: readPascal(0x0a),
    targetName: readPascal(0x32),
    fsType: buf.toString('ascii', 0x2a, 0x2c),
    relativePosixPath: tags.get(0x0012)?.toString('utf8') ?? null,
    absoluteVolumePath: tags.get(0x0013)?.toString('utf8') ?? null,
    unicodeTargetName: utf16Tag ? fromUtf16Be(utf16Tag.subarray(2)) : null,
  }
}

/** 16-byte Finder icon-location blob: center (x, y) in window points plus fixed flags. */
export const encodeIloc = (x, y) => {
  const buf = Buffer.alloc(16)
  buf.writeUInt32BE(Math.round(x), 0)
  buf.writeUInt32BE(Math.round(y), 4)
  buf.writeUInt32BE(0xffffffff, 8)
  buf.writeUInt32BE(0xffff0000, 12)
  return buf
}

const buildWindowSettings = ({ x, y, width, height }) => ({
  ContainerShowSidebar: false,
  PreviewPaneVisibility: false,
  ShowPathbar: false,
  ShowSidebar: false,
  ShowStatusBar: false,
  ShowTabView: false,
  ShowToolbar: false,
  SidebarWidth: plistInt(180),
  WindowBounds: `{{${x}, ${y}}, {${width}, ${height}}}`,
})

const buildIconViewOptions = ({ backgroundAlias, iconSize, gridSpacing, textSize }) => ({
  arrangeBy: 'none',
  backgroundColorBlue: plistReal(1),
  backgroundColorGreen: plistReal(1),
  backgroundColorRed: plistReal(1),
  backgroundImageAlias: backgroundAlias,
  backgroundType: plistInt(2),
  gridOffsetX: plistReal(0),
  gridOffsetY: plistReal(0),
  gridSpacing: plistReal(gridSpacing),
  iconSize: plistReal(iconSize),
  labelOnBottom: true,
  scrollPositionX: plistReal(0),
  scrollPositionY: plistReal(0),
  showIconPreview: false,
  showItemInfo: false,
  textSize: plistReal(textSize),
  viewOptionsVersion: plistInt(1),
})

const compareRecords = (a, b) => {
  const left = a.name.toLowerCase()
  const right = b.name.toLowerCase()
  if (left !== right) return left < right ? -1 : 1
  if (a.name !== b.name) return a.name < b.name ? -1 : 1
  if (a.id === b.id) return 0
  return a.id < b.id ? -1 : 1
}

const encodeRecord = ({ name, id, type, value }) => {
  const nameBytes = toUtf16Be(name)
  const header = Buffer.alloc(12)
  header.writeUInt32BE(name.length, 0)
  header.write(id, 8, 'ascii')
  let payload
  if (type === 'blob') {
    payload = Buffer.alloc(4 + value.length)
    payload.writeUInt32BE(value.length, 0)
    value.copy(payload, 4)
  } else if (type === 'long') {
    payload = Buffer.alloc(4)
    payload.writeUInt32BE(value, 0)
  } else if (type === 'type') {
    payload = Buffer.from(value, 'ascii')
  } else if (type === 'bool') {
    payload = Buffer.from([value ? 1 : 0])
  } else {
    throw new Error(`Unsupported DS_Store record type: ${type}`)
  }
  return Buffer.concat([
    header.subarray(0, 4),
    nameBytes,
    header.subarray(8),
    Buffer.from(type, 'ascii'),
    payload,
  ])
}

const writeFreeLists = (buf, startOffset) => {
  let cursor = startOffset
  for (let power = 0; power < 32; power += 1) {
    const isFree = (power >= 6 && power <= 10) || power === 12 || (power >= 14 && power <= 30)
    buf.writeUInt32BE(isFree ? 1 : 0, cursor)
    cursor += 4
    if (isFree) {
      buf.writeUInt32BE(2 ** power, cursor)
      cursor += 4
    }
  }
}

/**
 * Builds a complete 16,388-byte `.DS_Store` with one leaf B-tree page, matching the exact
 * block geometry Finder produces for a small read-only DMG window.
 */
export const buildDsStore = ({
  volumeName,
  backgroundFileName = '.background.tiff',
  windowBounds = { x: 360, y: 300, width: 640, height: 428 },
  iconSize = 128,
  gridSpacing = 100,
  textSize = 12,
  items = [],
  timestamp = new Date(),
}) => {
  const backgroundAlias = encodeAliasRecord({
    volumeName,
    targetName: backgroundFileName,
    relativePath: `/${backgroundFileName}`,
    absoluteVolumePath: `/Volumes/${volumeName}`,
    timestamp,
  })
  const records = [
    {
      name: '.',
      id: 'bwsp',
      type: 'blob',
      value: encodeBinaryPlist(buildWindowSettings(windowBounds)),
    },
    { name: '.', id: 'icvl', type: 'type', value: 'icnv' },
    {
      name: '.',
      id: 'icvp',
      type: 'blob',
      value: encodeBinaryPlist(
        buildIconViewOptions({ backgroundAlias, iconSize, gridSpacing, textSize })
      ),
    },
    { name: '.', id: 'vSrn', type: 'long', value: 1 },
    ...items.map(({ name, x, y }) => ({ name, id: 'Iloc', type: 'blob', value: encodeIloc(x, y) })),
  ].sort(compareRecords)

  const encodedRecords = records.map(encodeRecord)
  const leafBodySize = 8 + encodedRecords.reduce((sum, rec) => sum + rec.length, 0)
  if (leafBodySize > ROOT_NODE_SIZE) {
    throw new Error(`DS_Store leaf node overflow: ${leafBodySize} > ${ROOT_NODE_SIZE}`)
  }

  const out = Buffer.alloc(FILE_SIZE)
  out.writeUInt32BE(1, 0x00)
  out.write('Bud1', 0x04, 'ascii')
  out.writeUInt32BE(ALLOCATOR_OFFSET, 0x08)
  out.writeUInt32BE(ALLOCATOR_SIZE, 0x0c)
  out.writeUInt32BE(ALLOCATOR_OFFSET, 0x10)

  const dsdb = decodeAddr(DSDB_HEADER_ADDR)
  out.writeUInt32BE(2, dsdb.offset)
  out.writeUInt32BE(0, dsdb.offset + 4)
  out.writeUInt32BE(records.length, dsdb.offset + 8)
  out.writeUInt32BE(1, dsdb.offset + 12)
  out.writeUInt32BE(DSDB_PAGE_SIZE, dsdb.offset + 16)

  const alloc = decodeAddr(ALLOCATOR_ADDR)
  out.writeUInt32BE(3, alloc.offset)
  const blockAddrs = [0, ALLOCATOR_ADDR, DSDB_HEADER_ADDR, ROOT_NODE_ADDR]
  blockAddrs.forEach((addr, index) => {
    out.writeUInt32BE(addr, alloc.offset + 4 + index * 4)
  })
  out.writeUInt32BE(0, alloc.offset + 0x404)
  out.writeUInt32BE(1, alloc.offset + 0x408)
  out[alloc.offset + 0x40c] = 4
  out.write('DSDB', alloc.offset + 0x40d, 'ascii')
  out.writeUInt32BE(1, alloc.offset + 0x411)
  writeFreeLists(out, alloc.offset + 0x415)

  const root = decodeAddr(ROOT_NODE_ADDR)
  out.writeUInt32BE(0, root.offset)
  out.writeUInt32BE(records.length, root.offset + 4)
  let cursor = root.offset + 8
  for (const rec of encodedRecords) {
    rec.copy(out, cursor)
    cursor += rec.length
  }
  return out
}

/** Parses a `.DS_Store` written by {@link buildDsStore} (or Finder) back into records. */
export const parseDsStore = (buf) => {
  if (buf.readUInt32BE(0) !== 1 || buf.toString('ascii', 4, 8) !== 'Bud1') {
    throw new Error('Not a Bud1 .DS_Store file')
  }
  const alloc = decodeAddr(buf.readUInt32BE(0x08) + 0x0b)
  const blockCount = buf.readUInt32BE(alloc.offset)
  const blockAddrs = []
  for (let i = 0; i <= blockCount; i += 1) {
    blockAddrs.push(buf.readUInt32BE(alloc.offset + 4 + i * 4))
  }
  const dsdb = decodeAddr(blockAddrs[2])
  const rootIndex = buf.readUInt32BE(dsdb.offset)
  const recordCount = buf.readUInt32BE(dsdb.offset + 8)
  const root = decodeAddr(blockAddrs[rootIndex + 1])
  const mode = buf.readUInt32BE(root.offset)
  const leafCount = buf.readUInt32BE(root.offset + 4)
  const records = []
  let cursor = root.offset + 8
  for (let i = 0; i < leafCount; i += 1) {
    const nameLength = buf.readUInt32BE(cursor)
    cursor += 4
    const name = fromUtf16Be(buf.subarray(cursor, cursor + nameLength * 2))
    cursor += nameLength * 2
    const id = buf.toString('ascii', cursor, cursor + 4)
    cursor += 4
    const type = buf.toString('ascii', cursor, cursor + 4)
    cursor += 4
    let value
    if (type === 'blob') {
      const length = buf.readUInt32BE(cursor)
      cursor += 4
      value = Buffer.from(buf.subarray(cursor, cursor + length))
      cursor += length
    } else if (type === 'long') {
      value = buf.readUInt32BE(cursor)
      cursor += 4
    } else if (type === 'type') {
      value = buf.toString('ascii', cursor, cursor + 4)
      cursor += 4
    } else if (type === 'bool') {
      value = buf[cursor] === 1
      cursor += 1
    } else {
      throw new Error(`Unsupported DS_Store record type: ${type}`)
    }
    records.push({ name, id, type, value })
  }
  return { fileSize: buf.length, blockAddrs, recordCount, mode, records }
}
