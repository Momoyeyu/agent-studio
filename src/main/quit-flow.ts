import { app, type BaseWindow, dialog } from 'electron'
import { isQuitBehavior, type QuitBehavior } from '../shared/daemon.ts'
import type { RecoverySettings } from '../shared/types.ts'
import type { KernelClient } from './kernel-client.ts'

type QuitChoice = 'keep_running' | 'stop_all' | 'cancel'

export const promptQuitBehavior = async (
  win: BaseWindow | null
): Promise<{ choice: QuitChoice; remember: boolean }> => {
  const options: Electron.MessageBoxOptions = {
    type: 'question',
    title: '退出 Agent Studio',
    message: '退出 Agent Studio',
    detail: '保留后台运行重开秒连（会继续占用内存）；退出并停止全部会保存会话并停止所有 Agent。',
    buttons: ['保留 Agent 后台运行', '退出并停止全部', '取消'],
    defaultId: 0,
    cancelId: 2,
    checkboxLabel: '记住我的选择（可在设置中修改）',
    checkboxChecked: false,
  }
  const { response, checkboxChecked } = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  const choices: QuitChoice[] = ['keep_running', 'stop_all', 'cancel']
  return { choice: choices[response] ?? 'cancel', remember: checkboxChecked }
}

export const confirmStopAllBackgroundAgents = async (win: BaseWindow | null): Promise<boolean> => {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '停止全部后台 Agent',
    message: '停止全部后台 Agent？',
    detail: '将保存会话并优雅停止当前所有运行中的 Agent。',
    buttons: ['停止全部', '取消'],
    defaultId: 1,
    cancelId: 1,
  }
  const { response } = win
    ? await dialog.showMessageBox(win, options)
    : await dialog.showMessageBox(options)
  return response === 0
}

export const installQuitFlow = (input: {
  getKernel: () => KernelClient | null
  getWindow: () => BaseWindow | null
}): void => {
  let quitting = false

  app.on('before-quit', (event) => {
    const kernel = input.getKernel()
    if (quitting || !kernel) return
    event.preventDefault()
    quitting = true

    let forceQuitTimer: ReturnType<typeof setTimeout> | null = null
    const clearForceQuit = () => {
      if (forceQuitTimer) clearTimeout(forceQuitTimer)
      forceQuitTimer = null
    }
    const armForceQuit = () => {
      clearForceQuit()
      forceQuitTimer = setTimeout(() => app.exit(0), 11000)
      forceQuitTimer.unref()
    }

    const run = async () => {
      try {
        armForceQuit()
        const settings = await kernel.call<RecoverySettings>('settings.get').catch(() => null)
        let behavior: QuitBehavior = isQuitBehavior(settings?.quit_behavior)
          ? settings.quit_behavior
          : 'ask'
        if (behavior === 'ask') {
          // Do not force-exit while the user is still reading the confirmation dialog.
          clearForceQuit()
          const { choice, remember } = await promptQuitBehavior(input.getWindow())
          if (choice === 'cancel') {
            quitting = false
            return
          }
          behavior = choice
          if (remember) {
            await kernel.call('settings.update', { quit_behavior: behavior }).catch(() => undefined)
          }
        }
        armForceQuit()
        if (behavior === 'keep_running') {
          await kernel.detach()
        } else {
          await kernel.stop()
        }
      } finally {
        clearForceQuit()
        if (quitting) app.exit(0)
      }
    }
    void run()
  })
}
