// Plain ES module, no build step: React and the SDK come from the WebUI's import map.
import { createElement as h, useEffect, useState } from 'react'
import {
  Icon,
  SchemaForm,
  useBots,
  usePluginConfig,
  usePluginContext,
  usePluginStatus,
} from '@luckylillia-dev/plugin-sdk/webui'

export const name = '@luckylillia-dev/plugin-wecom-protocol'

const LINKS = [
  { label: '企微管理后台', href: 'https://work.weixin.qq.com/wework_admin/frame' },
  { label: '官方长连接文档', href: 'https://developer.work.weixin.qq.com/document/path/101463' },
  { label: '使用说明', href: 'https://github.com/LuckyLilliaDev/lucky-lillia-plugin-wecom-protocol#readme' },
]

const ADVANCED_FIELDS = ['wsUrl', 'heartbeatInterval', 'mediaMaxSize', 'mediaCacheDays']

const stack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, minWidth: 0 }
const sectionStack = { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }
const cardPadding = 'clamp(14px, 4vw, 24px)'
const subCardPadding = 'clamp(14px, 4vw, 20px)'
const accordionHeaderPadding = '12px clamp(12px, 3.5vw, 18px)'
const accordionBodyPadding = '16px clamp(12px, 3.5vw, 20px)'
const mutedStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, overflowWrap: 'anywhere', minWidth: 0 }
const errorStyle = { fontSize: 12, lineHeight: 1.6, margin: 0, color: 'rgb(239 68 68)', overflowWrap: 'anywhere', minWidth: 0 }
const actionBtnStyle = { whiteSpace: 'nowrap', flexShrink: 0, maxWidth: '100%' }
const iconBtnStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 8,
  whiteSpace: 'nowrap',
  flexShrink: 0,
  maxWidth: '100%',
}

const BADGE_STYLE = {
  green: { color: 'rgb(22 163 74)', background: 'rgba(34, 197, 94, 0.14)' },
  blue: { color: 'rgb(2 132 199)', background: 'rgba(14, 165, 233, 0.14)' },
  amber: { color: 'rgb(217 119 6)', background: 'rgba(245, 158, 11, 0.14)' },
  red: { color: 'rgb(220 38 38)', background: 'rgba(239, 68, 68, 0.14)' },
}

const STATUS_INFO = {
  1: { label: '在线', ...BADGE_STYLE.green },
  2: { label: '连接中', ...BADGE_STYLE.blue },
  3: { label: '断开中', ...BADGE_STYLE.amber },
  4: { label: '重连中', ...BADGE_STYLE.amber },
  0: { label: '离线', ...BADGE_STYLE.red },
}

function statusOf(status) {
  return STATUS_INFO[status] ?? STATUS_INFO[0]
}

function pill(label, palette) {
  return h('span', {
    style: {
      fontSize: 12,
      fontWeight: 500,
      padding: '3px 10px',
      borderRadius: 9999,
      flexShrink: 0,
      whiteSpace: 'nowrap',
      maxWidth: '100%',
      color: palette.color,
      background: palette.background,
    },
  }, label)
}

function Chevron({ open }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: 18,
    height: 18,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    style: {
      flexShrink: 0,
      transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
      transition: 'transform 0.18s ease',
    },
  }, h('path', { d: 'm6 9 6 6 6-6' }))
}

