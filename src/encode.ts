import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { Http, NeutralResource } from '@luckylillia-dev/plugin-sdk'
import type { CommandButtons } from './buttons.js'
import { fetchHttpFile } from './media.js'
import { parseChannel } from './ids.js'
import {
  WsCmd,
  type MediaType,
  type RespondMsgBody,
  type SendMsgBody,
  type TemplateCard,
  type TemplateCardButton,
  type TemplateCardJump,
} from './types.js'
import { generateReqId, type WecomClient } from './ws.js'

/** 企微 Markdown 单条上限 4096 字节（UTF-8） */
export const MARKDOWN_BYTE_LIMIT = 4096
const MAX_CARD_BUTTONS = 6
const MAX_CARD_JUMPS = 3

export interface EncoderHost {
  readonly client: WecomClient
  readonly http: Http
  readonly buttons: CommandButtons
  readonly user: NeutralResource
  warn(message: string): void
  pickReplyReqId(channelId: string, options?: { reqId?: string; quoteId?: string }): string | undefined
  consumeReplyReqId(reqId: string | undefined): void
  deliverStream(channelId: string, chunk: string, end: boolean, options?: { reqId?: string; quoteId?: string }): Promise<NeutralResource>
  flushOpenStream(channelId: string, reqId?: string): Promise<void>
}

interface PendingMedia {
  kind: 'image' | 'file' | 'video' | 'audio'
  element: h
}

export function plainText(elements: readonly h[]): string {
  let out = ''
  for (const el of elements) {
    if (el.type === 'text') out += String(el.attrs.content ?? '')
    else if (el.type === 'br') out += '\n'
    else out += plainText(el.children)
  }
  return out
}

export function extractMarkdownContent(element: h): string {
  if (typeof element.attrs.content === 'string') return element.attrs.content
  let out = ''
  for (const child of element.children) {
    if (child.type === 'text') {
      let text = String(child.attrs.content ?? '')
      while (text.startsWith('<markdown>')) text = text.slice(10)
      while (text.endsWith('</markdown>')) text = text.slice(0, -11)
      out += text
    } else if (child.type === 'br') {
      out += '\n'
    } else if (child.type === 'p') {
      if (out && !out.endsWith('\n')) out += '\n'
      out += extractMarkdownContent(child)
      if (!out.endsWith('\n')) out += '\n'
    } else {
      out += extractMarkdownContent(child)
    }
  }
  return out
}

/** 按 UTF-8 字节上限拆分长 Markdown，优先在换行处切分 */
export function splitMarkdownByBytes(text: string, limit = MARKDOWN_BYTE_LIMIT): string[] {
  if (Buffer.byteLength(text, 'utf8') <= limit) return [text]
  const chunks: string[] = []
  let current = ''
  let currentBytes = 0

  const flushCurrent = () => {
    if (current) chunks.push(current)
    current = ''
    currentBytes = 0
  }

  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const sep = current ? '\n' : ''
    const addBytes = Buffer.byteLength(sep + line, 'utf8')
    if (currentBytes + addBytes <= limit) {
      current += sep + line
      currentBytes += addBytes
      continue
    }
    if (current) flushCurrent()
    if (Buffer.byteLength(line, 'utf8') <= limit) {
      current = line
      currentBytes = Buffer.byteLength(line, 'utf8')
      continue
    }
    // 单行超过字节上限，按字符安全切分（不截断代理对）
    let piece = ''
    let pieceBytes = 0
    for (const ch of line) {
      const chBytes = Buffer.byteLength(ch, 'utf8')
      if (pieceBytes + chBytes > limit && piece) {
        chunks.push(piece)
        piece = ch
        pieceBytes = chBytes
      } else {
        piece += ch
        pieceBytes += chBytes
      }
    }
    if (piece) {
      current = piece
      currentBytes = pieceBytes
    }
  }
  flushCurrent()
  return chunks
}

