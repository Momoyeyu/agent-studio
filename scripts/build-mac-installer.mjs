#!/usr/bin/env node
// Builds "<Product> Installer.app": compiles the Swift/AppKit installer, embeds the signed
// payload .app at Contents/Helpers, and signs inside-out. Original MIT implementation.
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DMG_BACKGROUND_SIZE, installerIconPath } from './mac-installer/generate-assets.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const INSTALLER_DIR = join(HERE, 'mac-installer')
export const INSTALLER_SWIFT_TARGET = 'arm64-apple-macos13.0'
export const INSTALLER_ICON_FILE = 'InstallerIcon.icns'
export const DMG_BACKGROUND_FILE = '.background.tiff'
export const DMG_ICON_SIZE = 128
export const DMG_WINDOW_ORIGIN = { x: 360, y: 300 }
// Finder's `WindowBounds` is the whole window frame, title bar included, so the visible content
// rect is `height - chrome`. Reserving the standard 28pt title bar keeps the 640x400pt background
// unclipped; even under macOS 26's 32pt unified bar the footer still clears the fold by 22pt.
export const DMG_WINDOW_CHROME_HEIGHT = 28
export const DMG_ICON_CENTER = { x: 320, y: 162 }

export const installerBundleName = (productName) => `${productName} Installer.app`
export const installerExecutableName = (productName) => `${productName} Installer`
export const installerBundleId = (targetBundleId) => `${targetBundleId}.installer`

const escapeXml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const PLACEHOLDERS = {
  __PRODUCT_NAME__: 'productName',
  __EXECUTABLE__: 'executable',
  __INSTALLER_BUNDLE_ID__: 'installerBundleId',
  __VERSION__: 'version',
  __BUILD_VERSION__: 'buildVersion',
  __TARGET_BUNDLE_ID__: 'targetBundleId',
}

/** Substitutes every `__TOKEN__` in `Info.plist.in`; throws if any placeholder survives. */
export const renderInstallerInfoPlist = (template, values) => {
  let out = template
  for (const [token, key] of Object.entries(PLACEHOLDERS)) {
    const value = values[key]
    if (value === undefined || value === null || String(value) === '') {
      throw new Error(`Missing Info.plist value for ${key}`)
    }
    out = out.replaceAll(token, escapeXml(value))
  }
  const leftover = out.match(/__[A-Z0-9_]+__/)
  if (leftover) throw new Error(`Unsubstituted Info.plist placeholder: ${leftover[0]}`)
  return out
}

export const listSwiftSources = (sourcesDir = join(INSTALLER_DIR, 'Sources')) =>
  readdirSync(sourcesDir)
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => join(sourcesDir, name))

export const buildSwiftcArgs = ({ sources, outBinary, target = INSTALLER_SWIFT_TARGET }) => [
  '-O',
  '-target',
  target,
  '-module-name',
  'AgentStudioInstaller',
  '-o',
  outBinary,
  ...sources,
]

/** Pure description of the installer bundle layout (unit-tested without touching disk). */
export const planInstallerBundle = ({
  productName,
  targetBundleId,
  version,
  buildVersion,
  channel,
  signingIdentity = '-',
  template = readFileSync(join(INSTALLER_DIR, 'Info.plist.in'), 'utf8'),
}) => {
  const executable = installerExecutableName(productName)
  const bundleId = installerBundleId(targetBundleId)
  return {
    bundleName: installerBundleName(productName),
    executableName: executable,
    bundleIdentifier: bundleId,
    payloadRelativePath: join('Contents', 'Helpers', `${productName}.app`),
    executableRelativePath: join('Contents', 'MacOS', executable),
    iconRelativePath: join('Contents', 'Resources', INSTALLER_ICON_FILE),
    iconSource: installerIconPath(channel),
    infoPlist: renderInstallerInfoPlist(template, {
      productName,
      executable,
      installerBundleId: bundleId,
      version,
      buildVersion,
      targetBundleId,
    }),
    signingIdentity,
  }
}

