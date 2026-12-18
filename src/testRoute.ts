import type { Context, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { DEFAULT_WS_URL, type Config } from './config.js'
import { redactSecrets } from './crypto.js'
import { parseWsUrl, testWecomConnection, WecomError } from './ws.js'

export const WECOM_API_PREFIX = '/api/wecom'

const TEST_TIMEOUT = 15_000
const SECRET_MASK = /^\*{8}(?:#.*)?$/

interface RouteEntry {
  ctx: Context
  storedConfig: () => Config
}

interface RouteRegistry {
  entries: Map<symbol, RouteEntry>
  owner?: symbol
  dispose?: () => void
}

const registries = new WeakMap<WebUIServer, RouteRegistry>()

/**
 * 注册私有的 `/api/wecom/test` 接口，同一 WebUI Server 下多个企业微信条目共享挂载，
 * 持有者卸载时自动移交至下一个存活条目，直至最后一个条目卸载。
 */
export function registerTestRoute(ctx: Context, storedConfig: () => Config): void {
  const server = ctx.webuiServer
  let registry = registries.get(server)
  if (!registry) {
    registry = { entries: new Map() }
    registries.set(server, registry)
  }
  const id = Symbol('wecom-entry')
  registry.entries.set(id, { ctx, storedConfig })
  if (!registry.owner) mount(server, registry, id)

  ctx.effect(() => () => {
    registry.entries.delete(id)
    if (registry.owner !== id) return
    registry.dispose?.()
    registry.owner = undefined
    registry.dispose = undefined
    const next = registry.entries.keys().next()
    if (!next.done) mount(server, registry, next.value)
    else registries.delete(server)
  })
}

function mount(server: WebUIServer, registry: RouteRegistry, owner: symbol): void {
  registry.owner = owner
  registry.dispose = server.route(WECOM_API_PREFIX, {
    fetch: request => handleApiRequest(registry, request),
  }, { public: false })
}

async function handleApiRequest(registry: RouteRegistry, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  if (pathname !== `${WECOM_API_PREFIX}/test`) {
    return Response.json({ success: false, message: 'Not Found' }, { status: 404 })
  }
  if (request.method !== 'POST') {
    return Response.json({ success: false, message: 'Method Not Allowed' }, { status: 405 })
  }

  const primary = registry.entries.values().next().value
  if (!primary) {
    return Response.json({ success: false, message: '企业微信插件未就绪' }, { status: 503 })
  }

  const body = await request.json().catch(() => undefined) as { config?: unknown } | undefined
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    return Response.json({ success: false, message: '请求参数格式不正确' }, { status: 400 })
  }

  const saved = primary.storedConfig()
  const raw = (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)
    ? body.config
    : saved) as Record<string, unknown>

  const wsUrlInput = typeof raw.wsUrl === 'string' && raw.wsUrl.trim()
    ? raw.wsUrl.trim()
    : DEFAULT_WS_URL
  const wsUrlParsed = parseWsUrl(wsUrlInput)
  if (!wsUrlParsed) {
    return Response.json({ success: false, message: '长连接地址格式不正确，需要 ws:// 或 wss:// 开头' }, { status: 400 })
  }

  const botId = typeof raw.botId === 'string' ? raw.botId.trim() : ''
  const draftSecret = typeof raw.secret === 'string' ? raw.secret.trim() : ''
  let secret = draftSecret

  if (SECRET_MASK.test(draftSecret)) {
    const savedSecret = saved.secret.trim()
    if (!savedSecret) {
      return Response.json({ success: false, message: '未找到已保存的 Secret，请重新填写后再测试' }, { status: 400 })
    }
    const savedWsUrl = parseWsUrl(saved.wsUrl.trim() || DEFAULT_WS_URL)
    if (!savedWsUrl || savedWsUrl.origin !== wsUrlParsed.origin) {
      return Response.json({ success: false, message: '长连接地址已改变，请重新填写 Secret 后再测试' }, { status: 400 })
    }
    secret = savedSecret
  }

  if (!botId) {
    return Response.json({ success: false, message: '请先填写 Bot ID' }, { status: 400 })
  }
  if (!secret) {
    return Response.json({ success: false, message: '请先填写 Secret' }, { status: 400 })
  }

  try {
    const { latency } = await testWecomConnection(primary.ctx, {
      botId,
      secret,
      wsUrl: wsUrlInput,
      timeout: TEST_TIMEOUT,
    })
    return Response.json({
      success: true,
      data: {
        botId,
        wsUrl: wsUrlInput,
        latency,
      },
    })
  } catch (e) {
    if (e instanceof WecomError && e.isAuthError()) {
      const msg = redactSecrets(e.errmsg, [secret])
      return Response.json({
        success: false,
        message: `企业微信认证失败 (${e.errcode}): ${msg}，请核对 Bot ID 和 Secret 并确认已开启长连接模式`,
      }, { status: 400 })
    }
    const reason = redactSecrets(e instanceof Error ? e.message : String(e), [secret])
    return Response.json({
      success: false,
      message: `连接企业微信长连接失败：${reason}`,
    }, { status: 502 })
  }
}
