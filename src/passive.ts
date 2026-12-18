import { generateReqId } from './ws.js'

/** 入站 req_id 在频道缓存中的有效期（5 分钟，预留网络裕量） */
export const REQ_ID_TTL_MS = 5 * 60 * 1000
/** 流式回复超过该时间无新分片时自动以 finish: true 结束 */
export const STREAM_IDLE_MS = 10_000

const MAX_PER_CHANNEL = 20
const MAX_BY_MSGID = 500

export interface ReplySlot {
  reqId: string
  channelId: string
  msgid?: string
  at: number
  consumed: boolean
}

export interface StreamSession {
  key: string
  channelId: string
  /** 若有 reqId 则走 `aibot_respond_msg` 流式更新；否则攒齐后走 `aibot_send_msg` */
  reqId?: string
  streamId: string
  content: string
  timer?: ReturnType<typeof setTimeout>
}

/**
 * 追踪每个会话近期收到的 `req_id` 与进行中的流式回复状态：
 * - 普通消息回复优先使用 `options.referrer.req_id`，其次回退到该会话近期未消费的 `req_id`（走 `aibot_respond_msg`），
 *   无可用 `req_id` 时退回 `aibot_send_msg` 主动推送。
 * - 流式回复 (`<markdown stream>` / `<markdown stream="end">`) 在同一 `req_id` + `stream.id` 上累加全量内容，
 *   并在结束或空闲超时后自动 `finish: true`。
 */
export class ReplyTracker {
  private byChannel = new Map<string, ReplySlot[]>()
  private byReqId = new Map<string, ReplySlot>()
  private byMsgId = new Map<string, string>()
  private streams = new Map<string, StreamSession>()

  constructor(private readonly now: () => number = Date.now) {}

  remember(channelId: string, reqId: string, msgid?: string, at = this.now()): void {
    if (!reqId) return
    this.sweep()
    const existing = this.byReqId.get(reqId)
    if (existing) return
    const slot: ReplySlot = { reqId, channelId, msgid, at, consumed: false }
    const list = this.byChannel.get(channelId) ?? []
    list.push(slot)
    while (list.length > MAX_PER_CHANNEL) {
      const dropped = list.shift()!
      this.byReqId.delete(dropped.reqId)
    }
    this.byChannel.set(channelId, list)
    this.byReqId.set(reqId, slot)
    if (msgid) {
      this.byMsgId.delete(msgid)
      this.byMsgId.set(msgid, reqId)
      while (this.byMsgId.size > MAX_BY_MSGID) {
        this.byMsgId.delete(this.byMsgId.keys().next().value!)
      }
    }
  }

  /** 根据显式 `req_id`、引用的 `msgid` 或该会话最新未消费记录选择一个可用的 `req_id` */
  pick(channelId: string, options?: { reqId?: string; quoteId?: string; allowOpenStream?: boolean }): string | undefined {
    const now = this.now()
    const preferred = options?.reqId || (options?.quoteId ? this.byMsgId.get(options.quoteId) : undefined)
    if (preferred) {
      const slot = this.byReqId.get(preferred)
      if (slot && slot.channelId === channelId && this.isFresh(slot, now)) {
        if (!slot.consumed || (options?.allowOpenStream && this.streams.has(preferred))) return slot.reqId
      }
      // 允许显式传入尚未记录但由调用方持有的 req_id（例如自定义 referrer）
      if (options?.reqId && !slot) return options.reqId
    }

    const list = this.byChannel.get(channelId)
    if (!list?.length) return undefined

    if (options?.allowOpenStream) {
      for (let i = list.length - 1; i >= 0; i--) {
        const slot = list[i]
        if (this.isFresh(slot, now) && this.streams.has(slot.reqId)) return slot.reqId
      }
    }

    for (let i = list.length - 1; i >= 0; i--) {
      const slot = list[i]
      if (!slot.consumed && this.isFresh(slot, now)) return slot.reqId
    }
    return undefined
  }

  consume(reqId: string | undefined): void {
    if (!reqId) return
    const slot = this.byReqId.get(reqId)
    if (slot) slot.consumed = true
  }

  /** 查找当前打开的流式会话（按 reqId 或 channelId） */
  getStream(channelId: string, reqId?: string): StreamSession | undefined {
    if (reqId) {
      const byReq = this.streams.get(reqId)
      if (byReq) return byReq
    }
    for (const session of this.streams.values()) {
      if (session.channelId === channelId) return session
    }
    return undefined
  }

  /** 打开或追加一段流式内容（企业微信 `stream.content` 要求每次发送累计全量内容） */
  appendStream(channelId: string, chunk: string, reqId?: string): StreamSession {
    const existing = this.getStream(channelId, reqId)
    if (existing) {
      existing.content += chunk
      return existing
    }
    const key = reqId ?? `proactive:${channelId}`
    const session: StreamSession = {
      key,
      channelId,
      reqId,
      streamId: generateReqId('stream'),
      content: chunk,
    }
    this.streams.set(key, session)
    return session
  }

  armStreamTimer(session: StreamSession, onIdle: () => void, idleMs = STREAM_IDLE_MS): void {
    if (session.timer) clearTimeout(session.timer)
    session.timer = setTimeout(() => {
      session.timer = undefined
      if (this.streams.get(session.key) === session) onIdle()
    }, idleMs)
    session.timer.unref?.()
  }

  closeStream(key: string): StreamSession | undefined {
    const session = this.streams.get(key)
    if (!session) return undefined
    if (session.timer) clearTimeout(session.timer)
    session.timer = undefined
    this.streams.delete(key)
    if (session.reqId) this.consume(session.reqId)
    return session
  }

  dispose(): void {
    for (const session of this.streams.values()) {
      if (session.timer) clearTimeout(session.timer)
    }
    this.streams.clear()
    this.byChannel.clear()
    this.byReqId.clear()
    this.byMsgId.clear()
  }

  private isFresh(slot: ReplySlot, now: number): boolean {
    return now - slot.at < REQ_ID_TTL_MS
  }

  private sweep(): void {
    const now = this.now()
    for (const [channelId, list] of this.byChannel) {
      const kept = list.filter(slot => this.isFresh(slot, now) || this.streams.has(slot.reqId))
      for (const slot of list) {
        if (!kept.includes(slot)) this.byReqId.delete(slot.reqId)
      }
      if (kept.length) this.byChannel.set(channelId, kept)
      else this.byChannel.delete(channelId)
    }
  }
}

export function extractReferrerReqId(referrer: unknown): string | undefined {
  if (!referrer || typeof referrer !== 'object') return undefined
  const record = referrer as Record<string, unknown>
  if (typeof record.req_id === 'string' && record.req_id.trim()) return record.req_id.trim()
  if (typeof record.reqId === 'string' && record.reqId.trim()) return record.reqId.trim()
  return undefined
}
