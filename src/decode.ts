import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import { placeOf } from './ids.js'
import type { MediaStore } from './media.js'
import type {
  EventCallbackBody,
  FileContent,
  FromUser,
  ImageContent,
  MixedMsgItem,
  MsgCallbackBody,
  QuoteContent,
  VideoContent,
  VoiceContent,
  WecomReferrer,
  WsCallbackFrame,
} from './types.js'

export interface DecodeContext {
  selfId: string
  /** 可选：已知机器人显示名，用于精确识别群内 @机器人 */
  botName?: string
  /** 下载并 AES-256-CBC 解密入站媒体；未提供时降级为占位文本 */
  media?: MediaStore
}

/** 尚未填充 sn / self_id / platform / login 的事件负载 */
export type EventData = Partial<NeutralEvent> & { type: string }

export function decodeUser(from?: FromUser): NeutralUser {
  const id = from?.userid ?? ''
  const name = from?.name || id
  return { id, name, nick: name, is_bot: false }
}

export function timestampOf(createTime?: number): number {
  if (typeof createTime !== 'number' || !Number.isFinite(createTime) || createTime <= 0) return Date.now()
  return createTime > 1e12 ? createTime : createTime * 1000
}

/**
 * 解析文本中的 `@机器人` 提及：
 * - 兼容企业微信群聊常见的 `\u2005`（四分之一全角空格）与普通空格分隔符。
 * - 将指向当前机器人的 `@xxx` 转为 `<at id="<selfId>" name="..."/>`，供宿主 `Session.stripped` 正确识别指令。
 */
export function decodeText(
  content: string | undefined,
  ctx: DecodeContext,
  options: { isGroup?: boolean; leadingOnly?: boolean } = {},
): h[] {
  if (!content) return []

  // 若显式匹配 @selfId 或 @botName，无论在单聊还是群聊中都转为 <at id="selfId"/>
  const targets = [ctx.selfId, ctx.botName].filter((s): s is string => !!s && s.length > 0)
  if (targets.length) {
    const escaped = targets.map(escapeRegex).join('|')
    const explicit = new RegExp(`@(${escaped})(?=[\\s\\u2005]|$)`, 'g')
    if (explicit.test(content)) {
      explicit.lastIndex = 0
      const out: h[] = []
      let last = 0
      for (const match of content.matchAll(explicit)) {
        const index = match.index!
        if (index > last) out.push(h.text(content.slice(last, index)))
        out.push(h('at', { id: ctx.selfId, name: match[1] }))
        last = index + match[0].length
        // 将企微特有的 \u2005 归一为普通空格，方便 Session.stripped 剥离
        if (content[last] === '\u2005') {
          out.push(h.text(' '))
          last++
        }
      }
      if (last < content.length) out.push(h.text(content.slice(last)))
      return out
    }
  }

  // 企微智能机器人在群聊中由 @机器人 触发且回调不带机器人昵称：
  // 将开头形如 `@机器人名 ` / `@机器人名\u2005` 的提及视为 @本机器人
  if (options.isGroup && options.leadingOnly !== false) {
    const leading = /^@([^\s\u2005@]+)([\s\u2005]+|$)/.exec(content)
    if (leading) {
      const mentionName = leading[1]
      const rest = content.slice(leading[0].length)
      const out: h[] = [h('at', { id: ctx.selfId, name: mentionName })]
      if (rest) out.push(h.text(' ' + rest))
      return out
    }
  }

  return [h.text(content)]
}

async function decodeImage(image: ImageContent | undefined, ctx: DecodeContext): Promise<h> {
  if (!image?.url) return h.text('[图片]')
  const src = await ctx.media?.url({ url: image.url, aeskey: image.aeskey, defaultExt: '.png' })
  if (!src) return h.text('[图片]')
  return h('img', { src })
}

async function decodeFile(file: FileContent | undefined, ctx: DecodeContext): Promise<h> {
  const label = file?.filename ? `[文件 ${file.filename}]` : '[文件]'
  if (!file?.url) return h.text(label)
  const src = await ctx.media?.url({
    url: file.url,
    aeskey: file.aeskey,
    filename: file.filename,
    filesize: file.filesize,
  })
  if (!src) return h.text(label)
  return h('file', { src, ...(file.filename ? { title: file.filename } : {}) })
}

async function decodeVoice(voice: VoiceContent | undefined, ctx: DecodeContext): Promise<h[]> {
  const elements: h[] = []
  if (voice?.url) {
    const src = await ctx.media?.url({ url: voice.url, aeskey: voice.aeskey, defaultExt: '.amr' })
    elements.push(src ? h('audio', { src }) : h.text('[语音]'))
    if (voice.content) elements.push(h.text(voice.content))
    return elements
  }
  if (voice?.content) {
    elements.push(h.text(voice.content))
    return elements
  }
  return [h.text('[语音]')]
}

async function decodeVideo(video: VideoContent | undefined, ctx: DecodeContext): Promise<h> {
  const label = video?.filename ? `[视频 ${video.filename}]` : '[视频]'
  if (!video?.url) return h.text(label)
  const src = await ctx.media?.url({
    url: video.url,
    aeskey: video.aeskey,
    filename: video.filename,
    filesize: video.filesize,
    defaultExt: '.mp4',
  })
  if (!src) return h.text(label)
  return h('video', { src, ...(video.filename ? { title: video.filename } : {}) })
}

