import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, NeutralEvent, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import { CommandButtons } from './buttons.js'
import { decodeCardEvent, decodeMsgCallback, type DecodeContext, type EventData } from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { CHANNEL_DIRECT, parseChannel, privateChannel } from './ids.js'
import type { MediaStore } from './media.js'
import { extractReferrerReqId, ReplyTracker } from './passive.js'
import {
  WsCmd,
  type EventCallbackBody,
  type MediaType,
  type MsgCallbackBody,
  type RespondMsgBody,
  type RespondUpdateBody,
  type RespondWelcomeBody,
  type SendChatType,
  type SendMsgBody,
  type StreamMsgItem,
  type TemplateCard,
  type UploadFinishResult,
  type WsCallbackFrame,
  type WsResponseFrame,
} from './types.js'
import { generateReqId, type WecomClient } from './ws.js'

/** Satori Status（SDK 仅导出为类型） */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/**
 * `bot.internal`: 暴露企业微信智能机器人底层长连接能力，支持直接流式回复、卡片发送/更新、欢迎语、媒体分片上传及任意协议指令调用。
 */
export interface WecomInternal {
  [method: string]: (...args: any[]) => Promise<any>
  call<T = any>(cmd: string, body?: Record<string, unknown>, reqId?: string): Promise<WsResponseFrame<T>>
  respondMsg(reqId: string, body: RespondMsgBody): Promise<WsResponseFrame>
  respondStream(
    reqId: string,
    streamId: string,
    content: string,
    finish?: boolean,
    options?: { msg_item?: StreamMsgItem[]; feedback?: { id: string } },
  ): Promise<WsResponseFrame>
  respondWelcome(reqId: string, body: RespondWelcomeBody): Promise<WsResponseFrame>
  updateCard(reqId: string, templateCard: TemplateCard, userids?: string[]): Promise<WsResponseFrame>
  sendMsg(chatid: string, body: Omit<SendMsgBody, 'chatid' | 'chat_type'>, chatType?: SendChatType): Promise<WsResponseFrame>
  sendCard(
    target: string,
    templateCard: TemplateCard,
    options?: { reqId?: string; chatType?: SendChatType },
  ): Promise<WsResponseFrame>
  uploadMedia(data: Buffer | Uint8Array, options: { type: MediaType; filename: string }): Promise<UploadFinishResult>
}

export interface WecomBotOptions {
  media?: MediaStore
  botName?: string
  streamIdleMs?: number
}

/** 一个企业微信智能机器人实例（按 Bot ID 注册） */
export class WecomBot implements Bot, EncoderHost {
  readonly platform = 'wecom'
  readonly selfId: string
  readonly sid: string
  status: Universal.Status = Status.CONNECT
  readonly features: readonly Feature[] = [
    'guild.plain',
    'message.markdown',
    'message.card',
    'message.button',
    'message.stream',
  ]
  user: NeutralResource
  readonly internal: WecomInternal
  readonly buttons = new CommandButtons()
  readonly replies = new ReplyTracker()
  private sn = 0

