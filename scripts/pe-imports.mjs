// Dependency-free, bounded PE (PE32 / PE32+) import-table reader (Buffer reads only).
// Walks IMAGE_IMPORT_DESCRIPTOR entries with explicit bounds/count caps and throws PeParseError
// (with `.code`) on any malformed input — callers must fail closed, never silently pass.
export const PE_LIMITS = Object.freeze({
  MAX_SECTIONS: 96,
  MAX_IMPORT_DESCRIPTORS: 4096,
  MAX_THUNK_ENTRIES: 8192,
  MAX_DLL_NAME_CHARS: 255,
  MAX_SYMBOL_NAME_CHARS: 1024,
  SAMPLE_SYMBOLS: 32,
})

const DOS_MAGIC = 0x5a4d
const PE_SIG_OFFSET_LEN = 4
const COFF_HEADER_SIZE = 20
const SECTION_HEADER_SIZE = 40
const DESCRIPTOR_SIZE = 20
const PE32_MAGIC = 0x10b
const PE32_PLUS_MAGIC = 0x20b
const SIZE_OF_HEADERS_OFFSET = 60
const IMPORT_DIRECTORY_INDEX = 1

export class PeParseError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`)
    this.name = 'PeParseError'
    this.code = code
  }
}

const hex = (n) => `0x${n.toString(16)}`

const toBuffer = (input) => {
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array)
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  throw new PeParseError('invalid_input', 'expected Buffer or Uint8Array')
}

const need = (buf, offset, length, code, what) => {
  if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length < 0) {
    throw new PeParseError(code, `invalid range for ${what}`)
  }
  if (offset + length > buf.length) {
    throw new PeParseError(
      code,
      `${what} needs ${length} bytes at offset ${offset}, file has ${buf.length}`
    )
  }
}

const readMapped = (ctx, rva, length, what) => {
  const mapped = mapRva(ctx, rva)
  if (mapped.offset === null) {
    throw new PeParseError(
      'zero_filled_region',
      `${what} RVA ${hex(rva)} lies in a zero-filled (unbacked) tail`
    )
  }
  if (mapped.backedBytes < length) {
    throw new PeParseError(
      mapped.truncated ? 'truncated_file' : 'unbacked_section_data',
      `${what} RVA ${hex(rva)} has ${mapped.backedBytes} backed bytes, needs ${length}`
    )
  }
  return mapped.offset
}

const mapRva = (ctx, rva) => {
  if (rva === 0) throw new PeParseError('null_rva', 'unexpected RVA 0')
  let matched = null
  for (const section of ctx.sections) {
    const delta = rva - section.virtualAddress
    const mappedSize = Math.max(section.virtualSize, section.sizeOfRawData)
    if (delta < 0 || delta >= mappedSize) continue
    matched = { section, delta }
    break
  }
  if (!matched) {
    if (ctx.sizeOfHeaders > 0 && rva < ctx.sizeOfHeaders) {
      const fileAvail = ctx.buf.length - rva
      return {
        offset: rva,
        backedBytes: Math.min(ctx.sizeOfHeaders - rva, Math.max(0, fileAvail)),
        truncated: fileAvail < ctx.sizeOfHeaders - rva,
        reason: null,
      }
    }
    throw new PeParseError('rva_unmapped', `RVA ${hex(rva)} maps to no section`)
  }
  const { section, delta } = matched
  if (delta >= section.sizeOfRawData) {
    return { offset: null, backedBytes: 0, truncated: false, reason: 'zero_filled' }
  }
  const offset = section.pointerToRawData + delta
  const rawAvail = section.sizeOfRawData - delta
  const fileAvail = ctx.buf.length - offset
  return {
    offset,
    backedBytes: Math.min(rawAvail, Math.max(0, fileAvail)),
    truncated: fileAvail < rawAvail,
    reason: null,
  }
}

const readAsciiZ = (ctx, rva, maxChars, what, { requireVisible = false } = {}) => {
  const start = readMapped(ctx, rva, 1, what)
  const mapped = mapRva(ctx, rva)
  const scanLimit = Math.min(ctx.buf.length, start + mapped.backedBytes, start + maxChars + 1)
  let end = start
  while (end < scanLimit && ctx.buf[end] !== 0) {
    const byte = ctx.buf[end]
    const validByte =
      byte >= 0x20 && byte <= 0x7e && (!requireVisible || byte !== 0x20 || end > start)
    if (!validByte) {
      throw new PeParseError('invalid_string', `${what} at RVA ${hex(rva)} is not printable ASCII`)
    }
    end += 1
  }
  if (end === scanLimit) {
    const code = end - start > maxChars ? 'string_too_long' : 'unterminated_string'
    throw new PeParseError(code, `${what} at RVA ${hex(rva)} is not NUL-terminated within bounds`)
  }
  const text = ctx.buf.toString('ascii', start, end)
  if (text.length === 0) {
    throw new PeParseError('invalid_string', `${what} at RVA ${hex(rva)} is empty`)
  }
  return text
}

const parseHeaders = (buf, label) => {
  need(buf, 0, 0x40, 'bad_dos_header', `${label} DOS header`)
  if (buf.readUInt16LE(0) !== DOS_MAGIC)
    throw new PeParseError('bad_dos_header', `${label}: missing MZ signature`)
  const peOffset = buf.readUInt32LE(0x3c)
  if (peOffset < 0x40) throw new PeParseError('bad_dos_header', `${label}: e_lfanew too small`)
  need(
    buf,
    peOffset,
    PE_SIG_OFFSET_LEN + COFF_HEADER_SIZE,
    'truncated_file',
    `${label} PE/COFF header`
  )
  if (
    !(
      buf[peOffset] === 0x50 &&
      buf[peOffset + 1] === 0x45 &&
      buf[peOffset + 2] === 0 &&
      buf[peOffset + 3] === 0
    )
  ) {
    throw new PeParseError('bad_pe_signature', `${label}: missing PE signature`)
  }
  const coff = peOffset + PE_SIG_OFFSET_LEN
  const machine = buf.readUInt16LE(coff)
  const numberOfSections = buf.readUInt16LE(coff + 2)
  const sizeOfOptionalHeader = buf.readUInt16LE(coff + 16)
  if (numberOfSections === 0 || numberOfSections > PE_LIMITS.MAX_SECTIONS) {
    throw new PeParseError(
      'invalid_coff_header',
      `${label}: section count ${numberOfSections} out of range`
    )
  }
  const optOffset = coff + COFF_HEADER_SIZE
  if (sizeOfOptionalHeader < 2) {
    throw new PeParseError('missing_optional_header', `${label}: no optional header`)
  }
  need(buf, optOffset, sizeOfOptionalHeader, 'truncated_file', `${label} optional header`)
  const magic = buf.readUInt16LE(optOffset)
  const is64 = magic === PE32_PLUS_MAGIC
  if (!is64 && magic !== PE32_MAGIC) {
    throw new PeParseError('unsupported_optional_magic', `${label}: optional magic ${hex(magic)}`)
  }
  const dirBase = is64 ? 112 : 96
  const needOptBytes = dirBase + (IMPORT_DIRECTORY_INDEX + 1) * 8
  if (sizeOfOptionalHeader < needOptBytes) {
    throw new PeParseError(
      'truncated_optional_header',
      `${label}: optional header has ${sizeOfOptionalHeader} bytes, needs >= ${needOptBytes}`
    )
  }
  const numberOfRvaAndSizes = buf.readUInt32LE(optOffset + dirBase - 4)
  if (numberOfRvaAndSizes <= IMPORT_DIRECTORY_INDEX) {
    throw new PeParseError(
      'missing_data_directories',
      `${label}: NumberOfRvaAndSizes=${numberOfRvaAndSizes} (< 2)`
    )
  }
  const sizeOfHeaders = buf.readUInt32LE(optOffset + SIZE_OF_HEADERS_OFFSET)
  const dirOffset = optOffset + dirBase + IMPORT_DIRECTORY_INDEX * 8
  const importDir = { rva: buf.readUInt32LE(dirOffset), size: buf.readUInt32LE(dirOffset + 4) }
  if (importDir.rva === 0 && importDir.size !== 0) {
    throw new PeParseError(
      'invalid_import_directory',
      `${label}: RVA 0 with size ${importDir.size}`
    )
  }
  if (importDir.size !== 0 && importDir.size < DESCRIPTOR_SIZE) {
    throw new PeParseError(
      'invalid_import_directory',
      `${label}: import directory size ${importDir.size} < ${DESCRIPTOR_SIZE}`
    )
  }
  const sections = readSections(buf, optOffset + sizeOfOptionalHeader, numberOfSections, label)
  return {
    ctx: { buf, sizeOfHeaders, sections },
    format: is64 ? 'pe32+' : 'pe32',
    machine,
    is64,
    importDir,
  }
}

const readSections = (buf, sectionTable, numberOfSections, label) => {
  need(
    buf,
    sectionTable,
    numberOfSections * SECTION_HEADER_SIZE,
    'truncated_file',
    `${label} section table`
  )
  return Array.from({ length: numberOfSections }, (_, i) => {
    const off = sectionTable + i * SECTION_HEADER_SIZE
    return {
      virtualSize: buf.readUInt32LE(off + 8),
      virtualAddress: buf.readUInt32LE(off + 12),
      sizeOfRawData: buf.readUInt32LE(off + 16),
      pointerToRawData: buf.readUInt32LE(off + 20),
    }
  })
}

const readThunk = (ctx, is64, thunkRva) => {
  const width = is64 ? 8 : 4
  const ordinalFlag = is64 ? 0x8000000000000000n : 0x80000000n
  let symbolCount = 0
  let ordinalCount = 0
  const sampleSymbols = []
  for (let index = 0; index < PE_LIMITS.MAX_THUNK_ENTRIES; index += 1) {
    const entryRva = thunkRva + index * width
    const off = readMapped(ctx, entryRva, width, `thunk[${index}]`)
    const entry = is64 ? ctx.buf.readBigUInt64LE(off) : BigInt(ctx.buf.readUInt32LE(off))
    if (entry === 0n) return { symbolCount, ordinalCount, sampleSymbols }
    if ((entry & ordinalFlag) !== 0n) {
      ordinalCount += 1
      continue
    }
    if (is64 && (entry & 0x80000000n) !== 0n) {
      throw new PeParseError('invalid_thunk_entry', `thunk[${index}] has reserved bit 31 set`)
    }
    if (entry >> 32n !== 0n) {
      throw new PeParseError('invalid_thunk_entry', `thunk[${index}] has set high bits`)
    }
    symbolCount += 1
    const nameRva = Number(entry)
    readMapped(ctx, nameRva, 3, `import-by-name[${index}]`)
    if (sampleSymbols.length < PE_LIMITS.SAMPLE_SYMBOLS) {
      sampleSymbols.push(
        readAsciiZ(ctx, nameRva + 2, PE_LIMITS.MAX_SYMBOL_NAME_CHARS, 'symbol name', {
          requireVisible: true,
        })
      )
    }
  }
  throw new PeParseError(
    'thunk_limit_exceeded',
    `no null terminator after ${PE_LIMITS.MAX_THUNK_ENTRIES} entries`
  )
}

const walkDescriptors = (ctx, is64, importDir) => {
  const byNormalized = new Map()
  for (let i = 0; i < PE_LIMITS.MAX_IMPORT_DESCRIPTORS; i += 1) {
    const descRva = importDir.rva + i * DESCRIPTOR_SIZE
    const off = readMapped(ctx, descRva, DESCRIPTOR_SIZE, `descriptor[${i}]`)
    const oft = ctx.buf.readUInt32LE(off)
    const tds = ctx.buf.readUInt32LE(off + 4)
    const fwd = ctx.buf.readUInt32LE(off + 8)
    const nameRva = ctx.buf.readUInt32LE(off + 12)
    const ft = ctx.buf.readUInt32LE(off + 16)
    if (oft === 0 && tds === 0 && fwd === 0 && nameRva === 0 && ft === 0) return byNormalized
    if (nameRva === 0)
      throw new PeParseError('invalid_descriptor', `descriptor[${i}] has Name RVA 0`)
    const name = readAsciiZ(ctx, nameRva, PE_LIMITS.MAX_DLL_NAME_CHARS, 'DLL name')
    const thunkRva = oft !== 0 ? oft : ft
    if (thunkRva === 0) {
      throw new PeParseError(
        'descriptor_without_thunks',
        `descriptor[${i}] (${name}) has no ILT/IAT`
      )
    }
    const thunk = readThunk(ctx, is64, thunkRva)
    const normalized = name.toLowerCase()
    const existing = byNormalized.get(normalized)
    if (!existing) {
      byNormalized.set(normalized, {
        name,
        normalized,
        descriptorCount: 1,
        ...thunk,
        importCount: thunk.symbolCount + thunk.ordinalCount,
      })
      continue
    }
    existing.descriptorCount += 1
    existing.symbolCount += thunk.symbolCount
    existing.ordinalCount += thunk.ordinalCount
    existing.importCount += thunk.symbolCount + thunk.ordinalCount
    for (const sym of thunk.sampleSymbols) {
      if (existing.sampleSymbols.length < PE_LIMITS.SAMPLE_SYMBOLS) existing.sampleSymbols.push(sym)
    }
  }
  throw new PeParseError(
    'descriptor_limit_exceeded',
    `import descriptors not terminated within ${PE_LIMITS.MAX_IMPORT_DESCRIPTORS}`
  )
}

export const parsePeImports = (input, { label = 'input' } = {}) => {
  const buf = toBuffer(input)
  const { ctx, format, machine, is64, importDir } = parseHeaders(buf, label)
  const imports =
    importDir.rva === 0
      ? []
      : [...walkDescriptors(ctx, is64, importDir).values()].map((entry) => ({
          ...entry,
          sampleSymbols: entry.sampleSymbols,
        }))
  return { format, machine, imports, dllNames: imports.map((entry) => entry.name) }
}
