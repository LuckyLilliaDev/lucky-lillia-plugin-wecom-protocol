import { randomUUID } from 'node:crypto'
import type { Context, HttpFetchInit } from '@luckylillia-dev/plugin-sdk'
import { md5Hex, redactSecrets } from './crypto.js'
import {
  WsCmd,
  type MediaType,
  type UploadFinishResult,
  type UploadInitResult,
  type WsCallbackFrame,
  type WsRequestFrame,
  type WsResponseFrame,
} from './types.js'

/** 企微长连接分片上传每片最大 512KB（Base64 编码前），最多 100 片 */
export const UPLOAD_CHUNK_SIZE = 512 * 1024
export const UPLOAD_MAX_CHUNKS = 100

const DEFAULT_REQUEST_TIMEOUT = 15_000
const UPLOAD_REQUEST_TIMEOUT = 30_000
const STABLE_CONNECTION_MS = 30_000
const MAX_MISSED_HEARTBEATS = 2
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000]

/** 订阅阶段属于服务端临时繁忙的错误码，可自动重试；其余非 0 视为凭证/配置错误 */
const TRANSIENT_SUBSCRIBE_CODES = new Set([-1, 45009, 50001, 50002])

export class WecomError extends Error {
  constructor(
    readonly cmd: string,
    readonly errcode: number,
    readonly errmsg: string,
  ) {
    super(`企业微信 ${cmd} 失败 (${errcode}): ${errmsg}`)
    this.name = 'WecomError'
  }

  /** 是否为 `aibot_subscribe` 凭证或模式配置错误（无效 Bot ID / Secret / 未开启长连接） */
  isAuthError(): boolean {
    return this.cmd === WsCmd.SUBSCRIBE && this.errcode !== 0 && !TRANSIENT_SUBSCRIBE_CODES.has(this.errcode)
  }
}

export function generateReqId(prefix = 'req'): string {
  return `${prefix}_${Date.now()}_${randomUUID().slice(0, 8)}`
}

export function parseWsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    return url.protocol === 'ws:' || url.protocol === 'wss:' ? url : undefined
  } catch {
    return undefined
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
  })
}

/**
 * 创建原生 WebSocket；若宿主的 `builtin:proxy` 已启用，通过 `http/fetch-init` 自动复用其 undici dispatcher。
 * 零外部运行时依赖。
 */
export function openWebSocket(ctx: Context, wsUrl: string): WebSocket {
  const init: HttpFetchInit = {}
  try {
    const httpUrl = new URL(wsUrl)
    httpUrl.protocol = httpUrl.protocol === 'wss:' ? 'https:' : 'http:'
    ctx.emit('http/fetch-init', httpUrl, init, ctx.http.config)
  } catch {}
  if (init.dispatcher) {
    const WsCtor = WebSocket as unknown as new (url: string, options?: { dispatcher?: unknown }) => WebSocket
    return new WsCtor(wsUrl, { dispatcher: init.dispatcher })
  }
  return new WebSocket(wsUrl)
}

interface PendingRequest {
  cmd: string
  resolve: (frame: WsResponseFrame) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

export interface WecomClientOptions {
  botId: string
  secret: string
  wsUrl: string
  heartbeatInterval: number
  requestTimeout?: number
  backoffMs?: readonly number[]
}

export interface WecomClientHandlers {
  onCallback: (frame: WsCallbackFrame) => void
  onAuthenticated?: () => void
  onDisconnect?: (reason: string) => void
  onAuthError?: (err: WecomError) => void
  onReconnecting?: (attempt: number, delayMs: number, reason: string) => void
  log?: {
    info: (...args: any[]) => void
    warn: (...args: any[]) => void
    error: (...args: any[]) => void
  }
}

/**
 * 企业微信智能机器人 WebSocket 长连接客户端。
 * - 自动执行 `aibot_subscribe` 认证订阅
 * - 定时 `ping` 心跳保活（连续超时自动断线重连）
 * - 基于 `headers.req_id` 的请求/响应关联与超时控制
 * - 指数退避断线重连（注意：同一 Bot ID 仅允许单活跃连接）
 * - 串行三步分片媒体上传（`init` -> `chunk` -> `finish`）
 */
export class WecomClient {
  private socket?: WebSocket
  private authenticated = false
  private stopped = false
  private pending = new Map<string, PendingRequest>()
  private heartbeatTimer?: ReturnType<typeof setInterval>
  private missedHeartbeats = 0
  private readyAt = 0
  private attempt = 0
  private readonly backoff: readonly number[]
  private readonly requestTimeout: number
  private reconnectSignal?: AbortSignal
  private loopRunning = false
  private closeWaiter?: () => void

