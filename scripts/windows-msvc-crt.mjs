// Windows MSVC CRT alignment for release packaging (Windows-only; macOS/Linux outputs stay identical).
// Verified statically (read-only, not executed on Windows):
// - Official pinned sherpa-onnx/ORT Windows archives are built /MT (static CRT/VCRUNTIME/STL;
//   FAILIFMISMATCH RuntimeLibrary="MT_StaticRelease"), while rustc MSVC defaults to dynamic CRT
//   (verified: `rustc --print cfg --target x86_64-pc-windows-msvc` omits crt-static; enabling
//   `-C target-feature=+crt-static` sets `target_feature="crt-static"`).
// - Rust target deps compile no native C/C++ for the shipped exe (sherpa-onnx-sys's bzip2/tar/zip/
//   zstd/ureq2->rustls->ring are host-only build-dependencies; cpal uses pure-Rust windows bindings),
//   so the ONLY /MT inputs besides Rust code are the pinned archives + static WebView2 loader
//   (MSVC links WebView2LoaderStatic, no RuntimeLibrary mismatch tags, defaultlibs uuid/ole32 only).
// - Tauri 2 defaults build.windows.staticVCRuntime=true -> static_vcruntime::metabuild() emits
//   /NODEFAULTLIB:libucrt.lib (blocking static UCRT) and dynamic /DEFAULTLIB:ucrt.lib, which conflicts
//   with rustc +crt-static (static UCRT). Packaging therefore disables it via an inline config overlay
//   and drops deprecated STATIC_VCRUNTIME (tauri-build prioritizes that env over config overlays).
// - Path-remap reproducibility is preserved: raw RUSTFLAGS stays stripped; caller-supplied
//   CARGO_ENCODED_RUSTFLAGS entries keep their leading position ahead of remap flags; conflicting
//   user `-crt-static` flags are refused loudly instead of silently overriding or being overridden.
import { execFileSync } from 'node:child_process'

export const CRT_STATIC_FEATURE = '+crt-static'
export const CRT_STATIC_FLAGS = Object.freeze(['-C', `target-feature=${CRT_STATIC_FEATURE}`])
export const WINDOWS_MSVCRT_DISABLED_OVERLAY = Object.freeze({
  build: { windows: { staticVCRuntime: false } },
})
export const DEPRECATED_VC_RUNTIME_ENV = 'STATIC_VCRUNTIME'

const MSVC_TRIPLE_RE = /windows-msvc$/i
const GNU_TRIPLE_RE = /windows-(?:gnu|gnullvm)$/i
const RUSTFLAG_SEPARATOR = '\x1f'

export const isWindowsMsvcTriple = (triple = '') => MSVC_TRIPLE_RE.test(triple.trim())
export const isWindowsGnuTriple = (triple = '') => GNU_TRIPLE_RE.test(triple.trim())

export const parseRustcHostTriple = (versionVerbose = '') =>
  /^host:\s*(\S+)\s*$/m.exec(versionVerbose)?.[1]?.trim() ?? ''

export const detectRustcHostTriple = () =>
  parseRustcHostTriple(execFileSync('rustc', ['-vV'], { encoding: 'utf8', timeout: 10_000 }))

export const splitEncodedFlags = (value) => {
  const items = Array.isArray(value) ? value : String(value ?? '').split(RUSTFLAG_SEPARATOR)
  return items.filter(Boolean)
}

export const joinEncodedFlags = (flags) => flags.join(RUSTFLAG_SEPARATOR)

const isMsvcRequiredForHostBuild = (platform, resolvedTarget) =>
  platform === 'win32' && (resolvedTarget === '' || /windows/i.test(resolvedTarget))

