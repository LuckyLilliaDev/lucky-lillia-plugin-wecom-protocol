import type { Context } from '@luckylillia-dev/plugin-sdk'
import { Status, WecomBot, type WecomInternal } from './bot.js'
import { Config, DEFAULT_HEARTBEAT_INTERVAL, DEFAULT_WS_URL } from './config.js'
import { decryptWecomMedia, redactSecrets } from './crypto.js'
import { MediaStore } from './media.js'
import { UpdateQueue } from './receive.js'
import { registerTestRoute } from './testRoute.js'
import { parseWsUrl, WecomClient, WecomError } from './ws.js'

export { Config }
export { WecomBot, WecomClient, WecomError, decryptWecomMedia, type WecomInternal }
export type * as Wecom from './types.js'

export const name = 'wecom'
export const inject = ['bots', 'std:http', 'webuiServer']

declare module '@luckylillia-dev/plugin-sdk' {
  interface PlatformInternals {
    wecom: WecomInternal
  }
}

const HTTP_TIMEOUT = 120_000
const CONNECT_TIMEOUT = 20_000
const CLEANUP_INTERVAL = 12 * 60 * 60 * 1000

/** 每个插件条目对应一个企业微信智能机器人（按 Bot ID）；多机器人请添加多个条目。 */
export async function apply(ctx: Context, config: Config) {
  const logger = ctx.logger('wecom')
  registerTestRoute(ctx, () => config)

  const botId = config.botId.trim()
  const secret = config.secret.trim()
  if (!botId || !secret) {
    logger.info('还没有填写 Bot ID 或 Secret，在设置中填好保存后连接')
    return
  }

  const wsUrl = config.wsUrl.trim() || DEFAULT_WS_URL
  if (!parseWsUrl(wsUrl)) {
    throw new Error('长连接地址格式不对，应以 ws:// 或 wss:// 开头')
  }

  const http = ctx.std.http.extend({ timeout: HTTP_TIMEOUT })
  const sid = `wecom:${botId}`
  const media = config.mediaMaxSize > 0
    ? new MediaStore(http, () => ctx.storage.dir('bot', sid), config.mediaMaxSize, message => logger.warn(message))
    : undefined

  let bot!: WecomBot
  let queue!: UpdateQueue

  const client = new WecomClient(
    ctx,
    {
      botId,
      secret,
      wsUrl,
      heartbeatInterval: config.heartbeatInterval || DEFAULT_HEARTBEAT_INTERVAL,
      requestTimeout: CONNECT_TIMEOUT,
    },
    {
      onCallback: frame => queue.push(frame),
      onAuthenticated: () => {
        bot.setStatus(Status.ONLINE)
        logger.info('企业微信智能机器人 %s 长连接已就绪', botId)
      },
      onDisconnect: (reason) => {
        bot.setStatus(Status.RECONNECT)
        logger.warn('企业微信长连接已断开 (%s)，准备重连', reason)
      },
      onAuthError: (err) => {
        logger.error('企业微信认证失败 (%d): %s，已停止重连', err.errcode, redactSecrets(err.errmsg, [secret]))
        bot.setStatus(Status.OFFLINE)
      },
      onReconnecting: (_attempt, delayMs, reason) => {
        bot.setStatus(Status.RECONNECT)
        logger.warn('企业微信长连接失败: %s，%d 秒后重试', reason, Math.round(delayMs / 1000))
      },
      log: logger,
    },
  )

  bot = new WecomBot(ctx, client, http, botId, { media })
  queue = new UpdateQueue(bot, logger)

  // 首次订阅鉴权：凭证错误直接抛出中文异常，卡片立即提示原因；网络抖动则保留注册并在后台重连
  try {
    await client.connectOnce(AbortSignal.timeout(CONNECT_TIMEOUT))
  } catch (e) {
    if (e instanceof WecomError && e.isAuthError()) {
      throw new Error(
        `企业微信认证失败 (${e.errcode}): ${redactSecrets(e.errmsg, [secret])}，请核对 Bot ID 和 Secret 并确认已开启长连接模式`,
      )
    }
    bot.setStatus(Status.RECONNECT)
    const msg = redactSecrets(e instanceof Error ? e.message : String(e), [secret])
    logger.warn('连接企业微信长连接失败: %s，将在后台重试', msg)
  }

  ctx.bots.register(bot)
  const controller = new AbortController()
  const { signal } = controller

  ctx.effect(() => {
    void media?.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理企业微信媒体缓存失败: %s', (e as Error).message))
    client.runLoop(signal).catch(e => logger.error(e))
    const cleanup = media && setInterval(() => {
      media.cleanup(config.mediaCacheDays).catch(e => logger.warn('清理企业微信媒体缓存失败: %s', (e as Error).message))
    }, CLEANUP_INTERVAL)
    cleanup?.unref?.()
    return () => {
      controller.abort()
      client.stop()
      if (cleanup) clearInterval(cleanup)
      bot.dispose()
    }
  })
}
