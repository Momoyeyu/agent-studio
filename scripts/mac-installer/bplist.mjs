// Minimal binary property list (`bplist00`) codec used for Finder `.DS_Store` view options.
// Pure Node with zero dependencies so packaging stays deterministic and unit-testable.

const HEADER = Buffer.from('bplist00', 'ascii')
const TRAILER_SIZE = 32

const INT_TAG = Symbol('plistInt')
const REAL_TAG = Symbol('plistReal')

/** Explicit integer wrapper: JS `1` and `1.0` are indistinguishable, but Finder cares. */
export const plistInt = (value) => {
  if (!Number.isSafeInteger(value)) throw new Error(`plistInt requires a safe integer: ${value}`)
  return { [INT_TAG]: value }
}

/** Explicit 64-bit float wrapper for Finder keys typed as `<real>`. */
export const plistReal = (value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`plistReal requires a finite number: ${value}`)
  }
  return { [REAL_TAG]: value }
}

const isPlainObject = (value) =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  !ArrayBuffer.isView(value) &&
  !(INT_TAG in value) &&
  !(REAL_TAG in value)

const intByteWidth = (value) => {
  if (value < 0) return 8
  if (value <= 0xff) return 1
  if (value <= 0xffff) return 2
  if (value <= 0xffffffff) return 4
  return 8
}

const markerForWidth = (width) => {
  if (width === 1) return 0x10
  if (width === 2) return 0x11
  if (width === 4) return 0x12
  return 0x13
}

const encodeIntObject = (value) => {
  const width = intByteWidth(value)
  const buf = Buffer.alloc(1 + width)
  buf[0] = markerForWidth(width)
  if (width === 8) buf.writeBigInt64BE(BigInt(value), 1)
  else buf.writeUIntBE(value, 1, width)
  return buf
}

const encodeCount = (baseMarker, count) => {
  if (count < 15) return Buffer.from([baseMarker | count])
  return Buffer.concat([Buffer.from([baseMarker | 0x0f]), encodeIntObject(count)])
}

const isAscii = (text) => {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

const toUtf16Be = (text) => {
  const buf = Buffer.alloc(text.length * 2)
  for (let i = 0; i < text.length; i += 1) buf.writeUInt16BE(text.charCodeAt(i), i * 2)
  return buf
}

const fromUtf16Be = (buf) => {
  const copy = Buffer.from(buf)
  return copy.swap16().toString('utf16le')
}

const refByteWidth = (maxRef) => {
  if (maxRef <= 0xff) return 1
  if (maxRef <= 0xffff) return 2
  return 4
}

const writeRefs = (refs, width) => {
  const buf = Buffer.alloc(refs.length * width)
  refs.forEach((ref, index) => {
    buf.writeUIntBE(ref, index * width, width)
  })
  return buf
}

/** Flattens a JS value tree into a post-order object table (children before parents). */
const flatten = (value, table) => {
  if (value === null || value === undefined) {
    table.push({ kind: 'null' })
    return table.length - 1
  }
  if (typeof value === 'boolean') {
    table.push({ kind: 'bool', value })
    return table.length - 1
  }
  if (typeof value === 'object' && INT_TAG in value) {
    table.push({ kind: 'int', value: value[INT_TAG] })
    return table.length - 1
  }
  if (typeof value === 'object' && REAL_TAG in value) {
    table.push({ kind: 'real', value: value[REAL_TAG] })
    return table.length - 1
  }
  if (typeof value === 'number') {
    table.push(Number.isSafeInteger(value) ? { kind: 'int', value } : { kind: 'real', value })
    return table.length - 1
  }
  if (typeof value === 'string') {
    table.push({ kind: 'string', value })
    return table.length - 1
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    table.push({ kind: 'data', value: bytes })
    return table.length - 1
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => flatten(item, table))
    table.push({ kind: 'array', items })
    return table.length - 1
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value)
    const keys = entries.map(([key]) => flatten(key, table))
    const values = entries.map(([, item]) => flatten(item, table))
    table.push({ kind: 'dict', keys, values })
    return table.length - 1
  }
  throw new Error(`Unsupported plist value: ${String(value)}`)
}

const encodeNode = (node, refWidth) => {
  switch (node.kind) {
    case 'null':
      return Buffer.from([0x00])
    case 'bool':
      return Buffer.from([node.value ? 0x09 : 0x08])
    case 'int':
      return encodeIntObject(node.value)
    case 'real': {
      const buf = Buffer.alloc(9)
      buf[0] = 0x23
      buf.writeDoubleBE(node.value, 1)
      return buf
    }
    case 'string': {
      if (isAscii(node.value)) {
        return Buffer.concat([
          encodeCount(0x50, node.value.length),
          Buffer.from(node.value, 'ascii'),
        ])
      }
      return Buffer.concat([encodeCount(0x60, node.value.length), toUtf16Be(node.value)])
    }
    case 'data':
      return Buffer.concat([encodeCount(0x40, node.value.length), node.value])
    case 'array':
      return Buffer.concat([encodeCount(0xa0, node.items.length), writeRefs(node.items, refWidth)])
    case 'dict':
      return Buffer.concat([
        encodeCount(0xd0, node.keys.length),
        writeRefs(node.keys, refWidth),
        writeRefs(node.values, refWidth),
      ])
    default:
      throw new Error(`Unknown plist node kind: ${node.kind}`)
  }
}