// Effective target precedence: explicit targetTriple -> CARGO_BUILD_TARGET -> rustc host triple
// (Windows hosts only; non-Windows hosts never infer a Windows target from rustcHost hints).
export const resolveWindowsCrtPolicy = ({
  platform = process.platform,
  targetTriple = '',
  env = {},
  rustcHost = undefined,
  detectHost = detectRustcHostTriple,
} = {}) => {
  const explicit = (targetTriple || env.CARGO_BUILD_TARGET || '').trim()
  const isWindowsHost = platform === 'win32'
  const needsHost = explicit === '' && isWindowsHost
  const hostTriple = (isWindowsHost ? (rustcHost ?? detectHost()) : '').trim()
  const target = explicit || hostTriple
  if (target === '' && needsHost) {
    throw new Error(
      'Cannot determine rustc host triple on Windows; Windows packaging requires an MSVC toolchain (e.g. x86_64-pc-windows-msvc)'
    )
  }
  if (isWindowsMsvcTriple(target)) {
    return { enabled: true, target, host: hostTriple || null, reason: 'windows_msvc_target' }
  }
  if (isWindowsGnuTriple(target) && isMsvcRequiredForHostBuild(platform, explicit)) {
    throw new Error(
      `Windows GNU target (${target}) is unsupported for packaging: pinned Windows sherpa-onnx archives are MSVC static /MT (use x86_64-pc-windows-msvc)`
    )
  }
  return {
    enabled: false,
    target: target || null,
    host: hostTriple || null,
    reason: isWindowsGnuTriple(target) ? 'windows_gnu_ignored' : 'non_windows_msvc_target',
  }
}

const FEATURE_DIRECTIVE_RE = /^target-feature=(.*)$/

const rewriteFeatureList = (list) => {
  const kept = []
  for (const raw of list.split(',')) {
    const feature = raw.trim()
    if (!feature) continue
    const match = /^([+-]?)(crt-static)$/.exec(feature)
    if (!match) {
      kept.push(feature)
      continue
    }
    if (match[1] === '-') {
      throw new Error(
        'Conflicting target-feature "-crt-static" in CARGO_ENCODED_RUSTFLAGS for Windows MSVC packaging (pinned sherpa-onnx archive is static /MT)'
      )
    }
  }
  return { kept }
}

const rewriteAttached = (token) => {
  const shortForm = token.startsWith('-Ctarget-feature=')
  const longForm = token.startsWith('--target-feature=')
  if (!shortForm && !longForm) return { token }
  const prefix = longForm ? '--target-feature=' : '-Ctarget-feature='
  const { kept } = rewriteFeatureList(token.slice(prefix.length))
  return kept.length > 0 ? { token: `${prefix}${kept.join(',')}` } : { token: null }
}

// Drops redundant crt-static enables (preserving sibling features), refuses -crt-static conflicts,
// and never touches unrelated flags that merely mention "crt-static" as text (e.g. --cfg values).
// Handles rustc flag forms: `-C target-feature=<list>`, `-Ctarget-feature=<list>`,
// `--target-feature=<list>`, and split `--target-feature <list>`.
export const stripCrtStaticDirectives = (flags) => {
  const out = []
  for (let i = 0; i < flags.length; i += 1) {
    const token = flags[i]
    if (token === '-C' && i + 1 < flags.length && FEATURE_DIRECTIVE_RE.test(flags[i + 1])) {
      const value = FEATURE_DIRECTIVE_RE.exec(flags[i + 1])?.[1] ?? ''
      const { kept } = rewriteFeatureList(value)
      if (kept.length > 0) out.push(token, `target-feature=${kept.join(',')}`)
      i += 1
      continue
    }
    if (token === '--target-feature' && i + 1 < flags.length) {
      const { kept } = rewriteFeatureList(flags[i + 1])
      if (kept.length > 0) out.push(`--target-feature=${kept.join(',')}`)
      i += 1
      continue
    }
    const attached = rewriteAttached(token)
    if (attached.token !== undefined) {
      if (attached.token !== null) out.push(attached.token)
      continue
    }
    out.push(token)
  }
  return out
}

export const buildEncodedRustflags = ({
  existingEncoded = [],
  remapFlags = [],
  injectCrtStatic = false,
}) => {
  const existing = splitEncodedFlags(existingEncoded)
  if (!injectCrtStatic) return [...existing, ...remapFlags]
  const keptExisting = stripCrtStaticDirectives(existing)
  return [...keptExisting, ...remapFlags, ...CRT_STATIC_FLAGS]
}

export const windowsMsvcTauriConfigOverlay = (crtPolicy) =>
  crtPolicy?.enabled ? JSON.stringify(WINDOWS_MSVCRT_DISABLED_OVERLAY) : null
