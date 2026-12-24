import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(import.meta.dirname, '../..')
const INSTALLER_DIR = join(REPO_ROOT, 'scripts', 'mac-installer')

interface PlistInt {
  __plistInt: number
}
interface PlistReal {
  __plistReal: number
}
interface BplistModule {
  plistInt: (value: number) => PlistInt
  plistReal: (value: number) => PlistReal
  encodeBinaryPlist: (value: unknown) => Buffer
  decodeBinaryPlist: (buf: Buffer) => unknown
}
interface DsStoreRecord {
  name: string
  id: string
  type: string
  value: unknown
}
interface DsStoreModule {
  encodeAliasRecord: (input: {
    volumeName: string
    targetName: string
    relativePath: string
    absoluteVolumePath: string
    timestamp?: Date
  }) => Buffer
  decodeAliasRecord: (buf: Buffer) => Record<string, unknown>
  encodeIloc: (x: number, y: number) => Buffer
  buildDsStore: (input: Record<string, unknown>) => Buffer
  parseDsStore: (buf: Buffer) => {
    fileSize: number
    blockAddrs: number[]
    recordCount: number
    records: DsStoreRecord[]
  }
}
interface ArtModule {
  extractBrandParts: (iconSvgPath: string) => { defs: string; cluster: string }
  buildInstallerIconSvg: (input: { defs: string; cluster: string; beta?: boolean }) => string
  buildDmgBackgroundSvg: (input: { productName: string; version: string; beta?: boolean }) => string
  decodePng: (buf: Buffer) => { width: number; height: number; rgba: Buffer }
  encodePng: (img: { width: number; height: number; rgba: Buffer }) => Buffer
  transferAlpha: (rendered: Buffer, alphaSource: Buffer) => Buffer
}
interface InstallerModule {
  installerBundleName: (productName: string) => string
  installerExecutableName: (productName: string) => string
  installerBundleId: (targetBundleId: string) => string
  renderInstallerInfoPlist: (template: string, values: Record<string, string>) => string
  buildSwiftcArgs: (input: { sources: string[]; outBinary: string; target?: string }) => string[]
  buildCodesignArgs: (input: { target: string; identity: string; runtime?: boolean }) => string[]
  planInstallerBundle: (input: Record<string, unknown>) => {
    bundleName: string
    bundleIdentifier: string
    payloadRelativePath: string
    executableRelativePath: string
    iconRelativePath: string
    iconSource: string
    infoPlist: string
    signingIdentity: string
  }
  planDmgLayout: (input: Record<string, unknown>) => {
    volumeName: string
    installerName: string
    backgroundFile: string
    background: { productName: string; version: string; beta: boolean }
    dsStore: {
      volumeName: string
      windowBounds: { x: number; y: number; width: number; height: number }
      iconSize: number
      items: Array<{ name: string; x: number; y: number }>
    }
  }
}
interface PackageTauriModule {
  resolveSigningIdentity: (env?: NodeJS.ProcessEnv) => string
  planDmgForChannel: (input: {
    channel: string
    version: string
    buildVersion: string
  }) => ReturnType<InstallerModule['planDmgLayout']>
}

let bplist: BplistModule
let dsstore: DsStoreModule
let art: ArtModule
let installer: InstallerModule
let pkgMod: PackageTauriModule
const tempDirs: string[] = []

const importMjs = async <T>(relativePath: string): Promise<T> =>
  (await import(pathToFileURL(join(REPO_ROOT, relativePath)).href)) as T

beforeAll(async () => {
  bplist = await importMjs<BplistModule>('scripts/mac-installer/bplist.mjs')
  dsstore = await importMjs<DsStoreModule>('scripts/mac-installer/dsstore.mjs')
  art = await importMjs<ArtModule>('scripts/mac-installer/art.mjs')
  installer = await importMjs<InstallerModule>('scripts/build-mac-installer.mjs')
  pkgMod = await importMjs<PackageTauriModule>('scripts/package-tauri.mjs')
})

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const parseStringsFile = (text: string): Map<string, string> => {
  const entries = new Map<string, string>()
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('//') || line.startsWith('/*')) continue
    const match = line.match(/^"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)";$/)
    const key = match?.[1]
    const value = match?.[2]
    if (key === undefined || value === undefined) {
      throw new Error(`Malformed .strings line: ${line}`)
    }
    if (entries.has(key)) throw new Error(`Duplicate .strings key: ${key}`)
    entries.set(key, value)
  }
  return entries
}