  constructor(
    private readonly ctx: Context,
    private readonly options: WecomClientOptions,
    private readonly handlers: WecomClientHandlers,
  ) {
    this.backoff = options.backoffMs ?? BACKOFF_MS
    this.requestTimeout = options.requestTimeout ?? DEFAULT_REQUEST_TIMEOUT
  }

  get isConnected(): boolean {
    return this.authenticated && this.socket?.readyState === WebSocket.OPEN
  }

  /** 建立一次连接并完成 `aibot_subscribe` 认证；认证失败抛出可读的中文 Error 或 WecomError */
  async connectOnce(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('连接已取消')
    this.cleanupSocket(true)

    const ws = openWebSocket(this.ctx, this.options.wsUrl)
    this.socket = ws
    this.authenticated = false
    this.missedHeartbeats = 0

    let opened = false
    ws.addEventListener('message', event => this.onMessage(ws, event.data))
    ws.addEventListener('close', (event) => {
      if (opened) this.onClose(ws, event.code, event.reason)
    })
    ws.addEventListener('error', () => {
      // close 事件会紧随其后触发重连；此处避免未处理的 error 噪音
    })

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve()
      }
      const onAbort = () => {
        try { ws.close(1000, 'aborted') } catch {}
        finish(new Error('连接已取消'))
      }
      const timer = setTimeout(() => {
        try { ws.close(4000, 'connect timeout') } catch {}
        finish(new Error('连接企业微信长连接超时'))
      }, this.requestTimeout)