/**
 * 将 Satori 消息元素编码为企业微信长连接帧并发送：
 * - 普通文本/Markdown：存在有效 `req_id` 时走 `aibot_respond_msg` (`msgtype: 'stream', finish: true`)，否则走 `aibot_send_msg` (`msgtype: 'markdown'`)
 * - 流式 `<markdown stream>` / `<markdown stream="end">`：经由 `host.deliverStream()` 原位流式更新
 * - `<card>` / `<button>` / `<button-group>`：转为企业微信 `template_card`
 * - `<img>` / `<file>` / `<video>` / `<audio>`：三步分片上传获取 `media_id` 后发送
 */
export class MessageEncoder {
  private markdown = ''
  private media: PendingMedia[] = []
  private cardButtons: TemplateCardButton[] = []
  private cardJumps: TemplateCardJump[] = []
  private quoteId?: string
  private readonly target
  private readonly results: NeutralResource[] = []

  constructor(
    private readonly host: EncoderHost,
    private readonly channelId: string,
    private readonly preferredReqId?: string,
  ) {
    this.target = parseChannel(channelId)
  }

  async send(elements: h[]): Promise<NeutralResource[]> {
    await this.render(elements)
    await this.flush()
    return this.results
  }

  private async render(elements: readonly h[]) {
    for (const element of elements) await this.visit(element)
  }

  private async wrap(open: string, close: string, children: readonly h[]) {
    this.markdown += open
    await this.render(children)
    this.markdown += close
  }

  private async visit(element: h) {
    const { type, attrs, children } = element
    switch (type) {
      case 'text':
        this.markdown += String(attrs.content ?? '')
        return
      case 'br':
        this.markdown += '\n'
        return
      case 'p':
        if (this.markdown && !this.markdown.endsWith('\n')) this.markdown += '\n'
        await this.render(children)
        if (!this.markdown.endsWith('\n')) this.markdown += '\n'
        return
      case 'b': case 'strong':
        return this.wrap('**', '**', children)
      case 'i': case 'em':
        return this.wrap('*', '*', children)
      case 'u': case 'ins':
      case 'spl':
        return this.render(children)
      case 's': case 'del':
        return this.wrap('~~', '~~', children)
      case 'code':
        if (attrs.content !== undefined) this.markdown += `\`${String(attrs.content)}\``
        else await this.wrap('`', '`', children)
        return
      case 'pre': {
        if (this.markdown && !this.markdown.endsWith('\n')) this.markdown += '\n'
        const lang = typeof attrs.lang === 'string' ? attrs.lang : ''
        this.markdown += `\`\`\`${lang}\n`
        this.markdown += plainText(children)
        if (!this.markdown.endsWith('\n')) this.markdown += '\n'
        this.markdown += '```\n'
        return
      }
      case 'a': {
        const href = String(attrs.href ?? '')
        const label = plainText(children) || href
        if (href) this.markdown += `[${label}](${href})`
        else this.markdown += label
        return
      }
      case 'at': {
        if (attrs.type === 'all' || attrs.type === 'here') {
          this.markdown += '@all'
        } else if (attrs.id) {
          this.markdown += `<@${String(attrs.id)}>`
        } else if (attrs.name) {
          this.markdown += `@${String(attrs.name)}`
        }
        return
      }
      case 'sharp':
        this.markdown += `#${String(attrs.name || attrs.id || '')}`
        return
      case 'quote': {
        if (attrs.id !== undefined) {
          const id = String(attrs.id).trim()
          if (id) this.quoteId = id
          return
        }
        const body = plainText(children).trim()
        if (body) {
          if (this.markdown && !this.markdown.endsWith('\n')) this.markdown += '\n'
          this.markdown += body.split('\n').map(line => `> ${line}`).join('\n') + '\n'
        }
        return
      }
      case 'markdown': {
        const streamAttr = attrs.stream
        const isStream = streamAttr === true || streamAttr === '' || streamAttr === 'end' || streamAttr === 'true'
        const raw = extractMarkdownContent(element)
        if (isStream) {
          await this.flush()
          const res = await this.host.deliverStream(this.channelId, raw, streamAttr === 'end', {
            reqId: this.preferredReqId,
            quoteId: this.quoteId,
          })
          this.results.push(res)
          return
        }
        this.markdown += raw
        return
      }
      case 'card': {
        await this.flush()
        const card = buildLinkCard(attrs)
        if (card) await this.sendCard(card, h('card', attrs).toString())
        return
      }
      case 'button':
        this.collectButton(attrs, plainText(children))
        return
      case 'button-group':
        await this.render(children)
        return
      case 'img': case 'image':
        this.media.push({ kind: 'image', element })
        return
      case 'file':
        this.media.push({ kind: 'file', element })
        return
      case 'video':
        this.media.push({ kind: 'video', element })
        return
      case 'audio':
        this.media.push({ kind: 'audio', element })
        return
      case 'message':
        await this.flush()
        await this.render(children)
        await this.flush()
        return
      case 'author':
        return
      default:
        return this.render(children)
    }
  }

