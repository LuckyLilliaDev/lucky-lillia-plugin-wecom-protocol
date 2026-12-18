import type { Context } from '@luckylillia-dev/plugin-sdk'
import { WsCmd, type MsgCallbackBody, type WsCallbackFrame } from './types.js'

type Logger = ReturnType<Context['logger']>

/** 离线期间积压超过 5 分钟的旧消息直接跳过，避免重复响应过时指令 */
export const STALE_AFTER = 5 * 60

function createTimeSeconds(frame: WsCallbackFrame): number | undefined {
  // 交互事件回调（如按钮点击）不按离线过期丢弃
  if (frame.cmd !== WsCmd.MSG_CALLBACK) return undefined
  const raw = (frame.body as MsgCallbackBody | undefined)?.create_time
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw)
}

export interface FrameHandler {
  handle(frame: WsCallbackFrame): Promise<void>
}

/**
 * 串行分发企业微信长连接回调帧，保证插件按顺序看到消息；
 * 并过滤启动前超过 STALE_AFTER（5 分钟）的历史离线消息。
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly since: number
  private skipped = 0

  constructor(
    private readonly handler: FrameHandler,
    private readonly logger: Logger,
    startedAt = Date.now(),
  ) {
    this.since = Math.floor(startedAt / 1000) - STALE_AFTER
  }

  push(frame: WsCallbackFrame): void {
    const time = createTimeSeconds(frame)
    if (time !== undefined && time < this.since) {
      if (!this.skipped++) {
        this.logger.info('跳过机器人离线期间超过 %d 分钟的旧消息', STALE_AFTER / 60)
      }
      return
    }
    this.tail = this.tail.then(() => this.handler.handle(frame)).catch((e) => {
      this.logger.warn('处理企业微信回调 %s 失败: %s', frame.cmd, (e as Error).message)
    })
  }

  /** 等待当前队列中已入队的回调全部处理完毕 */
  idle(): Promise<void> {
    return this.tail
  }
}
