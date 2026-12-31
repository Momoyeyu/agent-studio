import { WidgetType } from '@codemirror/view'

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'as-composer-bullet'
    el.setAttribute('aria-hidden', 'true')
    el.setAttribute('data-composer-widget', 'bullet')
    el.textContent = '•'
    return el
  }
}

export class TaskCheckboxWidget extends WidgetType {
  constructor(
    readonly checked: boolean,
    readonly markerFrom: number,
    readonly markerTo: number
  ) {
    super()
  }
  override eq(other: TaskCheckboxWidget): boolean {
    return (
      other.checked === this.checked &&
      other.markerFrom === this.markerFrom &&
      other.markerTo === this.markerTo
    )
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.className = 'as-composer-task'
    el.setAttribute('role', 'checkbox')
    el.setAttribute('aria-checked', String(this.checked))
    el.setAttribute('tabindex', '-1')
    el.setAttribute('data-composer-widget', 'task')
    el.dataset.checked = String(this.checked)
    el.dataset.markerFrom = String(this.markerFrom)
    el.dataset.markerTo = String(this.markerTo)
    el.textContent = this.checked ? '✓' : ''
    return el
  }
  // Let CM6 dispatch DOM events from the checkbox to the composer's handlers (mousedown toggle).
  override ignoreEvent(): boolean {
    return false
  }
}

export class HiddenMarkerWidget extends WidgetType {
  constructor(readonly text: string) {
    super()
  }
  override eq(other: HiddenMarkerWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const el = document.createElement('span')
    el.setAttribute('data-md-hidden', 'replace')
    el.setAttribute('data-md-text', this.text)
    el.setAttribute('aria-hidden', 'true')
    el.style.display = 'none'
    return el
  }
  override ignoreEvent(): boolean {
    return true
  }
}

export const bulletWidget = new BulletWidget()

export const toggleTaskEdit = (
  docText: string,
  markerFrom: number,
  markerTo: number
): { from: number; to: number; insert: string } | null => {
  const match = /^\[([ xX])\](\s?)$/.exec(docText.slice(markerFrom, markerTo))
  if (!match) return null
  const nextChar = match[1]?.toLowerCase() === 'x' ? ' ' : 'x'
  const replacement = `[${nextChar}]${match[2] ?? ''}`
  return { from: markerFrom, to: markerTo, insert: replacement }
}
