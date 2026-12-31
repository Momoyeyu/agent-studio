// Windows PE import policy for our shipped app binaries (Rust/Tauri exe + any shipped loader DLL).
// Verified statically (never executed on Windows from macOS):
//  - ORT static-MT defaultlibs (Shell-Dev read-only archive audit): d3d12, dxgi, dbghelp, setupapi,
//    PathCch, uuid (SDK import libs resolving to in-box Windows DLLs).
//  - Tauri/WebView2: MSVC links WebView2LoaderStatic (never ships WebView2Loader.dll) and calls
//    advapi32; GNU links the DLL (out of packaging scope).
//  - CRT policy: static mode (default) aligns to official /MT archives (+crt-static), so dynamic
//    CRT/VCRedist imports (incl. UCRT) fail; dynamic mode allows ONLY the in-box UCRT (Win10+) while
//    still failing VC++ redist imports (we do not bundle redists).
// Bundled Windows Node (node.exe) and node-pty ConPTY prebuilds are separate prebuilt inputs (own
// process/addons loaded by Node, never linked into the Rust exe) and are intentionally out of scope
// for this allowlist; see scripts/verify-windows-pe.mjs.
import { parsePeImports } from './pe-imports.mjs'

export const WINDOWS_SYSTEM_DLL_ALLOWLIST = Object.freeze({
  'kernel32.dll': 'Win32 core (Rust std / windows-sys / ORT)',
  'kernelbase.dll': 'Win32 core (Rust std / ORT)',
  'ntdll.dll': 'Windows NT native base (std / runtimes)',
  'advapi32.dll':
    'Win32 security/registry (webview2-com-sys links advapi32; Tauri/single-instance)',
  'secur32.dll': 'SSPI security (networking/auth helpers)',
  'sspicli.dll': 'SSPI client (security context helpers)',
  'bcrypt.dll': 'Windows CNG (getrandom / crypto primitives)',
  'bcryptprimitives.dll': 'Windows CNG primitives (RNG)',
  'ncrypt.dll': 'Windows CNG keys (OS crypto)',
  'crypt32.dll': 'Windows certificate/crypto APIs (TLS stack)',
  'rpcrt4.dll': 'Windows RPC (uuid.lib resolves here)',
  'ole32.dll': 'COM runtime (WebView2, arboard clipboard, COM init)',
  'oleaut32.dll': 'COM Automation/BSTR (Tauri/WebView2)',
  'user32.dll': 'Win32 UI/input (Tao/wry)',
  'gdi32.dll': 'GDI (windowing/rendering)',
  'dwmapi.dll': 'DWM window attributes (Tao/title-bar overlay)',
  'uxtheme.dll': 'Theme APIs (Tao)',
  'comctl32.dll': 'Common controls (dialogs/UI)',
  'comdlg32.dll': 'Common dialogs (tauri-plugin-dialog)',
  'imm32.dll': 'IME input (Tao)',
  'msimg32.dll': 'GDI layered rendering (Tao)',
  'shcore.dll': 'Shell DPI helpers (Tao)',
  'shell32.dll': 'Windows Shell (Tauri/dialog/opener)',
  'shlwapi.dll': 'Shell lightweight APIs (Tauri/WebView2)',
  'propsys.dll': 'Property store / Shell items (Tauri/shell/notification)',
  'userenv.dll': 'User environment/profile APIs (Rust std / Tauri)',
  'version.dll': 'File version info (OS metadata)',
  'powrprof.dll': 'Power management (OS)',
  'cfgmgr32.dll': 'Configuration Manager (devices)',
  'setupapi.dll': 'SetupAPI (ORT static-MT defaultlib / device setup)',
  'd3d12.dll': 'Windows in-box D3D12 API (ORT static-MT defaultlib; CPU use needs no GPU runtime)',
  'dxgi.dll': 'Windows in-box DXGI (ORT static-MT defaultlib)',
  'dbghelp.dll': 'Windows DbgHelp (ORT static-MT defaultlib / diagnostics)',
  'pathcch.dll': 'Windows in-box PathCch (ORT static-MT defaultlib)',
  'avrt.dll': 'Multimedia scheduler (cpal WASAPI MMCSS)',
  'winmm.dll': 'Windows multimedia APIs (OS)',
  'ws2_32.dll': 'Winsock networking (OS)',
  'mswsock.dll': 'Winsock extension provider (OS)',
  'iphlpapi.dll': 'IP helper APIs (networking/proxy discovery)',
  'winhttp.dll': 'WinHTTP (OS HTTP)',
  'wininet.dll': 'WinINet (OS internet settings/proxy)',
  'psapi.dll': 'Process status APIs (OS diagnostics)',
})

