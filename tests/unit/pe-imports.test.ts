import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { buildSyntheticPe } from '../fixtures/synthetic-pe.ts'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const importScript = async <T>(rel: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, rel)).href)) as T

interface ParsedEntry {
  name: string
  normalized: string
  descriptorCount: number
  symbolCount: number
  ordinalCount: number
  importCount: number
  sampleSymbols: string[]
}

interface ParsedPe {
  format: 'pe32' | 'pe32+'
  machine: number
  imports: ParsedEntry[]
  dllNames: string[]
}

interface PeModule {
  PE_LIMITS: { MAX_IMPORT_DESCRIPTORS: number; MAX_THUNK_ENTRIES: number; SAMPLE_SYMBOLS: number }
  parsePeImports: (buf: unknown, opts?: { label?: string }) => ParsedPe
}

const pe = await importScript<PeModule>('scripts/pe-imports.mjs')

const expectCode = (fn: () => unknown, code: string) => {
  try {
    fn()
  } catch (err) {
    expect(err).toMatchObject({ name: 'PeParseError', code })
    return
  }
  throw new Error(`expected PeParseError(${code}), none thrown`)
}

describe('parsePeImports (valid PE32/PE32+)', () => {
  it('reads PE32+ named + ordinal imports, merges case-insensitive duplicates and honours ILT/IAT', () => {
    const buf = buildSyntheticPe({
      imports: [
        {
          name: 'KERNEL32.dll',
          entries: [{ symbol: 'GetTickCount' }, { symbol: 'CreateFileW' }, { ordinal: 7 }],
        },
        { name: 'kernel32.DLL', entries: [{ symbol: 'Sleep' }], firstThunkOnly: true },
        { name: 'api-ms-win-core-file-l1-1-0.dll', entries: [] },
        { name: 'D3D12.dll', entries: [{ symbol: 'D3D12CreateDevice' }] },
      ],
    })
    const parsed = pe.parsePeImports(buf, { label: 'fixture.exe' })
    expect(parsed.format).toBe('pe32+')
    expect(parsed.machine).toBe(0x8664)
    expect(parsed.dllNames).toEqual([
      'KERNEL32.dll',
      'api-ms-win-core-file-l1-1-0.dll',
      'D3D12.dll',
    ])
    const [kernel, apis, d3d] = parsed.imports
    expect(kernel).toMatchObject({
      normalized: 'kernel32.dll',
      descriptorCount: 2,
      symbolCount: 3,
      ordinalCount: 1,
      importCount: 4,
      sampleSymbols: ['GetTickCount', 'CreateFileW', 'Sleep'],
    })
    expect(apis).toMatchObject({ importCount: 0, sampleSymbols: [] })
    expect(d3d?.sampleSymbols).toEqual(['D3D12CreateDevice'])
  })

  it('parses PE32 (i386) named and ordinal imports and caps stored samples while counting all', () => {
    const many = Array.from({ length: pe.PE_LIMITS.SAMPLE_SYMBOLS + 5 }, (_, i) => ({
      symbol: `Fn${i}`,
    }))
    const buf = buildSyntheticPe({
      format: 'pe32',
      imports: [
        { name: 'ole32.dll', entries: [...many, { ordinal: 3 }, { symbol: 'Leading ok' }] },
      ],
    })
    const parsed = pe.parsePeImports(new Uint8Array(buf))
    expect(parsed).toMatchObject({ format: 'pe32', machine: 0x14c })
    const [ole] = parsed.imports
    expect(ole?.symbolCount).toBe(many.length + 1)
    expect(ole?.ordinalCount).toBe(1)
    expect(ole?.sampleSymbols).toHaveLength(pe.PE_LIMITS.SAMPLE_SYMBOLS)
    expect(ole?.sampleSymbols[0]).toBe('Fn0')
  })

  it('maps header-resident imports and multi-section raw data, and returns empty tables cleanly', () => {
    const headerPe = buildSyntheticPe({
      placeImportsInHeaders: true,
      imports: [{ name: 'ws2_32.dll', entries: [{ symbol: 'socket' }] }],
    })
    expect(pe.parsePeImports(headerPe).dllNames).toEqual(['ws2_32.dll'])

    const sectionVa = 0x9000
    const payload = Buffer.alloc(0x200, 0)
    payload.writeUInt16LE(0, 0)
    payload.write('FromSection2\0', 2, 'latin1')
    payload.write('oleaut32.dll\0', 0x40, 'latin1')
    const multi = buildSyntheticPe({
      imports: [
        {
          nameRvaOverride: sectionVa + 0x40,
          entries: [{ symbolRvaOverride: sectionVa }],
        },
      ],
      extraSections: [
        {
          virtualAddress: sectionVa,
          virtualSize: 0x2000,
          rawSize: 0x200,
          fill: payload,
        },
      ],
    })
    const parsed = pe.parsePeImports(multi)
    expect(parsed.dllNames).toEqual(['oleaut32.dll'])
    expect(parsed.imports[0]?.sampleSymbols).toEqual(['FromSection2'])

    const empty = buildSyntheticPe({ imports: [] })
    expect(pe.parsePeImports(empty)).toMatchObject({ imports: [], dllNames: [] })
  })
})