describe('bplist binary property list codec', () => {
  it('round-trips scalars, strings, data, arrays, and nested dicts', () => {
    const value = {
      boolTrue: true,
      boolFalse: false,
      empty: null,
      smallInt: bplist.plistInt(42),
      wideInt: bplist.plistInt(70000),
      negative: bplist.plistInt(-5),
      real: bplist.plistReal(128.5),
      ascii: 'WindowBounds',
      unicode: '双击安装',
      longText: 'x'.repeat(40),
      blob: Buffer.from([0, 1, 2, 250, 255]),
      list: [bplist.plistInt(1), 'two', false],
    }
    const encoded = bplist.encodeBinaryPlist(value)
    expect(encoded.subarray(0, 8).toString('ascii')).toBe('bplist00')
    const decoded = bplist.decodeBinaryPlist(encoded) as Record<string, unknown>
    expect(decoded.boolTrue).toBe(true)
    expect(decoded.boolFalse).toBe(false)
    expect(decoded.empty).toBeNull()
    expect(decoded.smallInt).toBe(42)
    expect(decoded.wideInt).toBe(70000)
    expect(decoded.negative).toBe(-5)
    expect(decoded.real).toBeCloseTo(128.5)
    expect(decoded.ascii).toBe('WindowBounds')
    expect(decoded.unicode).toBe('双击安装')
    expect(decoded.longText).toBe('x'.repeat(40))
    expect(Buffer.from(decoded.blob as Uint8Array)).toEqual(Buffer.from([0, 1, 2, 250, 255]))
    expect(decoded.list).toEqual([1, 'two', false])
  })
})

describe('DS_Store and Alias v2 writer', () => {
  const timestamp = new Date('2026-12-23T12:00:00Z')

  it('writes an Alias v2 record that decodes back to the mounted volume target', () => {
    const alias = dsstore.encodeAliasRecord({
      volumeName: 'Agent Studio',
      targetName: '.background.tiff',
      relativePath: '/.background.tiff',
      absoluteVolumePath: '/Volumes/Agent Studio',
      timestamp,
    })
    expect(alias.length % 2).toBe(0)
    expect(alias.readUInt16BE(0x04)).toBe(alias.length)
    expect(dsstore.decodeAliasRecord(alias)).toMatchObject({
      aliasSize: alias.length,
      version: 2,
      volumeName: 'Agent Studio',
      targetName: '.background.tiff',
      unicodeTargetName: '.background.tiff',
      fsType: 'H+',
      relativePosixPath: '/.background.tiff',
      absoluteVolumePath: '/Volumes/Agent Studio',
    })
  })

  it('encodes Iloc icon centers with Finder flag words', () => {
    const iloc = dsstore.encodeIloc(320, 162)
    expect(iloc).toHaveLength(16)
    expect(iloc.readUInt32BE(0)).toBe(320)
    expect(iloc.readUInt32BE(4)).toBe(162)
    expect(iloc.readUInt32BE(8)).toBe(0xffffffff)
    expect(iloc.readUInt32BE(12)).toBe(0xffff0000)
  })

  it('builds a 16,388-byte Bud1 file whose records round-trip with window and icon options', () => {
    const buf = dsstore.buildDsStore({
      volumeName: 'Agent Studio',
      windowBounds: { x: 360, y: 300, width: 640, height: 400 },
      iconSize: 128,
      items: [{ name: 'Agent Studio Installer.app', x: 320, y: 162 }],
      timestamp,
    })
    expect(buf).toHaveLength(16388)
    const parsed = dsstore.parseDsStore(buf)
    expect(parsed.blockAddrs).toEqual([0, 0x80b, 0x25, 0x200d])
    expect(parsed.recordCount).toBe(5)
    expect(parsed.records.map((rec) => `${rec.name}:${rec.id}`)).toEqual([
      '.:bwsp',
      '.:icvl',
      '.:icvp',
      '.:vSrn',
      'Agent Studio Installer.app:Iloc',
    ])
    const byId = new Map(parsed.records.map((rec) => [rec.id, rec.value]))
    expect(byId.get('icvl')).toBe('icnv')
    expect(byId.get('vSrn')).toBe(1)
    const bwsp = bplist.decodeBinaryPlist(byId.get('bwsp') as Buffer) as Record<string, unknown>
    expect(bwsp.WindowBounds).toBe('{{360, 300}, {640, 400}}')
    expect(bwsp.ShowSidebar).toBe(false)
    const icvp = bplist.decodeBinaryPlist(byId.get('icvp') as Buffer) as Record<string, unknown>
    expect(icvp.arrangeBy).toBe('none')
    expect(icvp.backgroundType).toBe(2)
    expect(icvp.iconSize).toBe(128)
    expect(
      dsstore.decodeAliasRecord(Buffer.from(icvp.backgroundImageAlias as Uint8Array))
    ).toMatchObject({
      volumeName: 'Agent Studio',
      targetName: '.background.tiff',
    })
    const iloc = byId.get('Iloc') as Buffer
    expect([iloc.readUInt32BE(0), iloc.readUInt32BE(4)]).toEqual([320, 162])
  })

  it('refuses to overflow the single-leaf B-tree page', () => {
    const items = Array.from({ length: 400 }, (_, i) => ({
      name: `item-${String(i).padStart(3, '0')}`,
      x: 100,
      y: 100,
    }))
    expect(() => dsstore.buildDsStore({ volumeName: 'Agent Studio', items, timestamp })).toThrow(
      /leaf node overflow/
    )
  })
})

