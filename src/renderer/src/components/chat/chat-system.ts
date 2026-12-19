export interface SystemDelivery {
  sender: string
  body: string
}

const DELIVERY_RE = /^消息投递（([^（）\n]{1,80})）：([\s\S]*)$/

export const parseSystemDelivery = (text: string): SystemDelivery | null => {
  const match = DELIVERY_RE.exec(text.trim())
  if (!match?.[1]) return null
  return { sender: match[1], body: (match[2] ?? '').trim() }
}
