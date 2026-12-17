// Recursive-delete guard for benchmark sandboxes: refuses elevated tokens, extended-length
// paths, and anything outside an `as-` temp directory; unlinks symlinks/junctions in place.
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const SANDBOX_SEGMENT_RE = /^as-/i
let winTokenChecked = false

export const assertUnprivilegedForDelete = () => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('Refuse recursive delete as root (uid=0)')
  }
  if (process.platform !== 'win32' || winTokenChecked) return
  const groups = execFileSync('whoami.exe', ['/groups', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  if (/S-1-16-(12288|16384)/i.test(groups)) {
    throw new Error('Refuse recursive delete under an elevated Windows token')
  }
  winTokenChecked = true
}

const lstatIfExists = (path) => {
  try {
    return lstatSync(path)
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null
    throw err
  }
}

const resolveExisting = (abs) => {
  const tail = []
  let cur = abs
  while (!lstatIfExists(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    tail.unshift(basename(cur))
    cur = parent
  }
  return resolve(realpathSync.native(cur), ...tail)
}

const isStrictlyInside = (rootReal, targetReal) => {
  const rel = relative(rootReal, targetReal)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const unlinkLinkOnly = (path) => {
  try {
    unlinkSync(path)
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EISDIR' || err?.code === 'EACCES') rmdirSync(path)
    else throw err
  }
}

const assertSafeSandboxTarget = (target) => {
  if (typeof target !== 'string' || !target.trim()) throw new Error('Empty delete target')
  if (/^\\\\[?.]\\/.test(target)) throw new Error(`Forbid extended-length delete path: ${target}`)
  const abs = resolve(target)
  const forbidden = [
    parse(abs).root,
    homedir(),
    '/Users',
    '/Applications',
    '/System',
    '/etc',
    '/usr',
    '/var',
    '/private',
    'C:\\Windows',
    'C:\\Users',
    'C:\\Program Files',
    'C:\\Program Files (x86)',
  ].map((p) => resolve(p))
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p)
  if (forbidden.some((p) => norm(p) === norm(abs))) {
    throw new Error(`Refuse dangerous delete target: ${target}`)
  }
  const tmpReal = realpathSync.native(tmpdir())
  const targetReal = resolveExisting(abs)
  if (!isStrictlyInside(tmpReal, targetReal)) {
    throw new Error(`Delete target escapes temp sandbox: ${target} -> ${targetReal}`)
  }
  if (
    !relative(tmpReal, targetReal)
      .split(sep)
      .some((seg) => SANDBOX_SEGMENT_RE.test(seg))
  ) {
    throw new Error(`Delete target lacks an as- sandbox segment: ${targetReal}`)
  }
  return { abs, targetReal }
}

export const safeRmSync = (target) => {
  assertUnprivilegedForDelete()
  const { abs, targetReal } = assertSafeSandboxTarget(target)
  const lst = lstatIfExists(abs)
  if (!lst) return
  if (lst.isSymbolicLink()) {
    unlinkLinkOnly(abs)
    return
  }
  if (!lst.isDirectory()) {
    unlinkSync(targetReal)
    return
  }
  const stack = [targetReal]
  while (stack.length) {
    const dir = stack.pop()
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, ent.name)
      if (ent.isSymbolicLink()) unlinkLinkOnly(child)
      else if (ent.isDirectory()) stack.push(child)
    }
  }
  if (!lstatIfExists(targetReal)) return
  if (!isStrictlyInside(realpathSync.native(tmpdir()), realpathSync.native(targetReal))) {
    throw new Error(`Delete target moved outside sandbox: ${targetReal}`)
  }
  rmSync(targetReal, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
