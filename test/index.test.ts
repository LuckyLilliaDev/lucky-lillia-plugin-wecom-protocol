import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type Bot, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { decodeMsgCallback, decodeText } from '../src/decode.js'
import { splitMarkdownByBytes } from '../src/encode.js'
import { parseChannel } from '../src/ids.js'
import { WsCmd } from '../src/types.js'
import { FakeWecomServer, makeAesKey, TEST_BOT_ID, TEST_SECRET } from './fakeWecom.js'

const nowSec = () => Math.floor(Date.now() / 1000)

describe('decoding & encoding unit helpers', () => {
  it('parses single vs group channels consistently', () => {
    expect(parseChannel('private:zhangsan')).toEqual({ chatid: 'zhangsan', chatType: 1, isDirect: true })
    expect(parseChannel('wrGroup123')).toEqual({ chatid: 'wrGroup123', chatType: 2, isDirect: false })
  })

  it('decodes @bot mentions in group messages (including \\u2005 space) without mangling DM text', () => {
    const groupEls = decodeText('@智能助手\u2005/help', { selfId: TEST_BOT_ID }, { isGroup: true })
    expect(groupEls.join('')).toBe(`<at id="${TEST_BOT_ID}" name="智能助手"/> /help`)

    const explicitEls = decodeText(`hello @${TEST_BOT_ID} ping`, { selfId: TEST_BOT_ID }, { isGroup: false })
    expect(explicitEls.join('')).toBe(`hello <at id="${TEST_BOT_ID}" name="${TEST_BOT_ID}"/> ping`)

    const dmEls = decodeText('@alice hello', { selfId: TEST_BOT_ID }, { isGroup: false })
    expect(dmEls.join('')).toBe('@alice hello')
  })

  it('places <quote> first in decoded message content', async () => {
    const ev = await decodeMsgCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_quote_1' },
      body: {
        msgid: 'm_q1',
        aibotid: TEST_BOT_ID,
        chatid: 'grp_1',
        chattype: 'group',
        create_time: nowSec(),
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: '@小助手 总结一下' },
        quote: {
          msgid: 'm_orig',
          msgtype: 'text',
          text: { content: '原始消息' },
        },
      },
    }, { selfId: TEST_BOT_ID })

    expect(ev.message?.content).toBe(`<quote id="m_orig">原始消息</quote><at id="${TEST_BOT_ID}" name="小助手"/> 总结一下`)
    expect(ev.message?.quote).toEqual({ id: 'm_orig', content: '原始消息' })
  })

  it('splits long UTF-8 markdown respecting byte limits and newlines', () => {
    const text = '第一行中文内容\n第二行中文内容\n第三行中文内容'
    const chunks = splitMarkdownByBytes(text, 25)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(25)
    }
    expect(chunks.join('\n')).toBe(text)
  })
})

