import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { WsCmd } from '../src/types.js'
import { UPLOAD_CHUNK_SIZE, WecomClient, WecomError } from '../src/ws.js'
import { FakeWecomServer, TEST_BOT_ID, TEST_SECRET } from './fakeWecom.js'

describe('WecomClient WebSocket & 3-step media upload', () => {
  let app: TestApp
  let server: FakeWecomServer

  beforeEach(async () => {
    server = new FakeWecomServer()
    await server.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('authenticates with aibot_subscribe and rejects with WecomError on invalid credentials', async () => {
    const badClient = new WecomClient(
      app.ctx,
      { botId: TEST_BOT_ID, secret: 'wrong_secret', wsUrl: server.wsUrl, heartbeatInterval: 30_000 },
      { onCallback: () => {} },
    )
    const err = await badClient.connectOnce().catch(e => e)
    expect(err).toBeInstanceOf(WecomError)
    expect((err as WecomError).isAuthError()).toBe(true)
    expect((err as WecomError).errcode).toBe(40001)
    badClient.stop()

    const okClient = new WecomClient(
      app.ctx,
      { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl, heartbeatInterval: 30_000 },
      { onCallback: () => {} },
    )
    await okClient.connectOnce()
    expect(okClient.isConnected).toBe(true)
    const subs = await server.waitFor(WsCmd.SUBSCRIBE, 2)
    expect(subs[1].body).toEqual({ bot_id: TEST_BOT_ID, secret: TEST_SECRET })
    okClient.stop()
  })

  it('sends periodic ping heartbeats and reconnects automatically after server drop', async () => {
    let authedCount = 0
    let reconnectingCount = 0
    const client = new WecomClient(
      app.ctx,
      {
        botId: TEST_BOT_ID,
        secret: TEST_SECRET,
        wsUrl: server.wsUrl,
        heartbeatInterval: 1_000,
        backoffMs: [50, 100],
      },
      {
        onCallback: () => {},
        onAuthenticated: () => { authedCount++ },
        onReconnecting: () => { reconnectingCount++ },
      },
    )

    const controller = new AbortController()
    await client.connectOnce(controller.signal)
    const loop = client.runLoop(controller.signal)

    // Wait for at least 1 ping
    const pings = await server.waitFor(WsCmd.PING, 1, 3000)
    expect(pings.length).toBeGreaterThanOrEqual(1)

    // Simulate drop -> should auto-reconnect with backoff
    server.dropAll(1012, 'restart')
    await server.waitFor(WsCmd.SUBSCRIBE, 2, 3000)
    // Wait for client to process the 2nd subscribe ACK
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000
      const check = () => {
        if (authedCount >= 2) return resolve()
        if (Date.now() > deadline) return reject(new Error('timed out waiting for 2nd auth'))
        setTimeout(check, 20)
      }
      check()
    })
    expect(authedCount).toBe(2)
    expect(reconnectingCount).toBeGreaterThanOrEqual(1)

    controller.abort()
    client.stop()
    await loop
  })

  it('closes and reconnects when consecutive heartbeats time out', async () => {
    let authedCount = 0
    // Ignore pings on first socket, reply on second socket
    server.handlers[WsCmd.PING] = (_frame, conn) => (conn.id === 1 ? null : { errcode: 0, errmsg: 'ok' })

    const client = new WecomClient(
      app.ctx,
      {
        botId: TEST_BOT_ID,
        secret: TEST_SECRET,
        wsUrl: server.wsUrl,
        heartbeatInterval: 1_000,
        backoffMs: [50, 100],
      },
      {
        onCallback: () => {},
        onAuthenticated: () => { authedCount++ },
      },
    )

    const controller = new AbortController()
    await client.connectOnce(controller.signal)
    const loop = client.runLoop(controller.signal)

    // 2 missed pings (~2s + timeout) should force reconnect & 2nd subscribe
    await server.waitFor(WsCmd.SUBSCRIBE, 2, 6000)
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000
      const check = () => {
        if (authedCount >= 2) return resolve()
        if (Date.now() > deadline) return reject(new Error('timed out waiting for reconnect auth'))
        setTimeout(check, 20)
      }
      check()
    })
    expect(authedCount).toBe(2)

    controller.abort()
    client.stop()
    await loop
  })

  it('correlates responses by req_id and fails on timeout', async () => {
    const client = new WecomClient(
      app.ctx,
      { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl, heartbeatInterval: 30_000, requestTimeout: 300 },
      { onCallback: () => {} },
    )
    await client.connectOnce()

    // Concurrent requests resolve independently
    const [r1, r2] = await Promise.all([
      client.request(WsCmd.SEND_MSG, { chatid: 'u1', chat_type: 1, msgtype: 'markdown', markdown: { content: 'a' } }),
      client.request(WsCmd.SEND_MSG, { chatid: 'u2', chat_type: 1, msgtype: 'markdown', markdown: { content: 'b' } }),
    ])
    expect(r1.headers?.req_id).not.toBe(r2.headers?.req_id)

    // Unanswered command triggers timeout
    server.handlers[WsCmd.SEND_MSG] = () => null
    await expect(client.request(WsCmd.SEND_MSG, { chatid: 'u3' }, { timeout: 150 })).rejects.toThrow(/响应超时/)

    client.stop()
  })

  it('uploads multi-chunk (>512KB) media serially via init -> chunk -> finish with MD5 verification', async () => {
    const client = new WecomClient(
      app.ctx,
      { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl, heartbeatInterval: 30_000 },
      { onCallback: () => {} },
    )
    await client.connectOnce()

    // 2.3 chunks = ~1.2 MB
    const payload = Buffer.alloc(UPLOAD_CHUNK_SIZE * 2 + 12345)
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff

    const result = await client.uploadMedia(payload, { type: 'file', filename: 'report.pdf' })
    expect(result.media_id).toMatch(/^MEDIA_/)

    const uploadCmds = server.frames
      .filter(f => f.cmd.startsWith('aibot_upload_media_'))
      .map(f => ({ cmd: f.cmd, chunkIndex: f.body?.chunk_index }))

    expect(uploadCmds).toEqual([
      { cmd: WsCmd.UPLOAD_MEDIA_INIT, chunkIndex: undefined },
      { cmd: WsCmd.UPLOAD_MEDIA_CHUNK, chunkIndex: 0 },
      { cmd: WsCmd.UPLOAD_MEDIA_CHUNK, chunkIndex: 1 },
      { cmd: WsCmd.UPLOAD_MEDIA_CHUNK, chunkIndex: 2 },
      { cmd: WsCmd.UPLOAD_MEDIA_FINISH, chunkIndex: undefined },
    ])

    const saved = server.uploadedMedia.get(result.media_id)!
    expect(saved.filename).toBe('report.pdf')
    expect(saved.type).toBe('file')
    expect(saved.data.equals(payload)).toBe(true)

    client.stop()
  })
})
