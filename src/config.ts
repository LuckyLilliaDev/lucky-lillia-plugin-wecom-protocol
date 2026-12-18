import { Schema } from '@luckylillia-dev/plugin-sdk'

export interface Config {
  /** 企业微信智能机器人 Bot ID */
  botId: string
  /** 企业微信智能机器人长连接 Secret */
  secret: string
  /** 官方长连接 WebSocket 地址 */
  wsUrl: string
  /** 心跳 ping 间隔（毫秒） */
  heartbeatInterval: number
  /** 入站加密媒体下载上限（字节），0 表示不下载 */
  mediaMaxSize: number
  /** 本地解密媒体缓存保留天数 */
  mediaCacheDays: number
}

export const DEFAULT_WS_URL = 'wss://openws.work.weixin.qq.com'
export const DEFAULT_HEARTBEAT_INTERVAL = 30_000
export const DEFAULT_MEDIA_MAX_SIZE = 20 * 1024 * 1024
export const DEFAULT_MEDIA_CACHE_DAYS = 7

// Root Schema.object so WebUI SchemaForm renders native inputs instead of falling back to raw JSON.
export const Config: Schema<Config> = Schema.object({
  botId: Schema.string().default('')
    .description('Bot ID：在企业微信管理后台「智能机器人 → API 模式（长连接）」获取'),
  secret: Schema.string().role('secret').default('')
    .description('Secret：在企业微信管理后台「智能机器人 → API 模式（长连接）」获取'),
  wsUrl: Schema.string().role('link').default(DEFAULT_WS_URL)
    .description('长连接地址：默认企业微信官方地址 wss://openws.work.weixin.qq.com'),
  heartbeatInterval: Schema.natural().min(5_000).max(120_000).default(DEFAULT_HEARTBEAT_INTERVAL)
    .description('心跳间隔（毫秒）：定期发送 ping 维持长连接（默认 30000 毫秒）'),
  mediaMaxSize: Schema.natural().min(0).max(100 * 1024 * 1024).default(DEFAULT_MEDIA_MAX_SIZE)
    .description('媒体下载上限（字节）：不超过此大小的入站加密媒体会解密缓存到本地（0 为不下载，默认 20971520 字节即 20 MB）'),
  mediaCacheDays: Schema.natural().min(1).default(DEFAULT_MEDIA_CACHE_DAYS)
    .description('媒体缓存保留天数：解密保存到本地的媒体文件保留天数'),
}) as Schema<Config>