async function decodeMixedItem(item: MixedMsgItem, ctx: DecodeContext, isGroup: boolean, isFirst: boolean): Promise<h[]> {
  switch (item.msgtype) {
    case 'text':
      return decodeText(item.text?.content, ctx, { isGroup, leadingOnly: isFirst })
    case 'image':
      return [await decodeImage(item.image, ctx)]
    case 'file':
      return [await decodeFile(item.file, ctx)]
    case 'voice':
      return decodeVoice(item.voice, ctx)
    case 'video':
      return [await decodeVideo(item.video, ctx)]
    default:
      return [h.text(`[${item.msgtype || '消息'}]`)]
  }
}

async function decodeBodyElements(
  body: Pick<MsgCallbackBody, 'msgtype' | 'text' | 'image' | 'file' | 'voice' | 'video' | 'mixed'>,
  ctx: DecodeContext,
  isGroup: boolean,
): Promise<h[]> {
  switch (body.msgtype) {
    case 'text':
      return decodeText(body.text?.content, ctx, { isGroup })
    case 'image':
      return [await decodeImage(body.image, ctx)]
    case 'file':
      return [await decodeFile(body.file, ctx)]
    case 'voice':
      return decodeVoice(body.voice, ctx)
    case 'video':
      return [await decodeVideo(body.video, ctx)]
    case 'mixed': {
      const items = body.mixed?.msg_item ?? []
      const out: h[] = []
      for (let i = 0; i < items.length; i++) {
        out.push(...await decodeMixedItem(items[i], ctx, isGroup, i === 0))
      }
      return out
    }
    default:
      return [h.text(`[${body.msgtype || '未知消息'}]`)]
  }
}

/** 将被引用消息转为资源对象（不重复下载大文件，仅保留文字与占位） */
async function decodeQuoteResource(quote: QuoteContent, ctx: DecodeContext): Promise<NeutralResource> {
  const elements = await decodeBodyElements(quote, { ...ctx, media: undefined }, false)
  return {
    ...(quote.msgid ? { id: quote.msgid } : {}),
    content: elements.join(''),
  }
}

/** 解码 `aibot_msg_callback` 为 Satori `message-created` 事件，`<quote>` 始终位于首位 */
export async function decodeMsgCallback(
  frame: WsCallbackFrame<MsgCallbackBody>,
  ctx: DecodeContext,
): Promise<EventData> {
  const { body, headers } = frame
  const isGroup = body.chattype === 'group' && !!body.chatid
  const where = placeOf(body)
  const user = decodeUser(body.from)
  const timestamp = timestampOf(body.create_time)

  const elements: h[] = []
  let quoteResource: NeutralResource | undefined
  if (body.quote) {
    quoteResource = await decodeQuoteResource(body.quote, ctx)
    elements.push(h('quote', body.quote.msgid ? { id: body.quote.msgid } : {}, quoteResource.content))
  }
  elements.push(...await decodeBodyElements(body, ctx, isGroup))

  const referrer: WecomReferrer = {
    req_id: headers.req_id,
    msgid: body.msgid,
    chattype: body.chattype,
    chatid: body.chatid,
    userid: body.from?.userid,
    ...(body.response_url ? { response_url: body.response_url } : {}),
  }

  return {
    type: 'message-created',
    ...where,
    user,
    ...(where.guild ? { member: { user, nick: user.nick } } : {}),
    message: {
      id: body.msgid || headers.req_id,
      content: elements.join(''),
      created_at: timestamp,
      ...(quoteResource ? { quote: quoteResource } : {}),
    },
    referrer,
    timestamp,
  }
}

/** 解码 `aibot_event_callback` 中的模板卡片按钮点击事件为 `interaction/button` */
export function decodeCardEvent(frame: WsCallbackFrame<EventCallbackBody>): EventData | undefined {
  const { body, headers } = frame
  if (body.event?.eventtype !== 'template_card_event') return undefined
  const cardEvent = body.event.template_card_event
  if (!cardEvent) return undefined

  const where = placeOf(body)
  const user = decodeUser(body.from)
  const timestamp = timestampOf(body.create_time)

  const extra: Record<string, unknown> = {}
  if (cardEvent.card_type) extra.card_type = cardEvent.card_type
  if (cardEvent.task_id) extra.task_id = cardEvent.task_id
  if (cardEvent.response_code) extra.response_code = cardEvent.response_code
  if (cardEvent.selected_items) extra.selected_items = cardEvent.selected_items

  const referrer: WecomReferrer = {
    req_id: headers.req_id,
    msgid: body.msgid,
    chattype: body.chattype,
    chatid: body.chatid,
    userid: body.from?.userid,
    ...(body.response_url ? { response_url: body.response_url } : {}),
    eventtype: 'template_card_event',
    task_id: cardEvent.task_id,
    response_code: cardEvent.response_code,
  }

  return {
    type: 'interaction/button',
    ...where,
    user,
    ...(where.guild ? { member: { user, nick: user.nick } } : {}),
    button: {
      id: cardEvent.event_key ?? '',
      ...(Object.keys(extra).length ? { data: JSON.stringify(extra) } : {}),
    },
    message: {
      id: body.msgid || cardEvent.task_id || headers.req_id,
    },
    referrer,
    timestamp,
  }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