function WecomLogo({ size = 48 }) {
  return h('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 512 512',
    width: size,
    height: size,
    style: { display: 'block', flexShrink: 0, borderRadius: size >= 44 ? 12 : '9999px' },
    'aria-hidden': 'true',
  },
  h('rect', { width: '512', height: '512', rx: '115.68', fill: '#ffffff' }),
  h('g', { transform: 'translate(53.7 50.3) scale(13)' },
    h('path', {
      d: 'M13.053 3.1c7.033 0 12.754 4.954 12.754 11.084 0 .225-.01.446-.021.667l-.01.136-.102-.09a2.554 2.554 0 00-2.532-.504l-.091.03v-.451c-.16-4.558-4.573-8.24-10-8.24-1.13 0-2.217.16-3.232.454l-.43.133C5.673 7.564 3.05 10.641 3.05 14.221c0 2.52 1.3 4.788 3.365 6.348l.094.082a.9.9 0 01.263.666l-.012.124-.351 1.996a.172.172 0 00.254.178l2.293-1.323.085-.042c.2-.088.424-.1.633-.037l.4.115a11.53 11.53 0 002.98.385 11.59 11.59 0 003.437-.518l.073-.021.012.076a2.57 2.57 0 001.63 1.956l.166.064-.167.063c-1.575.606-3.32.942-5.151.942a14.48 14.48 0 01-3.792-.5l-3.79 1.848a.96.96 0 01-1.374-.963l.345-3.292C1.9 20.338.3 17.425.3 14.188.3 8.053 6.018 3.1 13.054 3.1z',
      fill: '#0082EF',
    }),
    h('path', {
      fillRule: 'evenodd',
      clipRule: 'evenodd',
      d: 'M25.29 15.505c.315.315.493.715.533 1.13h.003a4.591 4.591 0 001.42 2.798l.024.024a.467.467 0 01-.009.648.459.459 0 01-.648.01l-.024-.025c-.03-.036-.064-.07-.094-.103a4.628 4.628 0 00-2.686-1.32 1.876 1.876 0 01-1.148-.533 1.853 1.853 0 010-2.626 1.854 1.854 0 012.626 0l.003-.003z',
      fill: '#2DBC00',
    }),
    h('path', {
      fillRule: 'evenodd',
      clipRule: 'evenodd',
      d: 'M30.275 23.01a1.836 1.836 0 01-1.13.533h-.003a4.625 4.625 0 00-2.792 1.423l-.025.024a.467.467 0 01-.648-.009.459.459 0 01-.009-.648l.024-.024c.037-.03.07-.064.103-.094a4.63 4.63 0 001.32-2.686 1.877 1.877 0 01.533-1.148 1.854 1.854 0 012.627 0 1.853 1.853 0 010 2.626v.003z',
      fill: '#0082EF',
    }),
    h('path', {
      fillRule: 'evenodd',
      clipRule: 'evenodd',
      d: 'M22.773 27.995a1.836 1.836 0 01-.533-1.13h-.003a4.592 4.592 0 00-1.324-2.707.994.994 0 00-.097-.091l-.024-.024a.467.467 0 01.01-.648.459.459 0 01.647-.01l.025.025c.03.036.063.07.093.103a4.629 4.629 0 002.687 1.32 1.877 1.877 0 011.148.533 1.853 1.853 0 010 2.626 1.853 1.853 0 01-2.626 0l-.003.003z',
      fill: '#FB6500',
    }),
    h('path', {
      fillRule: 'evenodd',
      clipRule: 'evenodd',
      d: 'M17.785 20.493a1.835 1.835 0 011.13-.533h.002a4.624 4.624 0 002.702-1.327c.033-.033.067-.066.09-.096l.025-.025a.467.467 0 01.648.01c.182.181.185.46.01.648l-.025.024c-.036.03-.07.063-.103.094a4.629 4.629 0 00-1.32 2.686 1.877 1.877 0 01-.533 1.148 1.853 1.853 0 01-2.626 0 1.853 1.853 0 010-2.626v-.003z',
      fill: '#FC0',
    }),
  ))
}

function BotStatusCard({ bots }) {
  if (!bots.length) return null
  return h('div', { className: 'card', style: { padding: subCardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-sm font-semibold text-theme' }, '连接状态'),
      bots.length > 1 && h('span', { className: 'text-theme-muted', style: { ...mutedStyle, whiteSpace: 'nowrap' } }, `${bots.length} 个机器人`),
    ),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 10, minWidth: 0 } },
      bots.map((bot) => {
        const badge = statusOf(bot.status)
        const displayName = bot.name && bot.name !== bot.selfId ? bot.name : `企微智能机器人 ${bot.selfId}`
        return h('div', {
          key: bot.sid,
          className: 'bg-theme-item rounded-xl',
          style: { display: 'flex', alignItems: 'center', gap: 12, padding: '12px 14px', minWidth: 0 },
        },
        bot.avatar
          ? h('img', {
            src: bot.avatar,
            alt: displayName,
            style: { width: 40, height: 40, borderRadius: '9999px', objectFit: 'cover', flexShrink: 0 },
          })
          : h(WecomLogo, { size: 40 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', {
            className: 'text-sm font-medium text-theme',
            style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
          }, displayName),
          h('div', { className: 'text-xs text-theme-muted', style: { marginTop: 2, overflowWrap: 'anywhere', minWidth: 0 } }, `Bot ID: ${bot.selfId}`),
        ),
        pill(badge.label, badge))
      }),
    ),
    bots.length > 1 && h('p', { className: 'text-theme-muted', style: mutedStyle },
      '当前运行了多个企业微信机器人条目；下方配置对应第一个条目，其余条目请在「插件」页管理。'),
  )
}