  private collectButton(attrs: Record<string, any>, label: string) {
    if (attrs.type === 'link') {
      const url = String(attrs.href ?? '')
      if (!url) return
      if (this.cardJumps.length >= MAX_CARD_JUMPS) {
        this.host.warn(`链接按钮「${label || url}」超出卡片跳转上限 (${MAX_CARD_JUMPS})，已忽略`)
        return
      }
      this.cardJumps.push({ type: 1, title: (label || url).slice(0, 18), url })
      return
    }
    if (this.cardButtons.length >= MAX_CARD_BUTTONS) {
      this.host.warn(`交互按钮「${label}」超出企业微信模板卡片上限 (${MAX_CARD_BUTTONS})，已忽略`)
      return
    }
    if (attrs.type === 'action') {
      const id = String(attrs.id ?? '')
      if (!id || Buffer.byteLength(id) > 128) {
        this.host.warn(`按钮「${label}」的 id 为空或超过 128 字节，已丢弃`)
        return
      }
      this.cardButtons.push({ text: (label || id).slice(0, 18), key: id, style: 1 })
      return
    }
    const text = String(attrs.text ?? label)
    if (!text) return
    this.cardButtons.push({
      text: (label || text).slice(0, 18),
      key: this.host.buttons.encode(text),
      style: 1,
    })
  }

  private async flush() {
    const text = this.markdown.trim()
    const media = this.media
    const buttons = this.cardButtons
    const jumps = this.cardJumps
    this.markdown = ''
    this.media = []
    this.cardButtons = []
    this.cardJumps = []

    if (!text && !media.length && !buttons.length && !jumps.length) return

    // 非流式消息发出前先收尾同会话未关闭的流式回复
    await this.host.flushOpenStream(this.channelId, this.preferredReqId)

    if (buttons.length || jumps.length) {
      const card = buildButtonCard(text, buttons, jumps)
      await this.sendCard(card, text || '[交互卡片]')
    } else if (text) {
      const chunks = splitMarkdownByBytes(text)
      for (const chunk of chunks) {
        await this.sendMarkdown(chunk)
      }
    }

    for (const item of media) {
      await this.sendMedia(item)
    }
  }

  private async sendMarkdown(content: string) {
    const reqId = this.host.pickReplyReqId(this.channelId, {
      reqId: this.preferredReqId,
      quoteId: this.quoteId,
    })
    const streamId = generateReqId('stream')
    if (reqId) {
      const body: RespondMsgBody = {
        msgtype: 'stream',
        stream: { id: streamId, finish: true, content },
      }
      await this.host.client.request(WsCmd.RESPOND_MSG, body, { reqId })
      this.host.consumeReplyReqId(reqId)
      this.results.push(this.makeResource(streamId, content))
      return
    }
    const sendBody: SendMsgBody = {
      chatid: this.target.chatid,
      chat_type: this.target.chatType,
      msgtype: 'markdown',
      markdown: { content },
    }
    const res = await this.host.client.request(WsCmd.SEND_MSG, sendBody)
    const msgId = (res.body as { msgid?: string } | undefined)?.msgid || res.headers?.req_id || generateReqId('msg')
    this.results.push(this.makeResource(msgId, content))
  }

