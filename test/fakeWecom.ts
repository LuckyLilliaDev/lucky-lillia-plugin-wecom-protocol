import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WsCmd, type WsCallbackFrame, type WsRequestFrame } from '../src/types.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const TEST_BOT_ID = 'aibot_test_001'
export const TEST_SECRET = 'sec_super_secret_token_987654'

/** 生成 32 字节随机 AES Key 的 Base64 字符串（可选去尾 `=` 测试 43 位兼容） */
export function makeAesKey(stripEquals = false): string {
  const b64 = randomBytes(32).toString('base64')
  return stripEquals ? b64.replace(/=+$/, '') : b64
}

/** 模拟企业微信 AES-256-CBC 加密媒体（支持 16 字节或企微 32 字节 PKCS#7 块填充） */
export function encryptWecomMedia(plain: Buffer, aeskey: string, blockSize: 16 | 32 = 32): Buffer {
  const paddedKey = aeskey.length % 4 === 0 ? aeskey : aeskey + '='.repeat(4 - (aeskey.length % 4))
  const key = Buffer.from(paddedKey, 'base64')
  const iv = key.subarray(0, 16)
  const padLen = blockSize - (plain.length % blockSize)
  const padding = Buffer.alloc(padLen, padLen)
  const input = Buffer.concat([plain, padding])
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  cipher.setAutoPadding(false)
  return Buffer.concat([cipher.update(input), cipher.final()])
}

export interface RecordedFrame {
  cmd: string
  reqId: string
  body: any
  socketId: number
}

interface UploadSession {
  type: string
  filename: string
  totalSize: number
  totalChunks: number
  md5: string
  chunks: Map<number, Buffer>
}

/** 极简 RFC 6455 单连接包装（零依赖，完整支持 <126 / 16-bit / 64-bit 负载长度） */
class FakeWsConnection {
  private buf = Buffer.alloc(0)
  closed = false

  constructor(
    readonly id: number,
    private readonly socket: Duplex,
    private readonly onText: (text: string) => void,
    private readonly onClosed: (code: number) => void,
  ) {
    socket.on('data', chunk => this.onData(chunk as Buffer))
    socket.on('close', () => {
      if (!this.closed) {
        this.closed = true
        this.onClosed(1006)
      }
    })
    socket.on('error', () => {
      if (!this.closed) {
        this.closed = true
        this.onClosed(1006)
      }
    })
  }

  sendJson(payload: unknown): void {
    if (this.closed) return
    const data = Buffer.from(JSON.stringify(payload), 'utf8')
    this.sendRawFrame(0x1, data)
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    this.closed = true
    const reasonBuf = Buffer.from(reason, 'utf8')
    const payload = Buffer.alloc(2 + reasonBuf.length)
    payload.writeUInt16BE(code, 0)
    reasonBuf.copy(payload, 2)
    try {
      this.sendRawFrame(0x8, payload)
      this.socket.end()
    } catch {}
    this.onClosed(code)
  }

  private sendRawFrame(opcode: number, payload: Buffer): void {
    const len = payload.length
    let header: Buffer
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, len])
    } else if (len < 65536) {
      header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.alloc(10)
      header[0] = 0x80 | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    this.socket.write(Buffer.concat([header, payload]))
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk])
    while (this.buf.length >= 2) {
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2
      if (payloadLen === 126) {
        if (this.buf.length < 4) return
        payloadLen = this.buf.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buf.length < 10) return
        payloadLen = Number(this.buf.readBigUInt64BE(2))
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      const frameLen = offset + maskLen + payloadLen
      if (this.buf.length < frameLen) return

      const payload = Buffer.alloc(payloadLen)
      if (masked) {
        const mask = this.buf.subarray(offset, offset + 4)
        const data = this.buf.subarray(offset + 4, frameLen)
        for (let i = 0; i < payloadLen; i++) payload[i] = data[i] ^ mask[i & 3]
      } else {
        this.buf.copy(payload, 0, offset, frameLen)
      }
      this.buf = this.buf.subarray(frameLen)

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        if (!this.closed) {
          this.closed = true
          try {
            this.sendRawFrame(0x8, payload.subarray(0, 2))
            this.socket.end()
          } catch {}
          this.onClosed(code)
        }
        return
      }
      if (opcode === 0x9) {
        this.sendRawFrame(0xa, payload)
        continue
      }
      if (opcode === 0x1) {
        this.onText(payload.toString('utf8'))
      }
    }
  }
}

