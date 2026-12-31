export interface ThunkEntrySpec {
  symbol?: string
  symbolBytes?: Buffer
  symbolRvaOverride?: number
  ordinal?: number
  rawEntry?: bigint
}

export interface SyntheticImportSpec {
  name?: string
  nameBytes?: Buffer
  nameRvaOverride?: number
  entries?: ThunkEntrySpec[]
  firstThunkOnly?: boolean
  noThunks?: boolean
  fillThunksCount?: number
  fillThunkEntry?: (index: number) => bigint
  skipNullTerminator?: boolean
  thunkRvaOverride?: number
}

export interface SyntheticSectionSpec {
  virtualAddress: number
  virtualSize: number
  rawSize: number
  rawPointer?: number
  fill?: Buffer
}

export interface SyntheticPeOptions {
  format?: 'pe32' | 'pe32+'
  machine?: number
  eMagic?: number
  lfanew?: number
  peSig?: string
  imports?: SyntheticImportSpec[]
  importDirRva?: number | null
  importDirSize?: number
  numberOfRvaAndSizes?: number
  optionalMagic?: number
  optionalHeaderSize?: number
  sizeOfHeaders?: number
  placeImportsInHeaders?: boolean
  headerPlacementOffset?: number
  extraSections?: SyntheticSectionSpec[]
  sectionCountOverride?: number
  unterminatedDescriptorTable?: boolean
  fileSizeOverride?: number
}

export const SYNTHETIC_PE_LAYOUT = Object.freeze({
  LFANEW: 0x80,
  FILE_ALIGNMENT: 0x200,
  HEADERS_SIZE: 0x400,
  SECTION1_VA: 0x1000,
  DESC_SIZE: 20,
  DESCRIPTOR_CAP: 4096,
})

interface DescSlots {
  ilt: number
  name: number
  iat: number
}

const align = (n: number, a: number) => (n + a - 1) & ~(a - 1)
const zstr = (text?: string, bytes?: Buffer) => bytes ?? Buffer.from(`${text ?? ''}\0`, 'latin1')

const allocImports = (
  buf: Buffer,
  state: { cursor: number; mainRawStart: number; inHeaders: boolean },
  options: SyntheticPeOptions,
  is64: boolean
) => {
  const { DESC_SIZE, SECTION1_VA, DESCRIPTOR_CAP } = SYNTHETIC_PE_LAYOUT
  const width = is64 ? 8 : 4
  const ordinalFlag = is64 ? 0x8000000000000000n : 0x80000000n
  const imports = options.imports ?? []
  const toRva = (off: number) =>
    options.placeImportsInHeaders ? off : off - state.mainRawStart + SECTION1_VA
  const alloc = (size: number) => {
    state.cursor = (state.cursor + 3) & ~3
    const off = state.cursor
    state.cursor += size
    return { off, rva: toRva(off) }
  }
  const writeThunk = (off: number, v: bigint) =>
    is64 ? buf.writeBigUInt64LE(v, off) : buf.writeUInt32LE(Number(v & 0xffffffffn), off)

  const descriptors: DescSlots[] = []
  for (const spec of imports) {
    const nameSlot = alloc(zstr(spec.name, spec.nameBytes).length)
    zstr(spec.name, spec.nameBytes).copy(buf, nameSlot.off)
    const entries = spec.entries ?? []
    const fillCount = spec.fillThunksCount
    const count = fillCount ?? entries.length + (spec.skipNullTerminator ? 0 : 1)
    const thunkSlot = alloc((count + (fillCount !== undefined ? 1 : 0)) * width)
    if (fillCount !== undefined) {
      for (let i = 0; i < fillCount; i += 1) {
        const entry = spec.fillThunkEntry?.(i) ?? BigInt(sharedSymbolRva(buf, state, toRva))
        writeThunk(thunkSlot.off + i * width, entry)
      }
      writeThunk(thunkSlot.off + fillCount * width, 0n)
    } else {
      entries.forEach((entry, i) => {
        const pos = thunkSlot.off + i * width
        if (entry.rawEntry !== undefined) {
          writeThunk(pos, entry.rawEntry)
          return
        }
        if (entry.ordinal !== undefined) {
          writeThunk(pos, ordinalFlag | BigInt(entry.ordinal))
          return
        }
        if (entry.symbolRvaOverride !== undefined) {
          writeThunk(pos, BigInt(entry.symbolRvaOverride))
          return
        }
        const sym = zstr(entry.symbol, entry.symbolBytes)
        const slot = alloc(2 + sym.length + 1)
        buf.writeUInt16LE(1, slot.off)
        sym.copy(buf, slot.off + 2)
        buf.writeUInt8(0xff, slot.off + 2 + sym.length)
        writeThunk(pos, BigInt(slot.rva))
      })
      if (!spec.skipNullTerminator) writeThunk(thunkSlot.off + entries.length * width, 0n)
    }
    const thunkRva = spec.thunkRvaOverride ?? thunkSlot.rva
    descriptors.push({
      ilt: spec.firstThunkOnly || spec.noThunks ? 0 : thunkRva,
      name: spec.nameRvaOverride ?? nameSlot.rva,
      iat: spec.noThunks ? 0 : thunkRva,
    })
  }

  const rows =
    options.unterminatedDescriptorTable && descriptors[0]
      ? Array.from({ length: DESCRIPTOR_CAP + 2 }, () => descriptors[0]!)
      : descriptors
  const table = alloc(DESC_SIZE * (rows.length + (rows === descriptors ? 1 : 0)))
  rows.forEach((d, i) => {
    const off = table.off + i * DESC_SIZE
    buf.writeUInt32LE(d.ilt, off)
    buf.writeUInt32LE(d.name, off + 12)
    buf.writeUInt32LE(d.iat, off + 16)
  })
  return {
    importRva: imports.length === 0 ? null : table.rva,
    importSize: DESC_SIZE * (rows === descriptors ? imports.length + 1 : rows.length),
  }
}

