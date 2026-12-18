# 企业微信智能机器人协议

通过企业微信智能机器人**官方 WebSocket 长连接模式**（`wss://openws.work.weixin.qq.com`）接入 LuckyLillia，零运行时外部依赖、无需公网 IP 或域名。插件注册为中立层 Bot（平台 `wecom`），可直接在单聊和企业内部群聊中使用全部 LuckyLillia 指令、插件与 Satori 客户端。

## 开始使用

1. 登录[企业微信管理后台](https://work.weixin.qq.com/wework_admin/frame)，进入「智能机器人」并创建一个智能机器人。
2. 在机器人设置中开启 **API 模式**，选择 **使用长连接（WebSocket）**，复制生成的 **Bot ID** 和 **Secret**。
3. 在 LuckyLillia WebUI 侧边栏打开「企业微信」或「插件」页启用本插件，填入 Bot ID 和 Secret 并保存。

> **单连接说明**：企业微信限制同一个 `Bot ID` 同一时刻仅允许保持 **1 条活跃长连接**，新连接通过 `aibot_subscribe` 认证后会自动顶替旧连接。请避免在多个实例中同时配置相同的 Bot ID；使用 WebUI 的「测试连接」按钮会建立临时连接验证后立即关闭，若线上连接被顶替将在后台自动重连。

一个插件条目对应一个智能机器人；要接多个机器人请添加多个插件条目。

## ID 约定

| 对象 | ID |
|---|---|
| 单聊会话 | `private:<userid>`（`Channel.Type.DIRECT = 1`） |
| 群聊会话 | `<chatid>`（`Channel.Type.TEXT = 0`，同时作为 `guild.id`） |
| 消息 | 企业微信回调中的 `msgid` |

## 能力与消息映射

声明的 Satori `features`：`guild.plain`、`message.markdown`、`message.card`、`message.button`、`message.stream`。

- **入站消息**：完整解析 `text`、`image`、`file`、`voice`（含语音自动转写文本与音频下载）、`video`、`mixed`（图文混排）、`quote`（`<quote>` 置于首位）以及群聊 `@机器人` 提及。
- **入站加密媒体**：使用 Node.js 内置 `node:crypto` 的 AES-256-CBC（兼容 16/32 字节 PKCS#7 填充）解密入站图片、文件、视频和语音，保存到本地数据目录并以 `file://` URL 提供给插件，绝不泄露 `aeskey` 或原始签名链接。
- **出站回复与主动发送**：
  - 存在有效入站 `req_id`（通过 `options.referrer` 或会话近期缓存自动匹配）时，优先使用 `aibot_respond_msg` 回复（普通消息以 `stream.finish = true` 发送）。
  - 无可用 `req_id` 或单次发送包含多条拆分消息时，自动使用 `aibot_send_msg` 主动发送。
- **流式回复**：支持 LuckyLillia 原生 `<markdown stream>` / `<markdown stream="end">` 元素，也支持通过 `bot.internal.respondStream(...)` 显式流式更新。
- **卡片与按钮**：`<card>` 与 `<button>` / `<button-group>` 转为企业微信 `template_card`；用户点击按钮触发 `aibot_event_callback`（`template_card_event`），映射为 `interaction/button`（指令按钮自动转为点击者消息）。
- **出站媒体上传**：图片、文件、视频、AMR 语音自动走三步串行分片上传（`aibot_upload_media_init` → `aibot_upload_media_chunk` → `aibot_upload_media_finish`，每片 ≤512KB）换取 `media_id` 后发送。
- **原始事件**：所有服务端推送回调都会同时派发 `internal` 事件，`_type` 为 `wecom/<cmd>`（如 `wecom/aibot_msg_callback`、`wecom/aibot_event_callback`）。

## `bot.internal`

```ts
import { internalOf } from '@luckylillia-dev/plugin-sdk'
import type {} from '@luckylillia-dev/plugin-wecom-protocol'

const wecom = internalOf(session.bot, 'wecom')
// 流式回复
await wecom?.respondStream(reqId, 'stream_1', '正在思考…', false)
await wecom?.respondStream(reqId, 'stream_1', '**最终回答**', true)
// 发送 / 更新模板卡片
await wecom?.sendCard(session.channelId!, templateCard, { reqId })
await wecom?.updateCard(eventReqId, updatedCard)
// 上传临时素材
const { media_id } = await wecom!.uploadMedia(buffer, { type: 'image', filename: 'chart.png' })
```

## 开发与测试

```sh
npm install
npm run check
npm run build
npm test
```

## 许可

GPL-2.0