describe('installer artwork builders', () => {
  it('extracts brand defs and cluster and fails loudly when anchors move', () => {
    const parts = art.extractBrandParts(join(REPO_ROOT, 'resources', 'icon.svg'))
    expect(parts.defs).toContain('tileClip')
    expect(parts.cluster).toContain('stroke-linecap="round"')
    const dir = mkdtempSync(join(tmpdir(), 'installer-art-'))
    tempDirs.push(dir)
    const broken = join(dir, 'broken.svg')
    writeFileSync(broken, '<svg><defs></defs></svg>')
    expect(() => art.extractBrandParts(broken)).toThrow(/layout changed/)
  })

  it('adds the Beta ribbon only for beta installer icons', () => {
    const parts = art.extractBrandParts(join(REPO_ROOT, 'resources', 'icon.svg'))
    expect(art.buildInstallerIconSvg({ ...parts, beta: false })).not.toContain('>BETA<')
    expect(art.buildInstallerIconSvg({ ...parts, beta: true })).toContain('>BETA<')
  })

  it('renders product name, escaped version pill, bilingual hint, and optional Beta badge', () => {
    const stable = art.buildDmgBackgroundSvg({ productName: 'Agent Studio', version: '0.9.2' })
    expect(stable).toContain('>Agent Studio<')
    expect(stable).toContain('>v0.9.2<')
    expect(stable).toContain('双击安装 · Double-click to install')
    expect(stable).not.toContain('>BETA<')
    const beta = art.buildDmgBackgroundSvg({
      productName: 'Agent Studio <Beta>',
      version: '0.9.2-beta.abc1234',
      beta: true,
    })
    expect(beta).toContain('Agent Studio &lt;Beta&gt;')
    expect(beta).toContain('>v0.9.2-beta.abc1234<')
    expect(beta).toContain('>BETA<')
  })

  it('round-trips PNGs and transfers alpha while rejecting mismatched sizes', () => {
    const rgba = Buffer.from([10, 20, 30, 255, 40, 50, 60, 0, 70, 80, 90, 128, 1, 2, 3, 255])
    const png = art.encodePng({ width: 2, height: 2, rgba })
    expect(art.decodePng(png)).toEqual({ width: 2, height: 2, rgba })
    const opaque = art.encodePng({ width: 2, height: 2, rgba: Buffer.alloc(16, 255) })
    const transferred = art.decodePng(art.transferAlpha(opaque, png))
    expect([...transferred.rgba].filter((_, i) => i % 4 === 3)).toEqual([255, 0, 128, 255])
    const small = art.encodePng({ width: 1, height: 1, rgba: Buffer.alloc(4, 255) })
    expect(() => art.transferAlpha(opaque, small)).toThrow(/size mismatch/)
  })
})

