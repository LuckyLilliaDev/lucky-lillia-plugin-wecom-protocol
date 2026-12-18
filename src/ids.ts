import type { ChatType, SendChatType } from './types.js'

/**
 * Channel ID 约定：
 * - 单聊：`private:<userid>`（`Channel.Type.DIRECT = 1`）
 * - 群聊：`<chatid>`（`Channel.Type.TEXT = 0`，同时作为 `guild.id`）
 */

export const PRIVATE_PREFIX = 'private:'
export const CHANNEL_TEXT = 0
export const CHANNEL_DIRECT = 1

export interface ChatTarget {
  chatid: string
  chatType: SendChatType
  isDirect: boolean
}

export function privateChannel(userId: string): string {
  return PRIVATE_PREFIX + userId
}

export function isPrivateChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE_PREFIX)
}

export function parseChannel(channelId: string): ChatTarget {
  if (channelId.startsWith(PRIVATE_PREFIX)) {
    return {
      chatid: channelId.slice(PRIVATE_PREFIX.length),
      chatType: 1,
      isDirect: true,
    }
  }
  return {
    chatid: channelId,
    chatType: 2,
    isDirect: false,
  }
}

export function placeOf(source: { chattype?: ChatType; chatid?: string; from?: { userid?: string } }) {
  if (source.chattype === 'group' && source.chatid) {
    return {
      channel: { id: source.chatid, type: CHANNEL_TEXT },
      guild: { id: source.chatid },
    }
  }
  const userId = source.from?.userid || source.chatid || ''
  return {
    channel: { id: privateChannel(userId), type: CHANNEL_DIRECT },
  }
}
