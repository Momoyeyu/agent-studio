import { createRequire } from 'node:module'
import type { SerializeAddon as XtermSerializeAddon } from '@xterm/addon-serialize'
import type {
  Terminal as HeadlessTerminal,
  ITerminalAddon as HeadlessTerminalAddon,
} from '@xterm/headless'
import { isKernelAnsweredTerminalReply } from '../shared/terminal.ts'
import type { TerminalKittyState } from '../shared/types.ts'
import {
  ACTIVE_CHECK_BG_INTERVAL_MS,
  ACTIVE_CHECK_INTERVAL_MS,
  clearTimer,
  HEADLESS_SCROLLBACK,
  isCurrentLiveNode,
  type LiveNode,
  type LiveNodeLookup,
} from './pty-types.ts'

const require = createRequire(import.meta.url)
const { Terminal: HeadlessTerminalCtor } =
  require('@xterm/headless') as typeof import('@xterm/headless')
const { SerializeAddon: SerializeAddonCtor } =
  require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize')

const HEADLESS_BG_BATCH_MS = 60
const HEADLESS_BG_IMMEDIATE_CHARS = 32 * 1024
const TERMINAL_ECHO_IMMEDIATE_MS = 150
const SNAPSHOT_FLUSH_TIMEOUT_MS = 2000
const KITTY_STACK_LIMIT = 16

const firstParamNumber = (value: number | number[] | undefined, fallback: number): number => {
  if (Array.isArray(value)) return value[0] ?? fallback
  return value ?? fallback
}

export interface SerializedLiveScreen {
  ok: boolean
  data: string
  cols: number
  rows: number
  kittyFlags: number
  kittyState: TerminalKittyState
}

export class HeadlessScreenManager {
  private hasFocusSubscriber = false
  private focusedNodeIds = new Set<string>()

  constructor(
    private readonly live: LiveNodeLookup,
    private readonly getBufferText: (entry: LiveNode) => string,
    private readonly stripQueries: (text: string) => string
  ) {}

  create(
    cols: number,
    rows: number
  ): { headless: HeadlessTerminal; serialize: XtermSerializeAddon } {
    const headless = new HeadlessTerminalCtor({
      cols,
      rows,
      scrollback: HEADLESS_SCROLLBACK,
      allowProposedApi: true,
      vtExtensions: {
        kittyKeyboard: true,
      },
    })
    const serialize = new SerializeAddonCtor()
    headless.loadAddon(serialize as unknown as HeadlessTerminalAddon)
    return { headless, serialize }
  }

  attach(liveNode: LiveNode): void {
    const { headless } = liveNode
    // Answer identity/keyboard/cursor queries (Kitty CSI ? u, XTVERSION, DA, CPR) directly
    // from the kernel's headless terminal so background or not-yet-hydrated nodes negotiate
    // extended keys within the CLI's startup probe window. OSC theme queries stay with the renderer.
    headless.onData((reply) => {
      if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return
      if (!isKernelAnsweredTerminalReply(reply)) return
      try {
        liveNode.proc.write(reply)
      } catch {
        // Process may have exited between liveness check and reply.
      }
    })
    this.trackDecModes(liveNode)
    this.trackKittyKeyboard(liveNode)
    const resetAll = () => {
      liveNode.sgrMouse = false
      liveNode.sgrPixelsMouse = false
      liveNode.cursorVisible = true
      this.resetKittyKeyboard(liveNode)
      return false
    }
    headless.parser.registerCsiHandler({ intermediates: '!', final: 'p' }, resetAll)
    headless.parser.registerEscHandler({ final: 'c' }, resetAll)
  }