/** Pure description of the DMG window contents (no `/Applications` symlink by design). */
export const planDmgLayout = ({ productName, version, channel, buildVersion }) => ({
  volumeName: productName,
  installerName: installerBundleName(productName),
  backgroundFile: DMG_BACKGROUND_FILE,
  background: { productName, version, beta: channel === 'beta' },
  dsStore: {
    volumeName: productName,
    backgroundFileName: DMG_BACKGROUND_FILE,
    windowBounds: {
      ...DMG_WINDOW_ORIGIN,
      width: DMG_BACKGROUND_SIZE.width,
      height: DMG_BACKGROUND_SIZE.height + DMG_WINDOW_CHROME_HEIGHT,
    },
    iconSize: DMG_ICON_SIZE,
    items: [{ name: installerBundleName(productName), ...DMG_ICON_CENTER }],
  },
  installer: { productName, version, buildVersion, channel },
})

/** Ad-hoc signing rejects secure timestamps; real Developer ID identities keep the default. */
export const buildCodesignArgs = ({ target, identity, runtime = true }) => [
  '--force',
  '--sign',
  identity,
  ...(identity === '-' ? ['--timestamp=none'] : []),
  ...(runtime ? ['--options', 'runtime'] : []),
  target,
]

const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim()
    throw new Error(`${command} ${args.join(' ')} failed: ${detail}`)
  }
  return result.stdout
}

/**
 * Compiles and assembles `<outDir>/<Product> Installer.app` around `appPath`, then signs
 * inside-out (payload is verified as-is, never re-signed, then the outer bundle is sealed).
 */
export const buildInstallerApp = ({
  appPath,
  outDir,
  productName,
  targetBundleId,
  version,
  buildVersion,
  channel,
  signingIdentity = '-',
}) => {
  if (!existsSync(appPath)) throw new Error(`Payload .app not found: ${appPath}`)
  const plan = planInstallerBundle({
    productName,
    targetBundleId,
    version,
    buildVersion,
    channel,
    signingIdentity,
  })
  if (!existsSync(plan.iconSource)) {
    throw new Error(`Missing installer icon ${plan.iconSource} (run pnpm icons:installer)`)
  }
  const bundlePath = join(outDir, plan.bundleName)
  const contentsDir = join(bundlePath, 'Contents')
  const macosDir = join(contentsDir, 'MacOS')
  const resourcesDir = join(contentsDir, 'Resources')
  const helpersDir = join(contentsDir, 'Helpers')
  rmSync(bundlePath, { recursive: true, force: true })
  mkdirSync(macosDir, { recursive: true })
  mkdirSync(resourcesDir, { recursive: true })
  mkdirSync(helpersDir, { recursive: true })

  const executablePath = join(bundlePath, plan.executableRelativePath)
  execFileSync(
    'swiftc',
    buildSwiftcArgs({ sources: listSwiftSources(), outBinary: executablePath }),
    {
      stdio: 'inherit',
    }
  )
  chmodSync(executablePath, 0o755)
  writeFileSync(join(contentsDir, 'Info.plist'), plan.infoPlist)
  cpSync(plan.iconSource, join(bundlePath, plan.iconRelativePath))
  for (const entry of readdirSync(join(INSTALLER_DIR, 'Resources'), { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('.lproj')) continue
    cpSync(join(INSTALLER_DIR, 'Resources', entry.name), join(resourcesDir, entry.name), {
      recursive: true,
    })
  }

  const payloadDest = join(bundlePath, plan.payloadRelativePath)
  run('ditto', [appPath, payloadDest])
  run('codesign', ['--verify', '--strict', payloadDest])
  run('codesign', buildCodesignArgs({ target: bundlePath, identity: signingIdentity }))
  run('codesign', ['--verify', '--deep', '--strict', bundlePath])
  return bundlePath
}