/**
 * 本地 127.0.0.1:0 模拟企业微信智能机器人 WebSocket 长连接与加密媒体 HTTP 服务。
 */
export class FakeWecomServer {
  private server: Server
  private connections = new Set<FakeWsConnection>()
  private nextSocketId = 1
  private nextUploadId = 1
  private nextMediaId = 1
  private uploads = new Map<string, UploadSession>()

  wsUrl = ''
  httpBase = ''
  frames: RecordedFrame[] = []
  uploadedMedia = new Map<string, { type: string; filename: string; data: Buffer; md5: string }>()
  httpFiles = new Map<string, { body: Buffer; contentType?: string; filename?: string }>()
  totalConnections = 0
  closedConnections = 0

  /** 可自定义每个命令的响应，返回 null 表示故意不回应（用于测试超时/心跳丢失） */
  handlers: Record<string, (frame: WsRequestFrame, conn: FakeWsConnection) => Record<string, unknown> | null | undefined> = {}

  /** 若为 true，新连接认证成功时按企微单连接策略顶替旧连接 */
  enforceSingleConnection = false

  private waiters: Array<{ predicate: () => boolean; resolve: () => void }> = []

  constructor(
    public expectedBotId = TEST_BOT_ID,
    public expectedSecret = TEST_SECRET,
  ) {
    this.server = createServer((req, res) => this.handleHttp(req, res))
    this.server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = this.server.address() as { port: number }
    this.wsUrl = `ws://127.0.0.1:${addr.port}/ws`
    this.httpBase = `http://127.0.0.1:${addr.port}`
  }

  async stop(): Promise<void> {
    for (const conn of [...this.connections]) conn.close(1001, 'server stop')
    this.connections.clear()
    await new Promise<void>((resolve) => this.server.close(() => resolve()))
  }

  get activeCount(): number {
    return this.connections.size
  }

  /** 向当前活跃连接推送 `aibot_msg_callback` 或 `aibot_event_callback` 帧 */
  pushCallback(frame: WsCallbackFrame): void {
    const conn = [...this.connections].at(-1)
    if (!conn) throw new Error('FakeWecomServer: 没有活跃连接可推送')
    conn.sendJson(frame)
  }

  /** 主动关闭全部当前连接，模拟网络闪断 */
  dropAll(code = 1006, reason = 'network drop'): void {
    for (const conn of [...this.connections]) conn.close(code, reason)
  }

  /** 注册一个加密媒体文件并返其下载地址 */
  registerEncryptedMedia(pathKey: string, plain: Buffer, aeskey: string, options?: { blockSize?: 16 | 32; contentType?: string; filename?: string }): string {
    const encrypted = encryptWecomMedia(plain, aeskey, options?.blockSize ?? 32)
    this.httpFiles.set(pathKey, {
      body: encrypted,
      contentType: options?.contentType ?? 'application/octet-stream',
      filename: options?.filename,
    })
    return `${this.httpBase}/media/${pathKey}?sig=signed_secret_query`
  }