function SetupGuide() {
  return h('div', {
    className: 'bg-theme-item rounded-xl',
    style: { padding: '12px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 8, minWidth: 0 },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 8px', flexWrap: 'wrap', minWidth: 0 } },
    h('span', { className: 'text-sm font-medium text-theme' }, '长连接配置说明'),
    pill('无需公网 IP', BADGE_STYLE.blue),
    pill('单实例在线', BADGE_STYLE.amber),
  ),
  h('ol', {
    className: 'text-theme-secondary',
    style: { ...mutedStyle, paddingLeft: 18, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4 },
  },
  h('li', null, '登录企业微信管理后台 → 「工作台 / 安全与管理」→ 「智能机器人」→ 创建或选择一个智能机器人。'),
  h('li', null, '开启「API 模式」，连接方式选择「使用长连接（WebSocket）」，复制生成的 Bot ID 与 Secret。'),
  h('li', null, '填入下方 Bot ID 与 Secret 后点击「保存设置」，即可通过官方 wss://openws.work.weixin.qq.com 自动上线。')),
  h('p', { style: { ...mutedStyle, color: 'rgb(217 119 6)' } },
    '注意：企业微信限制同一个 Bot ID 同一时刻仅允许 1 条活跃长连接，新连接上线会顶替旧连接。如果当前机器人已在线，执行「测试连接」会短暂顶替并由后台自动重连。'))
}

function useConnectionTest(value) {
  const ctx = usePluginContext()
  const plugin = usePluginStatus()
  const available = !!plugin && !plugin.disabled && plugin.state === 'active'
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)

  const botId = value?.botId ?? ''
  const secret = value?.secret ?? ''
  const wsUrl = value?.wsUrl ?? ''

  useEffect(() => {
    setResult(null)
  }, [botId, secret, wsUrl])

  const testConnection = async () => {
    if (!value || testing || !available) return
    setTesting(true)
    setResult(null)
    try {
      const data = await ctx.api('/api/wecom/test', { method: 'POST', body: { config: value } })
      setResult({ ok: true, data })
      ctx.toast(`长连接订阅测试成功：${data.botId}（${data.latency} ms）`)
    } catch (e) {
      const message = e instanceof Error ? e.message : '连接测试失败'
      setResult({ ok: false, message })
      ctx.toast(message, 'error')
    } finally {
      setTesting(false)
    }
  }

  return { available, testing, result, testConnection }
}

function TestResultNotice({ result }) {
  if (!result) return null
  if (!result.ok) return h('p', { role: 'alert', style: errorStyle }, result.message)
  return h('div', {
    role: 'status',
    'aria-live': 'polite',
    className: 'bg-theme-item rounded-xl',
    style: { padding: '10px 14px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 },
  },
  h('p', { style: { ...mutedStyle, color: 'rgb(22 163 74)', fontWeight: 500 } },
    `连接成功：Bot ID ${result.data.botId}（aibot_subscribe 验证通过，耗时 ${result.data.latency} ms）`),
  h('p', { className: 'text-theme-muted', style: mutedStyle },
    '测试连接已安全关闭。若线上机器人因单连接策略被短暂顶替，后台将在数秒内自动重连恢复。'))
}

function AdvancedSettings({ formProps, hasAdvancedError }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (hasAdvancedError) setOpen(true)
  }, [hasAdvancedError])

  return h('section', {
    className: 'rounded-xl border border-theme-divider',
    style: { overflow: 'hidden', minWidth: 0 },
  },
  h('button', {
    type: 'button',
    'aria-expanded': open,
    onClick: () => setOpen(prev => !prev),
    className: 'text-theme hover:bg-theme-item',
    style: {
      width: '100%',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: 12,
      padding: accordionHeaderPadding,
      background: 'transparent',
      border: 0,
      cursor: 'pointer',
      textAlign: 'left',
    },
  },
  h('div', { style: { display: 'flex', alignItems: 'center', gap: '2px 10px', flexWrap: 'wrap', flex: 1, minWidth: 0 } },
    h('span', { className: 'text-sm font-semibold text-theme' }, '高级设置'),
    h('span', { className: 'text-theme-muted', style: mutedStyle }, '长连接地址、心跳间隔与媒体解密缓存'),
  ),
  h('span', { className: 'text-theme-muted', style: { display: 'inline-flex', alignItems: 'center', flexShrink: 0 } },
    h(Chevron, { open }))),
  open && h('div', {
    className: 'border-t border-theme-divider',
    style: { padding: accordionBodyPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 },
  },
  h(SchemaForm, formProps(ADVANCED_FIELDS))))
}