const API_SET_FAMILY_RE = /^(?:api|ext)-ms-win-[a-z0-9._-]+\.dll$/
const CRT_API_SET_RE = /^(?:api|ext)-ms-win-crt-[a-z0-9._-]+\.dll$/

// Hard-forbidden native voice/inference DLLs (statically linked official archives — zero speech DLLs).
const FORBIDDEN_NATIVE_PATTERNS = [
  ['voice_sherpa', /sherpa[-_.]?onnx/i, 'sherpa-onnx must be statically linked (no DLL)'],
  ['voice_onnxruntime', /onnxruntime/i, 'ONNX Runtime must be statically linked (no DLL)'],
  ['voice_gpu_provider', /^(?:lib)?directml\.dll$/i, 'GPU provider DLL (DirectML) is not shipped'],
  [
    'voice_support_lib',
    /(?:^|lib)(?:kissfft|sentencepiece|ssentencepiece|kaldi|utf8proc)[-_.]/i,
    'statically linked sherpa dependency must not ship as a DLL',
  ],
]

// Dynamic VC++ redist runtime DLLs (need VCRedist, which we do not bundle); forbidden in all modes.
const VC_REDIST_PATTERNS = [
  /^(?:lib)?vcruntime[0-9._-]*d?\.dll$/,
  /^(?:lib)?msvcp[0-9._-]*d?\.dll$/,
  /^(?:lib)?msvcr[0-9._-]*d?\.dll$/,
  /^msvcrt\.dll$/,
  /^(?:lib)?concrt[0-9._-]*d?\.dll$/,
  /^(?:lib)?vcomp[0-9._-]*d?\.dll$/,
  /^(?:lib)?vcamp[0-9._-]*d?\.dll$/,
  /^msvcp_win\.dll$/,
]

export const DEFAULT_WINDOWS_PE_POLICY = Object.freeze({
  crtStatic: true,
  webview2LoaderAllowed: false,
})

export const WINDOWS_WEBVIEW2_LOADER_DLL = 'webview2loader.dll'

export const normalizeDllName = (rawName) =>
  String(rawName).trim().replace(/\\/g, '/').split('/').pop().trim().toLowerCase()

const hasPathSeparator = (rawName) => /[/\\]/.test(String(rawName).trim())

export const isInBoxUcrtDll = (normalized) =>
  normalized === 'ucrtbase.dll' || CRT_API_SET_RE.test(normalized)

export const isForbiddenNativeVoiceDll = (normalized) =>
  FORBIDDEN_NATIVE_PATTERNS.find(([, pattern]) => pattern.test(normalized)) ?? null