      signal?.addEventListener('abort', onAbort, { once: true })
      ws.addEventListener('open', () => {
        opened = true
        finish()
      }, { once: true })
      ws.addEventListener('error', (event) => {
        const msg = (event as { message?: string; error?: { message?: string } }).error?.message
          ?? (event as { message?: string }).message
          ?? 'WebSocket 握手失败'
        finish(new Error(this.redact(msg)))
      }, { once: true })
      ws.addEventListener('close', (event) => {
        finish(new Error(`连接已关闭 (${event.code}${event.reason ? `: ${event.reason}` : ''})`))
      }, { once: true })
    })

    try {
      await this.request(WsCmd.SUBSCRIBE, {
        bot_id: this.options.botId,
        secret: this.options.secret,
      }, { reqId: generateReqId('subscribe'), timeout: this.requestTimeout, signal })
    } catch (e) {
      this.cleanupSocket(true)
      throw e
    }

    this.authenticated = true
    this.readyAt = Date.now()
    this.startHeartbeat(ws)
    this.handlers.onAuthenticated?.()
  }

  /**
   * 启动后台重连维持循环；如果调用前已经 `connectOnce()` 成功，会先等待当前连接断开后再进入重连退避循环。
   */
  async runLoop(signal: AbortSignal): Promise<void> {
    if (this.loopRunning) return
    this.loopRunning = true
    this.stopped = false
    this.reconnectSignal = signal

    const onAbort = () => this.stop()
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      while (!signal.aborted && !this.stopped) {
        if (this.isConnected) {
          await new Promise<void>((resolve) => {
            this.closeWaiter = resolve
          })
          this.closeWaiter = undefined
          if (signal.aborted || this.stopped) break
        } else {
          try {
            await this.connectOnce(signal)
            continue
          } catch (e) {
            if (signal.aborted || this.stopped) break
            if (e instanceof WecomError && e.isAuthError()) {
              this.handlers.onAuthError?.(e)
              this.stopped = true
              break
            }
            const reason = this.redact(e instanceof Error ? e.message : String(e))
            const delay = this.nextDelay()
            this.handlers.onReconnecting?.(this.attempt, delay, reason)
            await sleep(delay, signal)
            continue
          }
        }

        // 刚从活跃连接断开：决定退避时间并重连
        if (this.readyAt && Date.now() - this.readyAt >= STABLE_CONNECTION_MS) {
          this.attempt = 0
        }
        this.readyAt = 0
        const delay = this.nextDelay()
        this.handlers.onReconnecting?.(this.attempt, delay, '连接已断开')
        await sleep(delay, signal)
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
      this.loopRunning = false
    }
  }

  stop(): void {
    this.stopped = true
    this.cleanupSocket(true)
    const waiter = this.closeWaiter
    this.closeWaiter = undefined
    waiter?.()
  }

  /** 发送一个带 `headers.req_id` 的协议帧，并等待匹配 `req_id` 的回执 */
  request<T = any>(
    cmd: string,
    body?: unknown,
    options?: { reqId?: string; timeout?: number; signal?: AbortSignal },
  ): Promise<WsResponseFrame<T>> {
    const ws = this.socket
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('企业微信长连接未就绪'))
    }
    if (cmd !== WsCmd.SUBSCRIBE && !this.authenticated) {
      return Promise.reject(new Error('企业微信长连接尚未完成认证'))
    }
    const reqId = options?.reqId || generateReqId(cmd)
    const timeout = options?.timeout ?? this.requestTimeout
    const frame: WsRequestFrame = {
      cmd,
      headers: { req_id: reqId },
      ...(body !== undefined ? { body } : {}),
    }

    return new Promise<WsResponseFrame<T>>((resolve, reject) => {
      if (options?.signal?.aborted) {
        reject(new Error(`请求 ${cmd} 已取消`))
        return
      }
      const onAbort = () => {
        const item = this.pending.get(reqId)
        if (!item) return
        this.pending.delete(reqId)
        clearTimeout(item.timer)
        reject(new Error(`请求 ${cmd} 已取消`))
      }
      const timer = setTimeout(() => {
        const item = this.pending.get(reqId)
        if (!item) return
        this.pending.delete(reqId)
        item.cleanupAbort?.()
        reject(new Error(`企业微信 ${cmd} 响应超时 (${timeout}ms)`))
      }, timeout)

      options?.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanupAbort = options?.signal
        ? () => options.signal!.removeEventListener('abort', onAbort)
        : undefined

      this.pending.set(reqId, {
        cmd,
        resolve: resolve as (frame: WsResponseFrame) => void,
        reject,
        timer,
        cleanupAbort,
      })

      try {
        ws.send(JSON.stringify(frame))
      } catch (e) {
        this.pending.delete(reqId)
        clearTimeout(timer)
        cleanupAbort?.()
        reject(new Error(this.redact(e instanceof Error ? e.message : String(e))))
      }
    })
  }

  /**
   * 三步串行分片上传临时素材（`init` → 逐片 `chunk` 等 ACK → `finish`），返回 `media_id`。
   */
  async uploadMedia(
    data: Buffer | Uint8Array,
    options: { type: MediaType; filename: string; signal?: AbortSignal },
  ): Promise<UploadFinishResult> {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (buffer.length === 0) throw new Error('无法上传空媒体文件')
    const totalChunks = Math.ceil(buffer.length / UPLOAD_CHUNK_SIZE)
    if (totalChunks > UPLOAD_MAX_CHUNKS) {
      throw new Error(`媒体文件过大：需要 ${totalChunks} 个分片，超过企业微信上限 (${UPLOAD_MAX_CHUNKS} 片)`)
    }
    const md5 = md5Hex(buffer)

    // Step 1: init
    const initRes = await this.request<UploadInitResult>(WsCmd.UPLOAD_MEDIA_INIT, {
      type: options.type,
      filename: options.filename,
      total_size: buffer.length,
      total_chunks: totalChunks,
      md5,
    }, { timeout: UPLOAD_REQUEST_TIMEOUT, signal: options.signal })

    const uploadId = initRes.body?.upload_id
    if (!uploadId) {
      throw new Error('企业微信媒体上传初始化未返回 upload_id')
    }

    // Step 2: serial chunks (await ACK per chunk to avoid 846616 not all chunks received)
    for (let index = 0; index < totalChunks; index++) {
      const start = index * UPLOAD_CHUNK_SIZE
      const end = Math.min(start + UPLOAD_CHUNK_SIZE, buffer.length)
      const chunk = buffer.subarray(start, end)
      await this.request(WsCmd.UPLOAD_MEDIA_CHUNK, {
        upload_id: uploadId,
        chunk_index: index,
        base64_data: chunk.toString('base64'),
      }, { timeout: UPLOAD_REQUEST_TIMEOUT, signal: options.signal })
    }

    // Step 3: finish
    const finishRes = await this.request<UploadFinishResult>(WsCmd.UPLOAD_MEDIA_FINISH, {
      upload_id: uploadId,
    }, { timeout: UPLOAD_REQUEST_TIMEOUT, signal: options.signal })

    if (!finishRes.body?.media_id) {
      throw new Error('企业微信媒体上传完成未返回 media_id')
    }
    return finishRes.body
  }

  private startHeartbeat(ws: WebSocket) {
    this.stopHeartbeat()
    const interval = Math.max(1_000, this.options.heartbeatInterval)
    this.heartbeatTimer = setInterval(() => {
      if (this.socket !== ws || ws.readyState !== WebSocket.OPEN || !this.authenticated) return
      void this.sendPing(ws)
    }, interval)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
  }

  private async sendPing(ws: WebSocket) {
    const pingTimeout = Math.min(10_000, Math.max(1_000, Math.floor(this.options.heartbeatInterval * 0.8)))
    try {
      await this.request(WsCmd.PING, undefined, { reqId: generateReqId('ping'), timeout: pingTimeout })
      this.missedHeartbeats = 0
    } catch (e) {
      if (this.socket !== ws || this.stopped) return
      this.missedHeartbeats++
      this.handlers.log?.warn('企业微信心跳失败 (%d/%d): %s', this.missedHeartbeats, MAX_MISSED_HEARTBEATS, (e as Error).message)
      if (this.missedHeartbeats >= MAX_MISSED_HEARTBEATS) {
        this.handlers.log?.warn('企业微信长连接心跳连续超时，主动断开重连')
        try { ws.close(4001, 'heartbeat timeout') } catch {}
      }
    }
  }

  private onMessage(ws: WebSocket, raw: unknown) {
    if (this.socket !== ws) return
    let text: string
    if (typeof raw === 'string') {
      text = raw
    } else if (raw instanceof ArrayBuffer) {
      text = Buffer.from(raw).toString('utf8')
    } else if (ArrayBuffer.isView(raw)) {
      text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
    } else {
      text = String(raw)
    }

    let frame: WsResponseFrame
    try {
      frame = JSON.parse(text)
    } catch {
      this.handlers.log?.warn('收到无法解析的企业微信长连接帧: %s', text.slice(0, 200))
      return
    }

    const reqId = frame.headers?.req_id
    // 优先匹配等待中的请求回执（服务端响应通常不含 cmd 或携带 errcode）
    if (reqId && this.pending.has(reqId) && (frame.errcode !== undefined || !frame.cmd)) {
      const pending = this.pending.get(reqId)!
      this.pending.delete(reqId)
      clearTimeout(pending.timer)
      pending.cleanupAbort?.()
      if (frame.errcode !== undefined && frame.errcode !== 0) {
        pending.reject(new WecomError(pending.cmd, frame.errcode, frame.errmsg || '未知错误'))
      } else {
        pending.resolve(frame)
      }
      return
    }

    // 服务端主动推送的事件/消息回调
    if (frame.cmd) {
      try {
        this.handlers.onCallback({
          cmd: frame.cmd,
          headers: frame.headers ?? { req_id: '' },
          body: frame.body,
        })
      } catch (e) {
        this.handlers.log?.warn('分发企业微信回调 %s 失败: %s', frame.cmd, (e as Error).message)
      }
    }
  }

  private onClose(ws: WebSocket, code: number, reason: string) {
    if (this.socket !== ws) return
    const wasAuth = this.authenticated
    this.cleanupSocket(false)
    const desc = `${code}${reason ? `: ${reason}` : ''}`
    if (wasAuth && !this.stopped) {
      this.handlers.onDisconnect?.(desc)
    }
    const waiter = this.closeWaiter
    this.closeWaiter = undefined
    waiter?.()
  }

  private cleanupSocket(closeSocket: boolean) {
    this.stopHeartbeat()
    this.authenticated = false
    const ws = this.socket
    this.socket = undefined
    if (closeSocket && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try { ws.close(1000, 'client stop') } catch {}
    }
    // 立即结束所有未决请求，避免调用方卡死直到超时
    for (const [reqId, item] of this.pending) {
      clearTimeout(item.timer)
      item.cleanupAbort?.()
      item.reject(new Error(`企业微信长连接已断开，请求 ${item.cmd} 未完成`))
      this.pending.delete(reqId)
    }
  }

  private nextDelay(): number {
    const delay = this.backoff[Math.min(this.attempt, this.backoff.length - 1)]
    this.attempt++
    return delay
  }

  private redact(message: string): string {
    return redactSecrets(message, [this.options.secret])
  }
}

/**
 * 一次性连接测试：建立临时 WebSocket → 发送 `aibot_subscribe` 验证 `errcode === 0` → 干净关闭。
 */
export async function testWecomConnection(
  ctx: Context,
  options: { botId: string; secret: string; wsUrl: string; timeout?: number },
): Promise<{ latency: number }> {
  const started = Date.now()
  const timeout = options.timeout ?? DEFAULT_REQUEST_TIMEOUT
  const client = new WecomClient(
    ctx,
    {
      botId: options.botId,
      secret: options.secret,
      wsUrl: options.wsUrl,
      heartbeatInterval: 60_000,
      requestTimeout: timeout,
    },
    { onCallback: () => {} },
  )
  try {
    await client.connectOnce(AbortSignal.timeout(timeout))
    return { latency: Date.now() - started }
  } finally {
    client.stop()
  }
}