export const encodeBinaryPlist = (value) => {
  const table = []
  const rootRef = flatten(value, table)
  const refWidth = refByteWidth(Math.max(table.length - 1, 0))
  const encoded = table.map((node) => encodeNode(node, refWidth))
  const offsets = []
  let cursor = HEADER.length
  for (const chunk of encoded) {
    offsets.push(cursor)
    cursor += chunk.length
  }
  const offsetTableOffset = cursor
  const offsetWidth = refByteWidth(offsetTableOffset)
  const offsetTable = writeRefs(offsets, offsetWidth)
  const trailer = Buffer.alloc(TRAILER_SIZE)
  trailer[6] = offsetWidth
  trailer[7] = refWidth
  trailer.writeBigUInt64BE(BigInt(table.length), 8)
  trailer.writeBigUInt64BE(BigInt(rootRef), 16)
  trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24)
  return Buffer.concat([HEADER, ...encoded, offsetTable, trailer])
}

const readIntObject = (buf, marker, offset) => {
  const width = 1 << (marker & 0x0f)
  if (width === 8) {
    const big = buf.readBigInt64BE(offset)
    return { value: Number(big), next: offset + 8 }
  }
  return { value: buf.readUIntBE(offset, width), next: offset + width }
}

const readCount = (buf, lowNibble, offset) => {
  if (lowNibble !== 0x0f) return { count: lowNibble, next: offset }
  const marker = buf[offset]
  if ((marker & 0xf0) !== 0x10)
    throw new Error(`Expected plist int count, got 0x${marker.toString(16)}`)
  const { value, next } = readIntObject(buf, marker, offset + 1)
  return { count: value, next }
}

/** Decodes a `bplist00` buffer back into plain JS values (used by tests and verification). */
export const decodeBinaryPlist = (buf) => {
  if (!buf.subarray(0, 8).equals(HEADER)) throw new Error('Not a bplist00 buffer')
  const trailer = buf.subarray(buf.length - TRAILER_SIZE)
  const offsetWidth = trailer[6]
  const refWidth = trailer[7]
  const count = Number(trailer.readBigUInt64BE(8))
  const rootRef = Number(trailer.readBigUInt64BE(16))
  const offsetTableOffset = Number(trailer.readBigUInt64BE(24))
  const offsets = []
  for (let i = 0; i < count; i += 1) {
    offsets.push(buf.readUIntBE(offsetTableOffset + i * offsetWidth, offsetWidth))
  }
  const readRef = (pos) => buf.readUIntBE(pos, refWidth)
  const readAt = (index) => {
    const start = offsets[index]
    const marker = buf[start]
    const high = marker & 0xf0
    const low = marker & 0x0f
    if (marker === 0x00) return null
    if (marker === 0x08) return false
    if (marker === 0x09) return true
    if (high === 0x10) return readIntObject(buf, marker, start + 1).value
    if (high === 0x20) {
      if (low === 3) return buf.readDoubleBE(start + 1)
      if (low === 2) return buf.readFloatBE(start + 1)
      throw new Error(`Unsupported real width: ${low}`)
    }
    if (high === 0x40) {
      const { count: len, next } = readCount(buf, low, start + 1)
      return Buffer.from(buf.subarray(next, next + len))
    }
    if (high === 0x50) {
      const { count: len, next } = readCount(buf, low, start + 1)
      return buf.toString('ascii', next, next + len)
    }
    if (high === 0x60) {
      const { count: len, next } = readCount(buf, low, start + 1)
      return fromUtf16Be(buf.subarray(next, next + len * 2))
    }
    if (high === 0xa0) {
      const { count: len, next } = readCount(buf, low, start + 1)
      const out = []
      for (let i = 0; i < len; i += 1) out.push(readAt(readRef(next + i * refWidth)))
      return out
    }
    if (high === 0xd0) {
      const { count: len, next } = readCount(buf, low, start + 1)
      const out = {}
      for (let i = 0; i < len; i += 1) {
        const key = readAt(readRef(next + i * refWidth))
        const val = readAt(readRef(next + (len + i) * refWidth))
        out[key] = val
      }
      return out
    }
    throw new Error(`Unsupported plist marker 0x${marker.toString(16)}`)
  }
  return readAt(rootRef)
}