  private async sendCard(card: TemplateCard, content: string) {
    const reqId = this.host.pickReplyReqId(this.channelId, {
      reqId: this.preferredReqId,
      quoteId: this.quoteId,
    })
    if (reqId) {
      const body: RespondMsgBody = { msgtype: 'template_card', template_card: card }
      await this.host.client.request(WsCmd.RESPOND_MSG, body, { reqId })
      this.host.consumeReplyReqId(reqId)
      this.results.push(this.makeResource(card.task_id || reqId, content))
      return
    }
    const sendBody: SendMsgBody = {
      chatid: this.target.chatid,
      chat_type: this.target.chatType,
      msgtype: 'template_card',
      template_card: card,
    }
    const res = await this.host.client.request(WsCmd.SEND_MSG, sendBody)
    const msgId = (res.body as { msgid?: string } | undefined)?.msgid || card.task_id || generateReqId('card')
    this.results.push(this.makeResource(msgId, content))
  }

  private async sendMedia(item: PendingMedia) {
    const loaded = await this.loadMedia(item.element)
    const uploadType = resolveUploadMediaType(item.kind, loaded.filename, loaded.mime)
    const uploaded = await this.host.client.uploadMedia(loaded.data, {
      type: uploadType,
      filename: loaded.filename,
    })

    const payload = buildMediaPayload(uploadType, uploaded.media_id, item.element.attrs)
    const reqId = this.host.pickReplyReqId(this.channelId, {
      reqId: this.preferredReqId,
      quoteId: this.quoteId,
    })
    if (reqId) {
      await this.host.client.request(WsCmd.RESPOND_MSG, payload, { reqId })
      this.host.consumeReplyReqId(reqId)
      this.results.push(this.makeResource(uploaded.media_id, item.element.toString()))
      return
    }
    const sendBody: SendMsgBody = {
      chatid: this.target.chatid,
      chat_type: this.target.chatType,
      ...payload,
    }
    const res = await this.host.client.request(WsCmd.SEND_MSG, sendBody)
    const msgId = (res.body as { msgid?: string } | undefined)?.msgid || uploaded.media_id
    this.results.push(this.makeResource(msgId, item.element.toString()))
  }

  private async loadMedia(element: h): Promise<{ data: Buffer; filename: string; mime?: string }> {
    const src = String(element.attrs.src ?? element.attrs.url ?? '')
    const explicitName = String(element.attrs.title ?? element.attrs.filename ?? '')
    const defaultName = defaultFilename(element.type)
    if (!src) throw new Error(`${element.type} 元素缺少 src`)

    if (src.startsWith('base64://')) {
      return {
        data: Buffer.from(src.slice(9), 'base64'),
        filename: explicitName || defaultName,
        mime: typeof element.attrs.mime === 'string' ? element.attrs.mime : undefined,
      }
    }
    if (/^(https?|data):/i.test(src)) {
      const file = await fetchHttpFile(this.host.http, src)
      return {
        data: Buffer.from(file.data),
        filename: explicitName || file.filename || defaultName,
        mime: file.type || (typeof element.attrs.mime === 'string' ? element.attrs.mime : undefined),
      }
    }
    const local = src.startsWith('file:') ? fileURLToPath(src) : src
    return {
      data: await readFile(local),
      filename: explicitName || path.basename(local) || defaultName,
      mime: typeof element.attrs.mime === 'string' ? element.attrs.mime : undefined,
    }
  }