  constructor(
    readonly ctx: Context,
    readonly client: WecomClient,
    readonly http: Http,
    botId: string,
    private readonly options: WecomBotOptions = {},
  ) {
    this.selfId = botId
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { id: this.selfId, name: options.botName || this.selfId, is_bot: true }
    this.internal = createInternal(client, this.replies)
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this.selfId,
      botName: this.options.botName,
      media: this.options.media,
    }
  }

  warn(message: string): void {
    this.ctx.logger('wecom').warn(message)
  }

  setStatus(status: Universal.Status): void {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]): Promise<void> {
    for (const data of events) {
      await this.ctx.bots.dispatch(this, this.event(data))
    }
  }

  /** 处理长连接下发的一条服务端回调帧 (`aibot_msg_callback` / `aibot_event_callback` 等) */
  async handle(frame: WsCallbackFrame): Promise<void> {
    const reqId = frame.headers?.req_id || ''
    // 始终先派发原始 internal 事件（_type 为 wecom/<cmd>）
    await this.dispatch([{
      type: 'internal',
      _type: `wecom/${frame.cmd}`,
      _data: frame.body,
      referrer: reqId ? { req_id: reqId } : undefined,
    }])

    if (frame.cmd === WsCmd.MSG_CALLBACK) {
      const msgFrame = frame as WsCallbackFrame<MsgCallbackBody>
      const event = await decodeMsgCallback(msgFrame, this.decodeContext)
      if (event.channel?.id && reqId) {
        this.replies.remember(event.channel.id, reqId, msgFrame.body.msgid)
      }
      await this.dispatch([event])
      return
    }

    if (frame.cmd === WsCmd.EVENT_CALLBACK) {
      const evFrame = frame as WsCallbackFrame<EventCallbackBody>
      const eventType = evFrame.body?.event?.eventtype
      if (eventType === 'disconnected_event') {
        this.warn('另一处连接使用了相同的 Bot ID，当前企业微信长连接已被顶替')
        return
      }
      const cardEvent = decodeCardEvent(evFrame)
      if (!cardEvent) return
      if (cardEvent.channel?.id && reqId) {
        this.replies.remember(cardEvent.channel.id, reqId, evFrame.body.msgid)
      }
      const key = cardEvent.button?.id
      if (this.buttons.isCommand(key)) {
        const commandText = this.buttons.decode(key)
        if (commandText === undefined) return
        // 指令按钮：以点击者身份派发为一条消息事件
        await this.dispatch([{
          type: 'message-created',
          channel: cardEvent.channel,
          guild: cardEvent.guild,
          user: cardEvent.user,
          ...(cardEvent.guild ? { member: { user: cardEvent.user, nick: cardEvent.user?.nick } } : {}),
          message: {
            id: cardEvent.message?.id || reqId || generateReqId('btn'),
            content: h.escape(commandText),
            created_at: cardEvent.timestamp,
          },
          referrer: cardEvent.referrer,
          timestamp: cardEvent.timestamp,
        }])
        return
      }
      await this.dispatch([cardEvent])
    }
  }

  pickReplyReqId(channelId: string, options?: { reqId?: string; quoteId?: string }): string | undefined {
    return this.replies.pick(channelId, options)
  }

  consumeReplyReqId(reqId: string | undefined): void {
    this.replies.consume(reqId)
  }

  /** 发送流式回复分片（支持 `<markdown stream>` 与 `<markdown stream="end">`） */
  async deliverStream(
    channelId: string,
    chunk: string,
    end: boolean,
    options?: { reqId?: string; quoteId?: string },
  ): Promise<NeutralResource> {
    const target = parseChannel(channelId)
    const existing = this.replies.getStream(channelId, options?.reqId)
    const reqId = existing?.reqId ?? this.replies.pick(channelId, {
      reqId: options?.reqId,
      quoteId: options?.quoteId,
      allowOpenStream: true,
    })
    const session = this.replies.appendStream(channelId, chunk, reqId)

    if (session.reqId) {
      await this.client.request(WsCmd.RESPOND_MSG, {
        msgtype: 'stream',
        stream: {
          id: session.streamId,
          finish: end,
          content: session.content,
        },
      }, { reqId: session.reqId })
      if (end) {
        this.replies.closeStream(session.key)
      } else {
        this.replies.armStreamTimer(
          session,
          () => { void this.finishStreamByKey(session.key) },
          this.options.streamIdleMs,
        )
      }
      return {
        id: session.streamId,
        content: session.content,
        channel: { id: channelId, type: target.isDirect ? 1 : 0 },
        user: this.user,
        created_at: Date.now(),
      }
    }

    // 主动流式发送无 req_id：攒齐分片后在结束时以 aibot_send_msg 发送
    if (end) {
      const closed = this.replies.closeStream(session.key)
      const content = closed?.content ?? chunk
      const res = await this.client.request(WsCmd.SEND_MSG, {
        chatid: target.chatid,
        chat_type: target.chatType,
        msgtype: 'markdown',
        markdown: { content },
      })
      const id = (res.body as { msgid?: string } | undefined)?.msgid || session.streamId
      return {
        id,
        content,
        channel: { id: channelId, type: target.isDirect ? 1 : 0 },
        user: this.user,
        created_at: Date.now(),
      }
    }

    this.replies.armStreamTimer(
      session,
      () => { void this.finishStreamByKey(session.key) },
      this.options.streamIdleMs,
    )
    return {
      id: session.streamId,
      content: chunk,
      channel: { id: channelId, type: target.isDirect ? 1 : 0 },
      user: this.user,
      created_at: Date.now(),
    }
  }

  async flushOpenStream(channelId: string, reqId?: string): Promise<void> {
    const existing = this.replies.getStream(channelId, reqId)
    if (existing) await this.finishStreamByKey(existing.key)
  }

  private async finishStreamByKey(key: string): Promise<void> {
    const session = this.replies.closeStream(key)
    if (!session) return
    try {
      if (session.reqId) {
        await this.client.request(WsCmd.RESPOND_MSG, {
          msgtype: 'stream',
          stream: {
            id: session.streamId,
            finish: true,
            content: session.content,
          },
        }, { reqId: session.reqId })
      } else if (session.content) {
        const target = parseChannel(session.channelId)
        await this.client.request(WsCmd.SEND_MSG, {
          chatid: target.chatid,
          chat_type: target.chatType,
          msgtype: 'markdown',
          markdown: { content: session.content },
        })
      }
    } catch (e) {
      this.warn(`自动结束企业微信流式回复失败: ${(e as Error).message}`)
    }
  }

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    const preferredReqId = extractReferrerReqId(options.referrer)
    return new MessageEncoder(this, channelId, preferredReqId).send(outgoing)
  }

  sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    return this.sendMessage(privateChannel(userId), content, options)
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    return { id: privateChannel(userId), type: CHANNEL_DIRECT }
  }

  dispose(): void {
    this.replies.dispose()
  }
}