function WecomFormBody({ schema, value, onChange, errors, onClearSecret }) {
  const hasAdvancedError = Boolean(errors && ADVANCED_FIELDS.some(field => errors[field]))
  const formProps = fields => ({
    schema,
    value,
    onChange,
    errors,
    fields,
    ...(onClearSecret ? { onClearSecret } : {}),
  })

  return h('div', { style: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 18, minWidth: 0 } },
    h(SetupGuide),
    h('div', { style: sectionStack },
      h(SchemaForm, formProps(['botId', 'secret'])),
    ),
    h(AdvancedSettings, { formProps, hasAdvancedError }),
  )
}

/** 插件页配置弹窗使用的自定义表单 */
function WecomConfigEditor({ value, onChange, schema, errors }) {
  return h(WecomFormBody, { schema, value, onChange, errors })
}

function WecomSettings() {
  const config = usePluginConfig()
  const bots = useBots()
  const wecomBots = (bots ?? []).filter(bot => bot.platform === 'wecom')
  const test = useConnectionTest(config.value)

  const onSubmit = (event) => {
    event.preventDefault()
    if (!config.value || config.saving) return
    void config.save()
  }

  return h('div', { style: stack },
    h(BotStatusCard, { bots: wecomBots }),
    h('form', { className: 'card', style: { padding: cardPadding, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 20, minWidth: 0 }, onSubmit },
      h('div', {
        style: {
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '10px 16px',
          flexWrap: 'wrap',
          minWidth: 0,
        },
      },
      h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: 12, flex: '1 1 280px', minWidth: 0 } },
        h(WecomLogo, { size: 44 }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('h3', { className: 'text-lg font-semibold text-theme', style: { margin: 0, overflowWrap: 'anywhere' } }, '企业微信'),
          h('p', { className: 'text-sm text-theme-secondary', style: { margin: '4px 0 0', overflowWrap: 'anywhere' } },
            '用 Bot ID 和 Secret 通过官方 WebSocket 长连接接入企业微信智能机器人，支持流式回复、模板卡片与加密媒体解密'),
        ),
      ),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px 14px', flexWrap: 'wrap', maxWidth: '100%', paddingTop: 2 } },
        LINKS.map(link => h('a', {
          key: link.href,
          href: link.href,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'text-sm text-pink-500 hover:underline',
          style: { display: 'inline-flex', alignItems: 'center', gap: 4, whiteSpace: 'nowrap' },
        }, link.label)),
      )),
      config.error
        ? h('p', { role: 'alert', style: errorStyle }, `加载配置失败：${config.error}`)
        : !config.value
          ? h('p', { className: 'text-sm text-theme-muted', style: { margin: '12px 0' } }, '正在加载配置…')
          : h(WecomFormBody, {
            schema: config.schema,
            value: config.value,
            onChange: config.setValue,
            errors: config.errors,
            onClearSecret: config.clearSecret,
          }),
      h(TestResultNotice, { result: test.result }),
      config.errors?.[''] && h('p', { role: 'alert', style: errorStyle }, config.errors['']),
      config.value && !config.error && h('div', {
        style: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' },
      },
      h('button', {
        type: 'button',
        onClick: test.testConnection,
        disabled: test.testing || config.saving || !test.available,
        title: test.available
          ? '建立临时长连接验证 aibot_subscribe 鉴权后立即关闭（同一 Bot ID 已在线时会被短暂顶替后自动重连）'
          : '启用并加载本插件后可测试连接',
        className: 'btn-glass',
        style: iconBtnStyle,
      },
      h(Icon, { name: 'message-square', size: 16 }),
      test.testing ? '正在测试连接…' : '测试连接'),
      h('button', {
        type: 'submit',
        disabled: config.saving,
        className: 'btn-primary',
        style: actionBtnStyle,
      }, config.saving ? '保存中…' : '保存设置')),
    ),
  )
}

/** @type {import('@luckylillia-dev/plugin-sdk/webui').WebUIPlugin} */
export default function apply(ctx) {
  ctx.config(WecomConfigEditor)
  ctx.page({
    id: 'wecom',
    title: '企业微信',
    icon: 'message-square',
    component: WecomSettings,
    order: 12,
    settings: true,
  })
}