  private makeResource(id: string, content: string): NeutralResource {
    return {
      id,
      content,
      channel: { id: this.channelId, type: this.target.isDirect ? 1 : 0 },
      user: this.host.user,
      created_at: Date.now(),
    }
  }
}

function buildLinkCard(attrs: Record<string, any>): TemplateCard | undefined {
  const title = typeof attrs.title === 'string' ? attrs.title.trim() : ''
  const url = typeof attrs.url === 'string' ? attrs.url.trim() : ''
  if (!title && !url) return undefined
  const desc = typeof attrs.desc === 'string' ? attrs.desc.trim() : ''
  const image = typeof attrs.image === 'string' ? attrs.image.trim() : ''
  const prompt = typeof attrs.prompt === 'string' ? attrs.prompt.trim() : ''
  const taskId = generateReqId('card')

  if (image) {
    return {
      card_type: 'news_notice',
      main_title: { title: title || url, ...(desc ? { desc } : {}) },
      card_image: { url: image },
      card_action: url ? { type: 1, url } : { type: 0 },
      task_id: taskId,
    }
  }
  return {
    card_type: 'text_notice',
    main_title: { title: title || url, ...(desc ? { desc } : {}) },
    ...(prompt || desc ? { sub_title_text: desc || prompt } : {}),
    card_action: url ? { type: 1, url } : { type: 0 },
    task_id: taskId,
  }
}

function buildButtonCard(
  text: string,
  buttons: TemplateCardButton[],
  jumps: TemplateCardJump[],
): TemplateCard {
  const lines = text ? text.split('\n') : []
  const title = (lines[0] || '请选择操作').slice(0, 64)
  const rest = lines.slice(1).join('\n').trim()
  const taskId = generateReqId('card')

  if (buttons.length) {
    const jumpLines = jumps.map(j => `${j.title}: ${j.url ?? ''}`).filter(Boolean)
    const subTitle = [rest, ...jumpLines].filter(Boolean).join('\n')
    return {
      card_type: 'button_interaction',
      main_title: { title },
      ...(subTitle ? { sub_title_text: subTitle } : {}),
      button_list: buttons,
      task_id: taskId,
    }
  }

  return {
    card_type: 'text_notice',
    main_title: { title },
    ...(rest ? { sub_title_text: rest } : {}),
    jump_list: jumps,
    card_action: jumps[0]?.url ? { type: 1, url: jumps[0].url } : { type: 0 },
    task_id: taskId,
  }
}

function resolveUploadMediaType(kind: PendingMedia['kind'], filename: string, mime?: string): MediaType {
  if (kind === 'image') return 'image'
  if (kind === 'video') return 'video'
  if (kind === 'audio') {
    const lowerName = filename.toLowerCase()
    const lowerMime = (mime ?? '').toLowerCase()
    // 企微 voice 仅支持 AMR 格式，其余音频格式统一作为 file 上传以免报错
    if (lowerName.endsWith('.amr') || lowerMime.includes('audio/amr')) return 'voice'
    return 'file'
  }
  return 'file'
}

function buildMediaPayload(
  type: MediaType,
  mediaId: string,
  attrs: Record<string, any>,
): { msgtype: MediaType; [key: string]: unknown } {
  if (type === 'video') {
    const title = typeof attrs.title === 'string' && attrs.title ? attrs.title : undefined
    const description = typeof attrs.description === 'string' && attrs.description ? attrs.description : undefined
    return {
      msgtype: 'video',
      video: {
        media_id: mediaId,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
      },
    }
  }
  return {
    msgtype: type,
    [type]: { media_id: mediaId },
  }
}

function defaultFilename(type: string): string {
  switch (type) {
    case 'img': case 'image': return 'image.png'
    case 'video': return 'video.mp4'
    case 'audio': return 'audio.amr'
    default: return 'file.bin'
  }
}