describe('parsePeImports fails closed on malformed inputs', () => {
  it('rejects bad signatures, header bounds and unsupported optional headers', () => {
    expectCode(() => pe.parsePeImports('nope'), 'invalid_input')
    expectCode(() => pe.parsePeImports(Buffer.alloc(0)), 'bad_dos_header')
    expectCode(() => pe.parsePeImports(buildSyntheticPe({ eMagic: 0x1234 })), 'bad_dos_header')
    expectCode(() => pe.parsePeImports(buildSyntheticPe({ lfanew: 0x10 })), 'bad_dos_header')
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ lfanew: 0x800, fileSizeOverride: 0x300 })),
      'truncated_file'
    )
    expectCode(() => pe.parsePeImports(buildSyntheticPe({ peSig: 'PX\0\0' })), 'bad_pe_signature')
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ sectionCountOverride: 0 })),
      'invalid_coff_header'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ sectionCountOverride: 97 })),
      'invalid_coff_header'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ optionalHeaderSize: 0 })),
      'missing_optional_header'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ fileSizeOverride: 0x100 })),
      'truncated_file'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ optionalMagic: 0x107 })),
      'unsupported_optional_magic'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ optionalHeaderSize: 104 })),
      'truncated_optional_header'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ numberOfRvaAndSizes: 1 })),
      'missing_data_directories'
    )
  })

  it('rejects invalid directories, unmapped/unbacked RVAs, and bad descriptors/thunks/strings', () => {
    const oneImport = [{ name: 'kernel32.dll', entries: [{ symbol: 'Sleep' }] }]
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: oneImport, importDirRva: null, importDirSize: 40 })
        ),
      'invalid_import_directory'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ imports: oneImport, importDirSize: 12 })),
      'invalid_import_directory'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ imports: oneImport, importDirRva: 0x900000 })),
      'rva_unmapped'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: [{ nameRvaOverride: 0x990000, entries: [] }] })
        ),
      'rva_unmapped'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({
            imports: [{ name: 'x.dll', entries: [{ symbolRvaOverride: 0x990000 }] }],
          })
        ),
      'rva_unmapped'
    )
    // Zero-filled (unbacked) tail: VirtualSize > SizeOfRawData.
    const zeroTailVa = 0x9000
    const unbacked = buildSyntheticPe({
      imports: [{ nameRvaOverride: zeroTailVa + 0x1000, entries: [] }],
      extraSections: [{ virtualAddress: zeroTailVa, virtualSize: 0x2000, rawSize: 0x200 }],
    })
    expectCode(() => pe.parsePeImports(unbacked), 'zero_filled_region')
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ imports: [{ nameRvaOverride: 0, entries: [] }] })),
      'invalid_descriptor'
    )
    expectCode(
      () => pe.parsePeImports(buildSyntheticPe({ imports: [{ name: 'a.dll', noThunks: true }] })),
      'descriptor_without_thunks'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({
            imports: [
              { name: 'a.dll', thunkRvaOverride: 0x880000, entries: [{ symbol: 'Sleep' }] },
            ],
          })
        ),
      'rva_unmapped'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({
            imports: [{ name: 'a.dll', entries: [{ rawEntry: 0x1_0000_0001n }] }],
          })
        ),
      'invalid_thunk_entry'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({
            imports: [{ name: 'a.dll', entries: [{ rawEntry: 0x8000_1100n }] }],
          })
        ),
      'invalid_thunk_entry'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: [{ nameBytes: Buffer.from([0]), entries: [] }] })
        ),
      'invalid_string'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: [{ nameBytes: Buffer.from([0x6b, 0xff, 0]), entries: [] }] })
        ),
      'invalid_string'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: [{ name: `${'a'.repeat(260)}.dll`, entries: [] }] })
        ),
      'string_too_long'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: [{ name: 'k.dll', entries: [{ symbol: ' bad' }] }] })
        ),
      'invalid_string'
    )
    expectCode(
      () =>
        pe.parsePeImports(
          buildSyntheticPe({ imports: oneImport, fileSizeOverride: 0x400 + 0x100 })
        ),
      'truncated_file'
    )
    const noNulTail = buildSyntheticPe({
      imports: [{ nameRvaOverride: 0x9000 + 0x1f0, entries: [] }],
      extraSections: [
        {
          virtualAddress: 0x9000,
          virtualSize: 0x200,
          rawSize: 0x200,
          fill: Buffer.alloc(0x200, 0x61),
        },
      ],
    })
    expectCode(() => pe.parsePeImports(noNulTail), 'unterminated_string')
  })

  it('enforces bounded descriptor/thunk walks instead of looping past valid terminators', () => {
    const thunkCap = pe.PE_LIMITS.MAX_THUNK_ENTRIES
    const hugeThunks = buildSyntheticPe({
      imports: [{ name: 'k.dll', fillThunksCount: thunkCap + 2 }],
    })
    expectCode(() => pe.parsePeImports(hugeThunks), 'thunk_limit_exceeded')

    const hugeDescriptors = buildSyntheticPe({
      imports: [{ name: 'k.dll', entries: [{ symbol: 'Sleep' }] }],
      unterminatedDescriptorTable: true,
    })
    expectCode(() => pe.parsePeImports(hugeDescriptors), 'descriptor_limit_exceeded')
  })
})
