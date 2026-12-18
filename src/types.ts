/**
 * 企业微信智能机器人长连接模式 (WeCom AI Bot WebSocket) 协议类型定义
 * 参考官方协议 `wss://openws.work.weixin.qq.com` 与 `@wecom/aibot-node-sdk`
 */

export const WsCmd = {
  SUBSCRIBE: 'aibot_subscribe',
  PING: 'ping',
  MSG_CALLBACK: 'aibot_msg_callback',
  EVENT_CALLBACK: 'aibot_event_callback',
  RESPOND_MSG: 'aibot_respond_msg',
  RESPOND_WELCOME_MSG: 'aibot_respond_welcome_msg',
  RESPOND_UPDATE_MSG: 'aibot_respond_update_msg',
  SEND_MSG: 'aibot_send_msg',
  UPLOAD_MEDIA_INIT: 'aibot_upload_media_init',
  UPLOAD_MEDIA_CHUNK: 'aibot_upload_media_chunk',
  UPLOAD_MEDIA_FINISH: 'aibot_upload_media_finish',
} as const

export type WsCmdName = (typeof WsCmd)[keyof typeof WsCmd] | (string & {})

export interface WsHeaders {
  req_id: string
  [key: string]: unknown
}

export interface WsRequestFrame<T = unknown> {
  cmd: string
  headers: WsHeaders
  body?: T
}

export interface WsResponseFrame<T = any> {
  cmd?: string
  headers?: WsHeaders
  errcode?: number
  errmsg?: string
  body?: T
}

export interface WsCallbackFrame<T = any> {
  cmd: string
  headers: WsHeaders
  body: T
}

export type ChatType = 'single' | 'group'

/** `aibot_send_msg` 的会话类型：1 单聊，2 群聊 */
export type SendChatType = 1 | 2

export type MediaType = 'image' | 'file' | 'voice' | 'video'

export interface FromUser {
  userid: string
  corpid?: string
  name?: string
}

export interface TextContent {
  content: string
}

export interface ImageContent {
  url: string
  aeskey?: string
}

export interface FileContent {
  url: string
  aeskey?: string
  filename?: string
  filesize?: number
}

export interface VoiceContent {
  /** 企微智能机器人单聊语音自动转写文本 */
  content?: string
  /** 若携带语音加密下载地址 */
  url?: string
  aeskey?: string
}

export interface VideoContent {
  url: string
  aeskey?: string
  filename?: string
  filesize?: number
}

export interface MixedMsgItem {
  msgtype: 'text' | 'image' | 'file' | 'voice' | 'video' | string
  text?: TextContent
  image?: ImageContent
  file?: FileContent
  voice?: VoiceContent
  video?: VideoContent
}

export interface MixedContent {
  msg_item: MixedMsgItem[]
}

export interface QuoteContent {
  msgid?: string
  msgtype: 'text' | 'image' | 'file' | 'voice' | 'video' | 'mixed' | string
  text?: TextContent
  image?: ImageContent
  file?: FileContent
  voice?: VoiceContent
  video?: VideoContent
  mixed?: MixedContent
}

export interface MsgCallbackBody {
  msgid: string
  aibotid: string
  chatid?: string
  chattype: ChatType
  create_time?: number
  response_url?: string
  from: FromUser
  msgtype: 'text' | 'image' | 'file' | 'voice' | 'video' | 'mixed' | string
  text?: TextContent
  image?: ImageContent
  file?: FileContent
  voice?: VoiceContent
  video?: VideoContent
  mixed?: MixedContent
  quote?: QuoteContent
}

export interface TemplateCardSelectedItem {
  question_key: string
  option_ids?: {
    option_id?: string[]
  }
}

export interface TemplateCardEvent {
  card_type: string
  event_key?: string
  task_id?: string
  response_code?: string
  selected_items?: {
    selected_item?: TemplateCardSelectedItem[]
  }
}