describe('installer bundle and DMG layout plan', () => {
  it('fills every Info.plist placeholder and rejects missing values or leftover tokens', () => {
    const plan = installer.planInstallerBundle({
      productName: 'Agent Studio',
      targetBundleId: 'dev.agentstudio.app',
      version: '0.9.2',
      buildVersion: 'abc1234',
      channel: 'stable',
    })
    expect(plan.bundleName).toBe('Agent Studio Installer.app')
    expect(plan.bundleIdentifier).toBe('dev.agentstudio.app.installer')
    expect(plan.payloadRelativePath).toBe(join('Contents', 'Helpers', 'Agent Studio.app'))
    expect(plan.executableRelativePath).toBe(join('Contents', 'MacOS', 'Agent Studio Installer'))
    expect(plan.infoPlist).not.toMatch(/__[A-Z0-9_]+__/)
    expect(plan.infoPlist).toContain('<string>dev.agentstudio.app</string>')
    expect(() =>
      installer.renderInstallerInfoPlist('<string>__VERSION__</string>', { version: '' })
    ).toThrow(/Missing Info\.plist value/)
    expect(() =>
      installer.renderInstallerInfoPlist('<string>__UNKNOWN__</string>', {
        productName: 'a',
        executable: 'a',
        installerBundleId: 'a',
        version: '1',
        buildVersion: '1',
        targetBundleId: 'a',
      })
    ).toThrow(/Unsubstituted Info\.plist placeholder/)
  })

  it('targets macOS 13 arm64 and signs ad-hoc without timestamps', () => {
    expect(installer.buildSwiftcArgs({ sources: ['/a.swift'], outBinary: '/out' })).toContain(
      'arm64-apple-macos13.0'
    )
    expect(installer.buildCodesignArgs({ target: '/App.app', identity: '-' })).toEqual([
      '--force',
      '--sign',
      '-',
      '--timestamp=none',
      '--options',
      'runtime',
      '/App.app',
    ])
    expect(
      installer.buildCodesignArgs({ target: '/App.app', identity: 'Developer ID Application: X' })
    ).not.toContain('--timestamp=none')
    expect(pkgMod.resolveSigningIdentity({})).toBe('-')
    expect(
      pkgMod.resolveSigningIdentity({ AGENT_STUDIO_INSTALLER_SIGN_IDENTITY: ' Dev ID ' })
    ).toBe('Dev ID')
  })

  it('centers only the installer icon over a 640x400pt background without an Applications link', () => {
    const layout = pkgMod.planDmgForChannel({
      channel: 'beta',
      version: '0.9.2-beta.abc1234',
      buildVersion: 'abc1234',
    })
    expect(layout.volumeName).toBe('Agent Studio Beta')
    expect(layout.installerName).toBe('Agent Studio Beta Installer.app')
    expect(layout.background).toEqual({
      productName: 'Agent Studio Beta',
      version: '0.9.2-beta.abc1234',
      beta: true,
    })
    expect(layout.dsStore.windowBounds).toEqual({ x: 360, y: 300, width: 640, height: 428 })
    expect(layout.dsStore.iconSize).toBe(128)
    expect(layout.dsStore.items).toEqual([
      { name: 'Agent Studio Beta Installer.app', x: 320, y: 136 },
    ])
    expect(JSON.stringify(layout)).not.toContain('/Applications')
  })

  it('reserves Finder title-bar chrome so the 640x400pt background footer stays above the fold', () => {
    const { windowBounds } = pkgMod.planDmgForChannel({
      channel: 'stable',
      version: '0.9.2',
      buildVersion: 'abc1234',
    }).dsStore
    // Lowest ink in buildDmgBackgroundSvg: footer baseline at y=750px plus descenders (~6px) @2x.
    const FOOTER_BOTTOM_PT = 756 / 2
    const MACOS_TITLE_BAR_PT = 28
    const MACOS_UNIFIED_BAR_PT = 32
    expect(windowBounds.height - MACOS_TITLE_BAR_PT).toBeGreaterThanOrEqual(400)
    expect(windowBounds.height - MACOS_UNIFIED_BAR_PT).toBeGreaterThan(FOOTER_BOTTOM_PT + 16)
  })

  it('gives the unhideable Finder icon caption a clear band above the plinth on both channels', () => {
    for (const channel of ['stable', 'beta']) {
      const layout = pkgMod.planDmgForChannel({
        channel,
        version: channel === 'beta' ? '0.9.2-beta.abc1234' : '0.9.2',
        buildVersion: 'abc1234',
      })
      const svg = art.buildDmgBackgroundSvg(layout.background)
      const plinthDy = Number(
        svg.match(/<g transform="translate\(0 (\d+)\)">\s*<ellipse cx="640" cy="516"/)?.[1]
      )
      const textY = Number(svg.match(/<g transform="translate\(640 (\d+)\)">/)?.[1])
      const iconCenterY = Number(layout.dsStore.items.at(0)?.y)
      expect(iconCenterY).toBe(136)
      // Measured on macOS 26: a 128pt icon sits in a 144pt frame, with a 17pt caption pill 2.5pt below.
      const captionBottomPt = iconCenterY + 72 + 2.5 + 17
      const plinthTopVertexPt = (418 + plinthDy) / 2
      expect(plinthTopVertexPt, channel).toBeGreaterThan(captionBottomPt)
      const plinthBasePt = (592 + plinthDy) / 2
      expect(plinthBasePt, channel).toBeLessThan(textY / 2 - 14)
    }
  })
})

describe('installer localization parity', () => {
  it('keeps identical keys and printf placeholders across en and zh-Hans', () => {
    const en = parseStringsFile(
      readFileSync(join(INSTALLER_DIR, 'Resources', 'en.lproj', 'Localizable.strings'), 'utf8')
    )
    const zh = parseStringsFile(
      readFileSync(join(INSTALLER_DIR, 'Resources', 'zh-Hans.lproj', 'Localizable.strings'), 'utf8')
    )
    expect([...zh.keys()].sort()).toEqual([...en.keys()].sort())
    const placeholders = (value: string) => (value.match(/%(?:\d+\$)?@/g) ?? []).sort()
    for (const [key, enValue] of en) {
      const zhValue = zh.get(key) ?? ''
      expect(enValue.length, key).toBeGreaterThan(0)
      expect(zhValue.length, key).toBeGreaterThan(0)
      expect(placeholders(zhValue), key).toEqual(placeholders(enValue))
    }
  })
})