function createInternal(client: WecomClient, replies: ReplyTracker): WecomInternal {
  return {
    call<T = any>(cmd: string, body?: Record<string, unknown>, reqId?: string) {
      return client.request<T>(cmd, body, reqId ? { reqId } : undefined)
    },
    respondMsg(reqId: string, body: RespondMsgBody) {
      const res = client.request(WsCmd.RESPOND_MSG, body, { reqId })
      const stream = (body as { stream?: { finish?: boolean } }).stream
      if (!stream || stream.finish !== false) replies.consume(reqId)
      return res
    },
    respondStream(
      reqId: string,
      streamId: string,
      content: string,
      finish = false,
      options?: { msg_item?: StreamMsgItem[]; feedback?: { id: string } },
    ) {
      const res = client.request(WsCmd.RESPOND_MSG, {
        msgtype: 'stream',
        stream: {
          id: streamId,
          finish,
          content,
          ...(options?.msg_item ? { msg_item: options.msg_item } : {}),
          ...(options?.feedback ? { feedback: options.feedback } : {}),
        },
      }, { reqId })
      if (finish) replies.consume(reqId)
      return res
    },
    respondWelcome(reqId: string, body: RespondWelcomeBody) {
      replies.consume(reqId)
      return client.request(WsCmd.RESPOND_WELCOME_MSG, body, { reqId })
    },
    updateCard(reqId: string, templateCard: TemplateCard, userids?: string[]) {
      const body: RespondUpdateBody = {
        response_type: 'update_template_card',
        template_card: templateCard,
        ...(userids?.length ? { userids } : {}),
      }
      replies.consume(reqId)
      return client.request(WsCmd.RESPOND_UPDATE_MSG, body, { reqId })
    },
    sendMsg(chatid: string, body: Omit<SendMsgBody, 'chatid' | 'chat_type'>, chatType?: SendChatType) {
      const parsed = parseChannel(chatid)
      return client.request(WsCmd.SEND_MSG, {
        ...body,
        chatid: parsed.chatid,
        chat_type: chatType ?? parsed.chatType,
      })
    },
    sendCard(
      target: string,
      templateCard: TemplateCard,
      options?: { reqId?: string; chatType?: SendChatType },
    ) {
      if (options?.reqId) {
        replies.consume(options.reqId)
        return client.request(WsCmd.RESPOND_MSG, {
          msgtype: 'template_card',
          template_card: templateCard,
        }, { reqId: options.reqId })
      }
      const parsed = parseChannel(target)
      return client.request(WsCmd.SEND_MSG, {
        chatid: parsed.chatid,
        chat_type: options?.chatType ?? parsed.chatType,
        msgtype: 'template_card',
        template_card: templateCard,
      })
    },
    uploadMedia(data: Buffer | Uint8Array, options: { type: MediaType; filename: string }) {
      return client.uploadMedia(data, options)
    },
  }
}
