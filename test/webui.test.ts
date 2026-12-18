import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { WECOM_API_PREFIX } from '../src/testRoute.js'
import { FakeWecomServer, TEST_BOT_ID, TEST_SECRET } from './fakeWecom.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useId: () => 'id-1',
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({ value: null, setValue: () => {}, schema: null, error: '', errors: {}, saving: false, save: async () => true, clearSecret: () => {} }),
  usePluginContext: () => ({}),
  usePlugins: () => [],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('WebUI sidebar page module & flat Config schema', () => {
  it('exposes a flat object Config schema with expected fields and defaults', () => {
    const json = plugin.Config.toJSON() as { type?: string; dict?: Record<string, unknown>; uid?: number; refs?: Record<string, { type?: string; dict?: Record<string, unknown> }> }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'botId', 'secret', 'wsUrl', 'heartbeatInterval', 'mediaMaxSize', 'mediaCacheDays',
    ])

    const defaults = plugin.Config({})
    expect(defaults).toEqual({
      botId: '',
      secret: '',
      wsUrl: 'wss://openws.work.weixin.qq.com',
      heartbeatInterval: 30_000,
      mediaMaxSize: 20 * 1024 * 1024,
      mediaCacheDays: 7,
    })
  })

  it('registers sidebar settings page and custom config editor matching package.json metadata', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.llbot.title).toBe('企业微信')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.files).toContain('webui')
    expect(pkg.dependencies).toBeUndefined()

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: unknown[] = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: unknown) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(typeof editors[0]).toBe('function')
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'wecom',
      title: '企业微信',
      icon: 'message-square',
      order: 12,
      settings: true,
    })
    expect(typeof pages[0].component).toBe('function')
  })
})

describe('connection test route (/api/wecom/test)', () => {
  let app: TestApp
  let server: FakeWecomServer
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    server = new FakeWecomServer()
    await server.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const webuiServer: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', webuiServer)
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  async function postTest(body?: unknown, path = `${WECOM_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(WECOM_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before credentials are saved, verifies aibot_subscribe, and cleanly closes the test socket', async () => {
    await app.ctx.plugin(plugin, { botId: '', secret: '' })
    const res = await postTest({
      config: { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl },
    })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: { botId: TEST_BOT_ID, wsUrl: server.wsUrl },
    })
    expect(typeof res.json.data.latency).toBe('number')

    // Confirm test socket was cleanly closed on the server
    await server.waitForCondition(() => server.activeCount === 0, 2000)
    expect(server.closedConnections).toBeGreaterThanOrEqual(1)
  })

  it('reuses masked saved secret when origin matches and blocks sending it to a changed wsUrl origin', async () => {
    await app.ctx.plugin(plugin, { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl })

    const ok = await postTest({ config: { botId: TEST_BOT_ID, secret: '********', wsUrl: server.wsUrl } })
    expect(ok.status).toBe(200)
    expect(ok.json.success).toBe(true)

    const okTagged = await postTest({ config: { botId: TEST_BOT_ID, secret: '********#1', wsUrl: server.wsUrl } })
    expect(okTagged.status).toBe(200)
    expect(okTagged.json.success).toBe(true)

    const changed = await postTest({ config: { botId: TEST_BOT_ID, secret: '********', wsUrl: 'wss://evil.example.com/ws' } })
    expect(changed.status).toBe(400)
    expect(changed.json.success).toBe(false)
    expect(changed.json.message).toContain('长连接地址已改变')
  })

  it('validates input, reports auth error, redacts secret on failure, and checks HTTP method/path', async () => {
    await app.ctx.plugin(plugin, { botId: '', secret: '' })

    expect((await postTest({ config: { botId: '', secret: TEST_SECRET, wsUrl: server.wsUrl } })).status).toBe(400)
    expect((await postTest({ config: { botId: TEST_BOT_ID, secret: '', wsUrl: server.wsUrl } })).status).toBe(400)
    expect((await postTest({ config: { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: 'https://not-ws.example.com' } })).status).toBe(400)

    const wrongCreds = await postTest({ config: { botId: TEST_BOT_ID, secret: 'wrong_sec_leak_check', wsUrl: server.wsUrl } })
    expect(wrongCreds.status).toBe(400)
    expect(wrongCreds.json.message).toContain('企业微信认证失败')
    expect(wrongCreds.json.message).not.toContain('wrong_sec_leak_check')

    const unreachable = await postTest({ config: { botId: TEST_BOT_ID, secret: 'unreachable_secret_xyz', wsUrl: 'ws://127.0.0.1:1' } })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain('unreachable_secret_xyz')

    expect((await postTest(undefined, `${WECOM_API_PREFIX}/other`, 'POST')).status).toBe(404)
    expect((await postTest(undefined, `${WECOM_API_PREFIX}/test`, 'GET')).status).toBe(405)
  })

  it('shares the route across multiple entries and hands off on disposal', async () => {
    const first = app.ctx.plugin(plugin, { botId: '', secret: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, { botId: TEST_BOT_ID, secret: TEST_SECRET, wsUrl: server.wsUrl })
    await second
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(WECOM_API_PREFIX)).toBe(true)

    const res = await postTest({ config: { botId: TEST_BOT_ID, secret: '********', wsUrl: server.wsUrl } })
    expect(res.status).toBe(200)
    expect(res.json.data.botId).toBe(TEST_BOT_ID)

    await second.dispose()
    expect(routes.has(WECOM_API_PREFIX)).toBe(false)
  })

  it('removes the route if startup fails on invalid credentials', async () => {
    await expect(app.ctx.plugin(plugin, {
      botId: TEST_BOT_ID,
      secret: 'bad_secret',
      wsUrl: server.wsUrl,
    })).rejects.toThrow('企业微信认证失败')
    expect(routes.has(WECOM_API_PREFIX)).toBe(false)
  })
})