const classifyDll = (name, policy) => {
  const normalized = normalizeDllName(name)
  if (hasPathSeparator(name)) {
    return {
      name,
      normalized,
      allowed: false,
      rule: 'path_qualified_import',
      reason: 'import names must be bare DLL names',
    }
  }
  if (!normalized.endsWith('.dll')) {
    return {
      name,
      normalized,
      allowed: false,
      rule: 'non_dll_import',
      reason: 'non-.dll imports (e.g. .drv/.ocx) are not allowlisted (fail closed)',
    }
  }
  const forbidden = isForbiddenNativeVoiceDll(normalized)
  if (forbidden) {
    const [rule, , reason] = forbidden
    return { name, normalized, allowed: false, rule, reason }
  }
  if (VC_REDIST_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return {
      name,
      normalized,
      allowed: false,
      rule: policy.crtStatic ? 'static_crt_dynamic_runtime' : 'vcredist_import',
      reason: policy.crtStatic
        ? 'dynamic VC++/CRT runtime import contradicts static CRT (/MT) packaging'
        : 'VC++ redistributable runtime DLLs are not bundled',
    }
  }
  if (isInBoxUcrtDll(normalized)) {
    return policy.crtStatic
      ? {
          name,
          normalized,
          allowed: false,
          rule: 'static_crt_dynamic_ucrt',
          reason: 'dynamic UCRT import is unexpected under static CRT (/MT +crt-static)',
        }
      : {
          name,
          normalized,
          allowed: true,
          rule: 'in_box_ucrt_dynamic_mode',
          reason: 'in-box Windows UCRT (allowed only when CRT static linking is off)',
        }
  }
  if (normalized === WINDOWS_WEBVIEW2_LOADER_DLL) {
    return policy.webview2LoaderAllowed
      ? {
          name,
          normalized,
          allowed: true,
          rule: 'webview2_loader_allowed',
          reason: 'explicitly allowed dynamic WebView2 loader',
        }
      : {
          name,
          normalized,
          allowed: false,
          rule: 'webview2_loader_forbidden_msvc',
          reason: 'MSVC links WebView2LoaderStatic (no loader DLL import expected)',
        }
  }
  if (Object.hasOwn(WINDOWS_SYSTEM_DLL_ALLOWLIST, normalized)) {
    return {
      name,
      normalized,
      allowed: true,
      rule: 'system_allowlist',
      reason: 'in-box Windows system DLL',
    }
  }
  if (API_SET_FAMILY_RE.test(normalized) && !CRT_API_SET_RE.test(normalized)) {
    return { name, normalized, allowed: true, rule: 'os_api_set', reason: 'in-box Windows API set' }
  }
  return {
    name,
    normalized,
    allowed: false,
    rule: 'not_allowlisted',
    reason: 'not in the documented Windows system DLL allowlist',
  }
}

export const evaluateWindowsPePolicy = (parsed, options = {}) => {
  const policy = { ...DEFAULT_WINDOWS_PE_POLICY, ...options }
  const dlls = parsed.imports.map((entry) => classifyDll(entry.name, policy))
  const violations = dlls
    .filter((item) => !item.allowed)
    .map(({ name, normalized, rule, reason }) => ({ dll: name, normalized, rule, reason }))
  return { ok: violations.length === 0, policy, dlls, violations }
}

export const formatWindowsPeVerdict = (parsed, verdict, label = 'PE') => {
  const lines = [
    `${label}: ${parsed.format} machine=0x${parsed.machine.toString(16)} (${verdict.ok ? 'PASS' : 'FAIL'}; CRT=${verdict.policy.crtStatic ? 'static' : 'dynamic-UCRT-only'})`,
    ...verdict.dlls.map((item) => {
      const entry = parsed.imports.find((e) => e.normalized === item.normalized)
      const counts = `${entry.symbolCount} named, ${entry.ordinalCount} ordinal`
      return `  [${item.allowed ? 'allow' : 'DENY '}] ${item.name} (${counts}; ${item.rule})`
    }),
  ]
  for (const violation of verdict.violations) {
    lines.push(`  violation: ${violation.dll} -> ${violation.rule}: ${violation.reason}`)
  }
  return lines.join('\n')
}

export const assertWindowsPeImports = (buffer, { label = 'PE', ...options } = {}) => {
  const parsed = parsePeImports(buffer, { label })
  const verdict = evaluateWindowsPePolicy(parsed, options)
  if (!verdict.ok) {
    const details = verdict.violations.map((v) => `${v.dll} (${v.rule}: ${v.reason})`).join('; ')
    throw new Error(`PE import policy failed for ${label}: ${details}`)
  }
  return { parsed, verdict }
}