const SHARED_SYMBOL_OFFSETS = new WeakMap<Buffer, number>()
const sharedSymbolRva = (buf: Buffer, state: { cursor: number }, toRva: (o: number) => number) => {
  let off = SHARED_SYMBOL_OFFSETS.get(buf)
  if (off === undefined) {
    state.cursor = (state.cursor + 3) & ~3
    off = state.cursor
    state.cursor += 16
    SHARED_SYMBOL_OFFSETS.set(buf, off)
    buf.writeUInt16LE(0, off)
    buf.write('SharedName\0', off + 2, 'latin1')
  }
  return toRva(off)
}

export const buildSyntheticPe = (options: SyntheticPeOptions = {}): Buffer => {
  const { LFANEW, FILE_ALIGNMENT, HEADERS_SIZE, SECTION1_VA, DESC_SIZE } = SYNTHETIC_PE_LAYOUT
  const is64 = (options.format ?? 'pe32+') === 'pe32+'
  const optSize = options.optionalHeaderSize ?? (is64 ? 240 : 224)
  const extras = options.extraSections ?? []
  const sectionCount = 1 + extras.length
  const tableEnd = LFANEW + 4 + 20 + optSize + sectionCount * 40
  const mainRawStart = Math.max(
    align(tableEnd, FILE_ALIGNMENT),
    align(HEADERS_SIZE, FILE_ALIGNMENT)
  )
  const state = {
    mainRawStart,
    cursor: options.placeImportsInHeaders
      ? (options.headerPlacementOffset ?? HEADERS_SIZE - 0x200)
      : mainRawStart + 0x100,
    inHeaders: options.placeImportsInHeaders === true,
  }
  const buf = Buffer.alloc(1 << 20, 0)
  const { importRva, importSize } = allocImports(buf, state, options, is64)

  let nextRaw = align(state.cursor + 0x100, FILE_ALIGNMENT) + 0x1000
  const placedExtras = extras.map((s) => {
    const rawPointer = s.rawPointer ?? nextRaw
    if (s.rawPointer === undefined) nextRaw = align(rawPointer + s.rawSize, FILE_ALIGNMENT) + 0x100
    if (s.fill) s.fill.copy(buf, rawPointer)
    return { ...s, rawPointer }
  })

  const peOff = options.lfanew ?? LFANEW
  buf.writeUInt16LE(options.eMagic ?? 0x5a4d, 0)
  buf.writeUInt32LE(peOff, 0x3c)
  Buffer.from(options.peSig ?? 'PE\0\0', 'latin1').copy(buf, peOff)
  const coff = peOff + 4
  buf.writeUInt16LE(options.machine ?? (is64 ? 0x8664 : 0x14c), coff)
  buf.writeUInt16LE(options.sectionCountOverride ?? sectionCount, coff + 2)
  buf.writeUInt16LE(optSize, coff + 16)
  const opt = coff + 20
  buf.writeUInt16LE(options.optionalMagic ?? (is64 ? 0x20b : 0x10b), opt)
  buf.writeUInt32LE(options.sizeOfHeaders ?? HEADERS_SIZE, opt + 60)
  const dirBase = is64 ? 112 : 96
  buf.writeUInt32LE(options.numberOfRvaAndSizes ?? 16, opt + dirBase - 4)
  const dirRva = options.importDirRva === undefined ? importRva : options.importDirRva
  buf.writeUInt32LE(dirRva ?? 0, opt + dirBase + 8)
  buf.writeUInt32LE(
    options.importDirSize ?? (dirRva ? importSize || DESC_SIZE : 0),
    opt + dirBase + 12
  )

  const sec = opt + optSize
  const mainRawSize = state.inHeaders ? 0 : align(state.cursor - mainRawStart, FILE_ALIGNMENT)
  const writeSec = (idx: number, s: SyntheticSectionSpec & { rawPointer: number }) => {
    const off = sec + idx * 40
    buf.writeUInt32LE(s.virtualSize, off + 8)
    buf.writeUInt32LE(s.virtualAddress, off + 12)
    buf.writeUInt32LE(s.rawSize, off + 16)
    buf.writeUInt32LE(s.rawPointer, off + 20)
  }
  writeSec(0, {
    virtualAddress: SECTION1_VA,
    virtualSize: mainRawSize,
    rawSize: mainRawSize,
    rawPointer: mainRawStart,
  })
  placedExtras.forEach((s, i) => {
    writeSec(i + 1, s)
  })

  const defaultSize = state.inHeaders
    ? align(state.cursor, FILE_ALIGNMENT)
    : Math.max(
        mainRawStart + mainRawSize,
        ...placedExtras.map((s) => s.rawPointer + align(s.rawSize, FILE_ALIGNMENT))
      )
  return Buffer.from(buf.subarray(0, Math.max(0, options.fileSizeOverride ?? defaultSize)))
}