describe('WeCom protocol plugin Satori integration', () => {
  let app: TestApp
  let server: FakeWecomServer

  beforeEach(async () => {
    server = new FakeWecomServer()
    await server.start()
    app = await createTestApp()
    const webuiServer: WebUIServer = { route: () => () => {} }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function load(extra: Record<string, unknown> = {}): Promise<Bot> {
    await app.ctx.plugin(plugin, {
      botId: TEST_BOT_ID,
      secret: TEST_SECRET,
      wsUrl: server.wsUrl,
      heartbeatInterval: 30_000,
      mediaMaxSize: 20 * 1024 * 1024,
      ...extra,
    })
    const bot = [...app.ctx.bots].find(b => b.platform === 'wecom')!
    expect(bot).toBeDefined()
    return bot
  }

  function collect(type?: string) {
    const sessions: Session[] = []
    app.ctx.on('bot/session', (session) => {
      if (!type || session.type === type) sessions.push(session)
    })
    return sessions
  }

  async function until(check: () => boolean, timeout = 3000) {
    const deadline = Date.now() + timeout
    while (!check()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for condition')
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  it('registers bot features, receives DM & group messages, emits internal events, and replies via aibot_respond_msg', async () => {
    const bot = await load()
    expect(bot.sid).toBe(`wecom:${TEST_BOT_ID}`)
    expect(bot.features).toEqual([
      'guild.plain',
      'message.markdown',
      'message.card',
      'message.button',
      'message.stream',
    ])

    const internals = collect('internal')
    app.ctx.on('bot/message', async (session, next) => {
      if (session.stripped.content === 'ping') {
        await session.reply(h('b', {}, 'pong'))
        return
      }
      return next()
    })

    // 1. DM message
    const dmSessions = collect('message-created')
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_dm_1' },
      body: {
        msgid: 'msg_dm_1',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'zhangsan' },
        msgtype: 'text',
        text: { content: 'ping' },
      },
    })

    const [dmReply] = await server.waitFor(WsCmd.RESPOND_MSG, 1)
    expect(dmReply.reqId).toBe('req_dm_1')
    expect(dmReply.body).toMatchObject({
      msgtype: 'stream',
      stream: { finish: true, content: '**pong**' },
    })
    expect(dmSessions[0].channelId).toBe('private:zhangsan')
    expect(dmSessions[0].isDirect).toBe(true)
    expect(dmSessions[0].guildId).toBeUndefined()
    expect(internals.some(s => s.event._type === 'wecom/aibot_msg_callback')).toBe(true)

    // 2. Group @bot + quote message
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_grp_1' },
      body: {
        msgid: 'msg_grp_1',
        aibotid: TEST_BOT_ID,
        chatid: 'chat_group_99',
        chattype: 'group',
        create_time: nowSec(),
        from: { userid: 'lisi' },
        msgtype: 'text',
        text: { content: '@企微助手\u2005ping' },
        quote: { msgid: 'q_0', msgtype: 'text', text: { content: '前置上下文' } },
      },
    })

    const replies = await server.waitFor(WsCmd.RESPOND_MSG, 2)
    expect(replies[1].reqId).toBe('req_grp_1')
    expect(replies[1].body.stream.finish).toBe(true)
    expect(dmSessions[1].channelId).toBe('chat_group_99')
    expect(dmSessions[1].guildId).toBe('chat_group_99')
    expect(dmSessions[1].isDirect).toBe(false)
    expect(dmSessions[1].stripped.atSelf).toBe(true)
    expect(dmSessions[1].stripped.content).toBe('ping')
  })

  it('decrypts inbound image, file, video, voice, and mixed messages into local file:// URLs without leaking aeskey', async () => {
    await load()
    const sessions = collect('message-created')

    const aesImg = makeAesKey(true)
    const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('secret-image')])
    const imgUrl = server.registerEncryptedMedia('in_img.bin', pngBytes, aesImg, { blockSize: 32 })

    const aesFile = makeAesKey(false)
    const pdfBytes = Buffer.from('%PDF-1.7 hello world')
    const fileUrl = server.registerEncryptedMedia('in_doc.bin', pdfBytes, aesFile, { blockSize: 16 })

    // Mixed text + image + file
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_mix_1' },
      body: {
        msgid: 'msg_mix_1',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'wangwu' },
        msgtype: 'mixed',
        mixed: {
          msg_item: [
            { msgtype: 'text', text: { content: '请查收：' } },
            { msgtype: 'image', image: { url: imgUrl, aeskey: aesImg } },
            { msgtype: 'file', file: { url: fileUrl, aeskey: aesFile, filename: 'spec.pdf' } },
          ],
        },
      },
    })

    // Voice ASR text message
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_voice_1' },
      body: {
        msgid: 'msg_voice_1',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'wangwu' },
        msgtype: 'voice',
        voice: { content: '明天早上九点开会' },
      },
    })

    await until(() => sessions.length >= 2)

    const mixedEls = sessions[0].elements
    expect(mixedEls[0]).toMatchObject({ type: 'text', attrs: { content: '请查收：' } })
    expect(mixedEls[1].type).toBe('img')
    expect(String(mixedEls[1].attrs.src)).toMatch(/^file:\/\/.*\.png$/)
    expect(String(mixedEls[1].attrs.src)).not.toContain(aesImg)
    expect(await readFile(fileURLToPath(String(mixedEls[1].attrs.src)))).toEqual(pngBytes)

    expect(mixedEls[2].type).toBe('file')
    expect(mixedEls[2].attrs.title).toBe('spec.pdf')
    expect(await readFile(fileURLToPath(String(mixedEls[2].attrs.src)))).toEqual(pdfBytes)

    expect(sessions[1].content).toBe('明天早上九点开会')
  })

  it('uses aibot_send_msg for proactive messages & uploads outbound images/files via 3-step chunked upload', async () => {
    const bot = await load()

    // Proactive private markdown
    await bot.sendPrivateMessage!('zhangsan', h('markdown', {}, '## 每日报告\n**正常**'))
    const [send1] = await server.waitFor(WsCmd.SEND_MSG, 1)
    expect(send1.body).toEqual({
      chatid: 'zhangsan',
      chat_type: 1,
      msgtype: 'markdown',
      markdown: { content: '## 每日报告\n**正常**' },
    })

    // Proactive group image + file
    const imgBuf = Buffer.from('89504e470d0a1a0a0000000d', 'hex')
    await bot.sendMessage('chat_grp_2', [
      h.image('base64://' + imgBuf.toString('base64')),
      h('file', { src: 'base64://' + Buffer.from('hello-file').toString('base64'), title: 'note.txt' }),
    ])
    const sends = await server.waitFor(WsCmd.SEND_MSG, 3)
    expect(sends[1].body.msgtype).toBe('image')
    expect(sends[1].body.chatid).toBe('chat_grp_2')
    expect(sends[1].body.chat_type).toBe(2)
    const imgMediaId = sends[1].body.image.media_id
    expect(server.uploadedMedia.get(imgMediaId)?.data).toEqual(imgBuf)

    expect(sends[2].body.msgtype).toBe('file')
    const fileMediaId = sends[2].body.file.media_id
    expect(server.uploadedMedia.get(fileMediaId)?.filename).toBe('note.txt')
    expect(server.uploadedMedia.get(fileMediaId)?.data.toString()).toBe('hello-file')
  })

  it('supports native <markdown stream> incremental replies and bot.internal streaming / card APIs', async () => {
    const bot = await load()
    const sessions = collect('message-created')

    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_stream_1' },
      body: {
        msgid: 'm_s1',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: '写一首诗' },
      },
    })
    await until(() => sessions.length >= 1)

    const session = sessions[0]
    await session.send(h('markdown', { stream: true }, '第一句，'))
    await session.send(h('markdown', { stream: 'end' }, '第二句。'))

    const streamReplies = await server.waitFor(WsCmd.RESPOND_MSG, 2)
    expect(streamReplies[0].reqId).toBe('req_stream_1')
    expect(streamReplies[1].reqId).toBe('req_stream_1')
    // Same stream id, accumulated full content, finish false -> true
    expect(streamReplies[0].body.stream.id).toBe(streamReplies[1].body.stream.id)
    expect(streamReplies[0].body.stream).toMatchObject({ finish: false, content: '第一句，' })
    expect(streamReplies[1].body.stream).toMatchObject({ finish: true, content: '第一句，第二句。' })

    // Explicit bot.internal APIs
    const wecom = internalOf(bot, 'wecom')!
    expect(wecom).toBeDefined()
    await wecom.respondStream('req_custom', 'st_99', '思考中…', false)
    await wecom.respondStream('req_custom', 'st_99', '最终答案', true)
    await wecom.updateCard('req_card_ev', { card_type: 'text_notice', main_title: { title: '已处理' } })

    const allResponds = await server.waitFor(WsCmd.RESPOND_MSG, 4)
    expect(allResponds[2].body.stream).toEqual({ id: 'st_99', finish: false, content: '思考中…' })
    expect(allResponds[3].body.stream).toEqual({ id: 'st_99', finish: true, content: '最终答案' })

    const [updated] = await server.waitFor(WsCmd.RESPOND_UPDATE_MSG, 1)
    expect(updated.reqId).toBe('req_card_ev')
    expect(updated.body).toMatchObject({
      response_type: 'update_template_card',
      template_card: { card_type: 'text_notice', main_title: { title: '已处理' } },
    })
  })

  it('sends <card> and <button> as template_card and decodes template_card_event interactions', async () => {
    const bot = await load()

    // 1. Link card with image
    await bot.sendMessage('private:alice', h('card', {
      title: '发布通知',
      url: 'https://example.com/release',
      desc: 'v1.0 已上线',
      image: 'https://example.com/cover.png',
    }))
    const [cardSend] = await server.waitFor(WsCmd.SEND_MSG, 1)
    expect(cardSend.body.msgtype).toBe('template_card')
    expect(cardSend.body.template_card).toMatchObject({
      card_type: 'news_notice',
      main_title: { title: '发布通知', desc: 'v1.0 已上线' },
      card_image: { url: 'https://example.com/cover.png' },
      card_action: { type: 1, url: 'https://example.com/release' },
    })

    // 2. Interactive buttons (action + command)
    await bot.sendMessage('chat_grp_btn', [
      '请选择操作',
      h('button', { type: 'action', id: 'approve:42' }, '同意'),
      h('button', { text: '/sign' }, '签到'),
    ])
    const sends = await server.waitFor(WsCmd.SEND_MSG, 2)
    const buttons = sends[1].body.template_card.button_list
    expect(sends[1].body.template_card.card_type).toBe('button_interaction')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).toMatchObject({ text: '同意', key: 'approve:42' })
    const cmdKey = buttons[1].key

    // 3. Action button click -> interaction/button
    const btnSessions = collect('interaction/button')
    const msgSessions = collect('message-created')
    server.pushCallback({
      cmd: WsCmd.EVENT_CALLBACK,
      headers: { req_id: 'req_ev_1' },
      body: {
        msgid: 'ev_1',
        create_time: nowSec(),
        aibotid: TEST_BOT_ID,
        chatid: 'chat_grp_btn',
        chattype: 'group',
        from: { userid: 'alice' },
        msgtype: 'event',
        event: {
          eventtype: 'template_card_event',
          template_card_event: {
            card_type: 'button_interaction',
            event_key: 'approve:42',
            task_id: 'task_1',
            response_code: 'rc_1',
          },
        },
      },
    })

    await until(() => btnSessions.length >= 1)
    expect(btnSessions[0].event.button?.id).toBe('approve:42')
    expect(JSON.parse(btnSessions[0].event.button!.data!)).toMatchObject({ task_id: 'task_1', response_code: 'rc_1' })
    expect(btnSessions[0].guildId).toBe('chat_grp_btn')

    // 4. Command button click -> synthetic message-created with `/sign`
    server.pushCallback({
      cmd: WsCmd.EVENT_CALLBACK,
      headers: { req_id: 'req_ev_2' },
      body: {
        msgid: 'ev_2',
        create_time: nowSec(),
        aibotid: TEST_BOT_ID,
        chatid: 'chat_grp_btn',
        chattype: 'group',
        from: { userid: 'alice' },
        msgtype: 'event',
        event: {
          eventtype: 'template_card_event',
          template_card_event: {
            card_type: 'button_interaction',
            event_key: cmdKey,
            task_id: 'task_1',
          },
        },
      },
    })
    await until(() => msgSessions.length >= 1)
    expect(msgSessions[0].content).toBe('/sign')
    expect(msgSessions[0].userId).toBe('alice')
  })

  it('drops stale messages older than 5 minutes while preserving interactive card events', async () => {
    await load()
    const msgs = collect('message-created')
    const btns = collect('interaction/button')

    // Stale message (10 minutes ago) -> dropped
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_stale' },
      body: {
        msgid: 'm_stale',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec() - 600,
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: 'stale command' },
      },
    })

    // Fresh message -> kept
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_fresh' },
      body: {
        msgid: 'm_fresh',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec() - 30,
        from: { userid: 'alice' },
        msgtype: 'text',
        text: { content: 'fresh command' },
      },
    })

    // Old card interaction -> still kept
    server.pushCallback({
      cmd: WsCmd.EVENT_CALLBACK,
      headers: { req_id: 'req_old_btn' },
      body: {
        msgid: 'ev_old',
        create_time: nowSec() - 600,
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        from: { userid: 'alice' },
        msgtype: 'event',
        event: {
          eventtype: 'template_card_event',
          template_card_event: { card_type: 'button_interaction', event_key: 'keep_me' },
        },
      },
    })

    await until(() => msgs.length >= 1 && btns.length >= 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(msgs.map(s => s.content)).toEqual(['fresh command'])
    expect(btns[0].event.button?.id).toBe('keep_me')
  })

  it('waits when credentials are empty, throws readable error on auth failure, and retries on unreachable server', async () => {
    // 1. Empty credentials: waits cleanly
    await app.ctx.plugin(plugin, { botId: '', secret: '' })
    expect([...app.ctx.bots].some(b => b.platform === 'wecom')).toBe(false)

    // 2. Wrong credentials: throws readable Chinese error
    await expect(app.ctx.plugin(plugin, {
      botId: TEST_BOT_ID,
      secret: 'bad_secret_value',
      wsUrl: server.wsUrl,
    })).rejects.toThrow(/企业微信认证失败/)

    // 3. Transient network error: registers bot in RECONNECT state
    await app.ctx.plugin(plugin, {
      botId: TEST_BOT_ID,
      secret: TEST_SECRET,
      wsUrl: 'ws://127.0.0.1:1',
    })
    const bot = [...app.ctx.bots].find(b => b.platform === 'wecom')
    expect(bot?.sid).toBe(`wecom:${TEST_BOT_ID}`)
    expect(bot?.status).toBe(4) // RECONNECT
  })

  it('handles enter_chat welcome replies, encrypted video/voice inbound media, and proactive stream gathering', async () => {
    const bot = await load()
    const wecom = internalOf(bot, 'wecom')!
    const internals = collect('internal')
    const msgs = collect('message-created')

    // 1. enter_chat event -> internal event + respondWelcome
    server.pushCallback({
      cmd: WsCmd.EVENT_CALLBACK,
      headers: { req_id: 'req_welcome_1' },
      body: {
        msgid: 'ev_w1',
        create_time: nowSec(),
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        from: { userid: 'newuser' },
        msgtype: 'event',
        event: { eventtype: 'enter_chat' },
      },
    })
    await until(() => internals.some(s => s.event._type === 'wecom/aibot_event_callback'))
    await wecom.respondWelcome('req_welcome_1', { msgtype: 'text', text: { content: '欢迎使用智能助手！' } })
    const [welcome] = await server.waitFor(WsCmd.RESPOND_WELCOME_MSG, 1)
    expect(welcome.reqId).toBe('req_welcome_1')
    expect(welcome.body).toEqual({ msgtype: 'text', text: { content: '欢迎使用智能助手！' } })

    // 2. Inbound encrypted video & encrypted audio voice
    const aes = makeAesKey(true)
    const amrBytes = Buffer.from('#!AMR\nfake-voice-data')
    const voiceUrl = server.registerEncryptedMedia('voice1.bin', amrBytes, aes)
    const mp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom0000')])
    const videoUrl = server.registerEncryptedMedia('vid1.bin', mp4Bytes, aes)

    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_aud_1' },
      body: {
        msgid: 'm_aud',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'alice' },
        msgtype: 'voice',
        voice: { url: voiceUrl, aeskey: aes },
      },
    })
    server.pushCallback({
      cmd: WsCmd.MSG_CALLBACK,
      headers: { req_id: 'req_vid_1' },
      body: {
        msgid: 'm_vid',
        aibotid: TEST_BOT_ID,
        chattype: 'single',
        create_time: nowSec(),
        from: { userid: 'alice' },
        msgtype: 'video',
        video: { url: videoUrl, aeskey: aes, filename: 'clip.mp4' },
      },
    })
    await until(() => msgs.length >= 2)
    expect(msgs[0].elements[0].type).toBe('audio')
    expect(String(msgs[0].elements[0].attrs.src)).toMatch(/^file:\/\/.*\.amr$/)
    expect(msgs[1].elements[0].type).toBe('video')
    expect(msgs[1].elements[0].attrs.title).toBe('clip.mp4')
    expect(String(msgs[1].elements[0].attrs.src)).toMatch(/^file:\/\/.*\.mp4$/)

    // 3. Proactive stream without req_id gathers chunks and sends once via aibot_send_msg
    const dm = await bot.createDirectChannel!('bob')
    expect(dm).toEqual({ id: 'private:bob', type: 1 })
    await bot.sendMessage(dm.id, h('markdown', { stream: true }, 'Part 1 '))
    await bot.sendMessage(dm.id, h('markdown', { stream: 'end' }, 'Part 2'))
    const [proactiveStream] = await server.waitFor(WsCmd.SEND_MSG, 1)
    expect(proactiveStream.body).toEqual({
      chatid: 'bob',
      chat_type: 1,
      msgtype: 'markdown',
      markdown: { content: 'Part 1 Part 2' },
    })

    // 4. Passive reply with image uses aibot_respond_msg after 3-step upload
    const pngBuf = Buffer.from('89504e470d0a1a0a', 'hex')
    await bot.sendMessage('private:alice', h.image('base64://' + pngBuf.toString('base64')), {
      referrer: msgs[1].event.referrer,
    })
    const [imgReply] = await server.waitFor(WsCmd.RESPOND_MSG, 1)
    expect(imgReply.reqId).toBe('req_vid_1')
    expect(imgReply.body.msgtype).toBe('image')
    expect(server.uploadedMedia.get(imgReply.body.image.media_id)?.data).toEqual(pngBuf)
  })
})