export interface EventPayload {
  eventtype: 'template_card_event' | 'enter_chat' | 'disconnected_event' | 'feedback_event' | string
  template_card_event?: TemplateCardEvent
  enter_chat?: Record<string, unknown>
  disconnected_event?: Record<string, unknown>
  feedback_event?: Record<string, unknown>
  [key: string]: unknown
}

export interface EventCallbackBody {
  msgid?: string
  create_time?: number
  aibotid: string
  chatid?: string
  chattype?: ChatType
  response_url?: string
  from?: FromUser
  msgtype: 'event' | string
  event: EventPayload
}

export interface StreamImageItem {
  msgtype: 'image'
  image: {
    base64: string
    md5: string
  }
}

export type StreamMsgItem = StreamImageItem | Record<string, unknown>

export interface StreamBody {
  id: string
  finish: boolean
  content: string
  msg_item?: StreamMsgItem[]
  feedback?: { id: string }
}

export interface TemplateCardButton {
  text: string
  key: string
  style?: number
}

export interface TemplateCardJump {
  type: 0 | 1 | 2
  title: string
  url?: string
  appid?: string
  pagepath?: string
}

export interface TemplateCard {
  card_type: 'text_notice' | 'news_notice' | 'button_interaction' | 'vote_interaction' | 'multiple_interaction' | string
  source?: {
    icon_url?: string
    desc?: string
    desc_color?: number
  }
  main_title?: {
    title?: string
    desc?: string
  }
  emphasis_content?: {
    title?: string
    desc?: string
  }
  sub_title_text?: string
  card_image?: {
    url: string
    aspect_ratio?: number
  }
  horizontal_content_list?: Array<{
    keyname: string
    value?: string
    type?: number
    url?: string
  }>
  jump_list?: TemplateCardJump[]
  card_action?: {
    type: 0 | 1 | 2
    url?: string
    appid?: string
    pagepath?: string
  }
  button_list?: TemplateCardButton[]
  task_id?: string
  [key: string]: unknown
}

export type RespondMsgBody =
  | { msgtype: 'stream'; stream: StreamBody }
  | { msgtype: 'markdown'; markdown: { content: string } }
  | { msgtype: 'text'; text: { content: string } }
  | { msgtype: 'template_card'; template_card: TemplateCard; feedback?: { id: string } }
  | { msgtype: 'stream_with_template_card'; stream: StreamBody; template_card: TemplateCard }
  | { msgtype: 'image'; image: { media_id: string } }
  | { msgtype: 'file'; file: { media_id: string } }
  | { msgtype: 'voice'; voice: { media_id: string } }
  | { msgtype: 'video'; video: { media_id: string; title?: string; description?: string } }
  | Record<string, unknown>

export type RespondWelcomeBody =
  | { msgtype: 'text'; text: { content: string } }
  | { msgtype: 'markdown'; markdown: { content: string } }
  | { msgtype: 'template_card'; template_card: TemplateCard }
  | Record<string, unknown>

export interface RespondUpdateBody {
  response_type: 'update_template_card'
  userids?: string[]
  template_card: TemplateCard
}

export interface SendMsgBody {
  chatid: string
  chat_type?: SendChatType
  msgtype: 'markdown' | 'template_card' | 'image' | 'file' | 'voice' | 'video' | string
  markdown?: { content: string }
  template_card?: TemplateCard
  image?: { media_id: string }
  file?: { media_id: string }
  voice?: { media_id: string }
  video?: { media_id: string; title?: string; description?: string }
  [key: string]: unknown
}

export interface UploadInitBody {
  type: MediaType
  filename: string
  total_size: number
  total_chunks: number
  md5: string
}

export interface UploadInitResult {
  upload_id: string
}

export interface UploadChunkBody {
  upload_id: string
  chunk_index: number
  base64_data: string
}

export interface UploadFinishBody {
  upload_id: string
}

export interface UploadFinishResult {
  type?: MediaType
  media_id: string
  created_at?: string | number
}

export interface WecomReferrer {
  req_id: string
  msgid?: string
  chattype?: ChatType
  chatid?: string
  userid?: string
  response_url?: string
  eventtype?: string
  task_id?: string
  response_code?: string
}