  private trackDecModes(liveNode: LiveNode): void {
    const { headless } = liveNode
    // Track DEC private modes that @xterm/addon-serialize@0.14 does not serialize yet.
    headless.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      for (const p of params) {
        if (p === 1006) liveNode.sgrMouse = true
        else if (p === 1016) liveNode.sgrPixelsMouse = true
        else if (p === 25) liveNode.cursorVisible = true
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type !== 'alternate'
        ) {
          liveNode.kittyMainFlags = liveNode.kittyFlags
          liveNode.kittyFlags = liveNode.kittyAltFlags
        }
      }
      return false
    })
    headless.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      for (const p of params) {
        if (p === 1006) liveNode.sgrMouse = false
        else if (p === 1016) liveNode.sgrPixelsMouse = false
        else if (p === 25) liveNode.cursorVisible = false
        else if (
          (p === 47 || p === 1047 || p === 1049) &&
          headless.buffer.active.type === 'alternate'
        ) {
          liveNode.kittyAltFlags = liveNode.kittyFlags
          liveNode.kittyFlags = liveNode.kittyMainFlags
        }
      }
      return false
    })
  }

  private trackKittyKeyboard(liveNode: LiveNode): void {
    const { parser } = liveNode.headless
    const activeStack = () =>
      liveNode.headless.buffer.active.type === 'alternate'
        ? liveNode.kittyStackAlt
        : liveNode.kittyStackMain
    parser.registerCsiHandler({ prefix: '>', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const stack = activeStack()
      if (stack.length >= KITTY_STACK_LIMIT) stack.shift()
      stack.push(liveNode.kittyFlags)
      liveNode.kittyFlags = flags
      return false
    })
    parser.registerCsiHandler({ prefix: '<', final: 'u' }, (params) => {
      const count = Math.max(1, firstParamNumber(params[0], 1) || 1)
      const stack = activeStack()
      for (let i = 0; i < count; i += 1) {
        if (stack.length === 0) {
          liveNode.kittyFlags = 0
          break
        }
        liveNode.kittyFlags = stack.pop() ?? 0
      }
      return false
    })
    parser.registerCsiHandler({ prefix: '=', final: 'u' }, (params) => {
      const flags = firstParamNumber(params[0], 0) || 0
      const mode = params.length > 1 ? firstParamNumber(params[1], 1) || 1 : 1
      if (mode === 1) liveNode.kittyFlags = flags
      else if (mode === 2) liveNode.kittyFlags |= flags
      else if (mode === 3) liveNode.kittyFlags &= ~flags
      return false
    })
  }

  private resetKittyKeyboard(liveNode: LiveNode): void {
    liveNode.kittyFlags = 0
    liveNode.kittyMainFlags = 0
    liveNode.kittyAltFlags = 0
    liveNode.kittyStackMain.length = 0
    liveNode.kittyStackAlt.length = 0
  }

  currentKittyFlags(liveNode: LiveNode): number {
    return liveNode.kittyFlags & 0x1f
  }

  snapshotKittyState(liveNode: LiveNode): TerminalKittyState {
    const altActive =
      isCurrentLiveNode(this.live, liveNode) && liveNode.headless.buffer.active.type === 'alternate'
    return {
      main_flags: (altActive ? liveNode.kittyMainFlags : liveNode.kittyFlags) & 0x1f,
      main_stack: [...liveNode.kittyStackMain],
      alt_flags: (altActive ? liveNode.kittyFlags : liveNode.kittyAltFlags) & 0x1f,
      alt_stack: [...liveNode.kittyStackAlt],
      alt_active: altActive,
    }
  }

  setFocusedNodes(ids: ReadonlySet<string>): void {
    this.hasFocusSubscriber = true
    this.focusedNodeIds = new Set(ids)
    for (const id of this.focusedNodeIds) {
      const liveNode = this.live.get(id)
      if (liveNode) this.flushWrite(liveNode)
    }
  }

  clearFocusedNode(): void {
    this.hasFocusSubscriber = false
    this.focusedNodeIds.clear()
    for (const liveNode of this.live.values()) this.flushWrite(liveNode)
  }

  private isBackgroundNode(liveNode: LiveNode): boolean {
    if (!this.hasFocusSubscriber || this.focusedNodeIds.has(liveNode.nodeId)) return false
    return Date.now() - liveNode.lastUserKeyAt >= TERMINAL_ECHO_IMMEDIATE_MS
  }

  isFocusedNode(nodeId: string): boolean {
    return !this.hasFocusSubscriber || this.focusedNodeIds.has(nodeId)
  }

  activeCheckIntervalFor(nodeId: string): number {
    return this.hasFocusSubscriber && !this.focusedNodeIds.has(nodeId)
      ? ACTIVE_CHECK_BG_INTERVAL_MS
      : ACTIVE_CHECK_INTERVAL_MS
  }

  queueWrite(liveNode: LiveNode, data: string): void {
    if (!data) return
    if (!this.isBackgroundNode(liveNode)) {
      if (liveNode.headlessChunks.length > 0) {
        liveNode.headlessChunks.push(data)
        this.flushWrite(liveNode)
      } else {
        this.writeHeadless(liveNode, data)
      }
      return
    }
    liveNode.headlessChunks.push(data)
    liveNode.headlessChars += data.length
    if (liveNode.headlessChars >= HEADLESS_BG_IMMEDIATE_CHARS) {
      this.flushWrite(liveNode)
      return
    }
    if (!liveNode.headlessTimer) {
      liveNode.headlessTimer = setTimeout(() => {
        liveNode.headlessTimer = null
        if (!isCurrentLiveNode(this.live, liveNode)) return
        this.flushWrite(liveNode)
      }, HEADLESS_BG_BATCH_MS)
      liveNode.headlessTimer.unref?.()
    }
  }

  flushWrite(liveNode: LiveNode): void {
    clearTimer(liveNode, 'headlessTimer')
    if (liveNode.headlessChunks.length === 0) return
    const data =
      liveNode.headlessChunks.length === 1
        ? (liveNode.headlessChunks[0] ?? '')
        : liveNode.headlessChunks.join('')
    liveNode.headlessChunks = []
    liveNode.headlessChars = 0
    this.writeHeadless(liveNode, data)
  }

  private writeHeadless(liveNode: LiveNode, data: string): void {
    if (liveNode.disposed) return
    liveNode.headlessWritesPending += 1
    const done = () => {
      liveNode.headlessWritesPending -= 1
    }
    try {
      liveNode.headless.write(data, done)
    } catch {
      done()
    }
  }

  // Resolves false only when the parse barrier timed out (screen may lag the flushed bytes).
  async syncInputScreen(liveNode: LiveNode): Promise<boolean> {
    if (!isCurrentLiveNode(this.live, liveNode) || liveNode.userStopped) return true
    this.flushWrite(liveNode)
    return liveNode.headlessWritesPending > 0 ? this.waitForBarrier(liveNode, 500) : true
  }

  waitForBarrier(liveNode: LiveNode, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(ok)
      }
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      try {
        liveNode.headless.write('', () => finish(true))
      } catch {
        finish(false)
      }
    })
  }

  serializeSnapshot(liveNode: LiveNode): Promise<SerializedLiveScreen> {
    const fallback = (): SerializedLiveScreen => ({
      ok: isCurrentLiveNode(this.live, liveNode),
      data: this.stripQueries(this.getBufferText(liveNode)),
      cols: liveNode.cols,
      rows: liveNode.rows,
      kittyFlags: this.currentKittyFlags(liveNode),
      kittyState: this.snapshotKittyState(liveNode),
    })
    return new Promise<SerializedLiveScreen>((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | null = null
      const finish = (result: SerializedLiveScreen) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        liveNode.pendingSnapshots.delete(onTeardown)
        resolve(result)
      }
      const onTeardown = () => finish({ ...fallback(), ok: false, data: '', kittyFlags: 0 })
      liveNode.pendingSnapshots.add(onTeardown)
      timer = setTimeout(() => finish(fallback()), SNAPSHOT_FLUSH_TIMEOUT_MS)
      timer.unref()
      try {
        liveNode.headless.write('', () => {
          if (!isCurrentLiveNode(this.live, liveNode)) {
            onTeardown()
            return
          }
          finish({
            ok: true,
            data: this.serializeScreenWithModes(liveNode),
            cols: liveNode.headless.cols,
            rows: liveNode.headless.rows,
            kittyFlags: this.currentKittyFlags(liveNode),
            kittyState: this.snapshotKittyState(liveNode),
          })
        })
      } catch {
        finish(fallback())
      }
    })
  }

  private serializeScreenWithModes(liveNode: LiveNode): string {
    let text = liveNode.serialize.serialize({
      scrollback: HEADLESS_SCROLLBACK,
      excludeModes: false,
    })
    if (liveNode.headless.modes.mouseTrackingMode !== 'none') {
      if (liveNode.sgrMouse) text += '\u001b[?1006h'
      if (liveNode.sgrPixelsMouse) text += '\u001b[?1016h'
    }
    if (!liveNode.cursorVisible) text += '\u001b[?25l'
    const kittyFlags = this.currentKittyFlags(liveNode)
    if (kittyFlags > 0) text += `\u001b[=${kittyFlags};1u`
    return text
  }

  resize(liveNode: LiveNode, cols: number, rows: number): void {
    this.flushWrite(liveNode)
    try {
      liveNode.headless.resize(cols, rows)
    } catch {
      // Headless terminal may already be disposing.
    }
  }

  dispose(liveNode: LiveNode): void {
    for (const release of [...liveNode.pendingSnapshots]) {
      try {
        release()
      } catch {
        // Ignore snapshot release errors during teardown.
      }
    }
    liveNode.pendingSnapshots.clear()
    if (liveNode.disposed) return
    liveNode.disposed = true
    try {
      liveNode.serialize.dispose()
    } catch {
      // Ignore already-disposed addon.
    }
    try {
      liveNode.headless.dispose()
    } catch {
      // Ignore already-disposed headless terminal.
    }
  }
}
