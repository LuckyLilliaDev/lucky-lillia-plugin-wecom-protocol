import { randomBytes } from 'node:crypto'

/** 企微模板卡片按钮 key 最长 128 字节 */
const INLINE = 'llb:i:'
const KEPT = 'llb:k:'
const LIMIT = 128
const KEEP = 2000

/**
 * 将 Satori 指令按钮编码进企业微信模板卡片的 `event_key`（上限 128 字节）。
 * 点击后在 `template_card_event` 回调中解码还原为触发指令的消息事件。
 */
export class CommandButtons {
  private kept = new Map<string, string>()

  encode(text: string): string {
    const inline = INLINE + text
    if (Buffer.byteLength(inline) <= LIMIT) return inline
    for (const [key, value] of this.kept) if (value === text) return KEPT + key
    const key = randomBytes(9).toString('base64url')
    this.kept.set(key, text)
    if (this.kept.size > KEEP) this.kept.delete(this.kept.keys().next().value!)
    return KEPT + key
  }

  decode(data: string | undefined): string | undefined {
    if (!data) return
    if (data.startsWith(INLINE)) return data.slice(INLINE.length)
    if (data.startsWith(KEPT)) return this.kept.get(data.slice(KEPT.length))
  }

  isCommand(data: string | undefined): boolean {
    return !!data && (data.startsWith(INLINE) || data.startsWith(KEPT))
  }
}