  waitFor(cmd: string, count = 1, timeoutMs = 4000): Promise<RecordedFrame[]> {
    const match = () => this.frames.filter(f => f.cmd === cmd)
    if (match().length >= count) return Promise.resolve(match())
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待命令 ${cmd} (${count}) 超时，当前收到 ${match().length}`)), timeoutMs)
      this.waiters.push({
        predicate: () => match().length >= count,
        resolve: () => {
          clearTimeout(timer)
          resolve(match())
        },
      })
    })
  }

  waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
    if (predicate()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待条件超时')), timeoutMs)
      this.waiters.push({
        predicate,
        resolve: () => {
          clearTimeout(timer)
          resolve()
        },
      })
    })
  }

  private notifyWaiters(): void {
    const kept: typeof this.waiters = []
    for (const w of this.waiters) {
      if (w.predicate()) w.resolve()
      else kept.push(w)
    }
    this.waiters = kept
  }

  private handleHttp(req: IncomingMessage, res: import('node:http').ServerResponse): void {
    const url = new URL(req.url || '/', this.httpBase)
    const key = url.pathname.replace(/^\/media\//, '')
    const file = this.httpFiles.get(key)
    if (!file) {
      res.statusCode = 404
      res.end('Not Found')
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', file.contentType ?? 'application/octet-stream')
    if (file.filename) {
      res.setHeader('content-disposition', `attachment; filename="${file.filename}"`)
    }
    res.end(file.body)
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, _head: Buffer): void {
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.destroy()
      return
    }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))

    const id = this.nextSocketId++
    this.totalConnections++
    const conn = new FakeWsConnection(
      id,
      socket,
      text => this.onClientText(conn, text),
      () => {
        this.connections.delete(conn)
        this.closedConnections++
        this.notifyWaiters()
      },
    )
    this.connections.add(conn)
    this.notifyWaiters()
  }

  private onClientText(conn: FakeWsConnection, text: string): void {
    const frame = JSON.parse(text) as WsRequestFrame
    const reqId = frame.headers?.req_id ?? ''
    this.frames.push({ cmd: frame.cmd, reqId, body: frame.body, socketId: conn.id })

    const custom = this.handlers[frame.cmd]
    if (custom) {
      const response = custom(frame, conn)
      if (response !== null && response !== undefined) {
        conn.sendJson({ headers: { req_id: reqId }, ...response })
      }
      this.notifyWaiters()
      return
    }

    const reply = (errcode: number, errmsg: string, body?: unknown) => {
      conn.sendJson({ headers: { req_id: reqId }, errcode, errmsg, ...(body !== undefined ? { body } : {}) })
    }

    switch (frame.cmd) {
      case WsCmd.SUBSCRIBE: {
        const body = (frame.body ?? {}) as { bot_id?: string; secret?: string }
        if (body.bot_id !== this.expectedBotId || body.secret !== this.expectedSecret) {
          reply(40001, 'invalid bot_id or secret')
          break
        }
        if (this.enforceSingleConnection) {
          for (const other of [...this.connections]) {
            if (other !== conn) {
              other.sendJson({
                cmd: WsCmd.EVENT_CALLBACK,
                headers: { req_id: `kick_${Date.now()}` },
                body: { aibotid: this.expectedBotId, msgtype: 'event', event: { eventtype: 'disconnected_event' } },
              })
              other.close(4002, 'replaced by new connection')
            }
          }
        }
        reply(0, 'ok')
        break
      }
      case WsCmd.PING:
        reply(0, 'ok')
        break
      case WsCmd.UPLOAD_MEDIA_INIT: {
        const body = frame.body as { type: string; filename: string; total_size: number; total_chunks: number; md5: string }
        const uploadId = `up_${this.nextUploadId++}`
        this.uploads.set(uploadId, {
          type: body.type,
          filename: body.filename,
          totalSize: body.total_size,
          totalChunks: body.total_chunks,
          md5: body.md5,
          chunks: new Map(),
        })
        reply(0, 'ok', { upload_id: uploadId })
        break
      }
      case WsCmd.UPLOAD_MEDIA_CHUNK: {
        const body = frame.body as { upload_id: string; chunk_index: number; base64_data: string }
        const session = this.uploads.get(body.upload_id)
        if (!session) {
          reply(846615, 'invalid upload_id')
          break
        }
        session.chunks.set(body.chunk_index, Buffer.from(body.base64_data, 'base64'))
        reply(0, 'ok')
        break
      }
      case WsCmd.UPLOAD_MEDIA_FINISH: {
        const body = frame.body as { upload_id: string }
        const session = this.uploads.get(body.upload_id)
        if (!session) {
          reply(846615, 'invalid upload_id')
          break
        }
        if (session.chunks.size !== session.totalChunks) {
          reply(846616, 'not all chunks received')
          break
        }
        const ordered: Buffer[] = []
        for (let i = 0; i < session.totalChunks; i++) ordered.push(session.chunks.get(i)!)
        const merged = Buffer.concat(ordered)
        const actualMd5 = createHash('md5').update(merged).digest('hex')
        if (merged.length !== session.totalSize || actualMd5 !== session.md5) {
          reply(846617, 'md5 or size mismatch')
          break
        }
        const mediaId = `MEDIA_${this.nextMediaId++}`
        this.uploadedMedia.set(mediaId, {
          type: session.type,
          filename: session.filename,
          data: merged,
          md5: actualMd5,
        })
        this.uploads.delete(body.upload_id)
        reply(0, 'ok', { type: session.type, media_id: mediaId, created_at: Math.floor(Date.now() / 1000) })
        break
      }
      case WsCmd.RESPOND_MSG:
      case WsCmd.RESPOND_WELCOME_MSG:
      case WsCmd.RESPOND_UPDATE_MSG:
        reply(0, 'ok')
        break
      case WsCmd.SEND_MSG:
        reply(0, 'ok', { msgid: `sent_${this.frames.length}` })
        break
      default:
        reply(0, 'ok')
    }
    this.notifyWaiters()
  }
}
