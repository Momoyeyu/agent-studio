/**
 * Serializes session switches (context handoff or one-step return) per node, so neither can act on
 * a launch the other is replacing. Keyed by the owning database: separate kernels never share it.
 */
const lockedByOwner = new WeakMap<object, Set<string>>()

const lockedFor = (owner: object): Set<string> => {
  let locked = lockedByOwner.get(owner)
  if (!locked) {
    locked = new Set()
    lockedByOwner.set(owner, locked)
  }
  return locked
}

export const isNodeSwitchLocked = (owner: object, nodeId: string): boolean =>
  lockedFor(owner).has(nodeId)

/** Returns a one-shot release, or `null` while another switch holds the node. */
export const tryLockNodeSwitch = (owner: object, nodeId: string): (() => void) | null => {
  const locked = lockedFor(owner)
  if (locked.has(nodeId)) return null
  locked.add(nodeId)
  let released = false
  return () => {
    if (released) return
    released = true
    locked.delete(nodeId)
  }
}
