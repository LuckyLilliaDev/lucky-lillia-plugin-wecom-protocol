import { createDecipheriv, createHash } from 'node:crypto'

const AES_BLOCK_SIZE = 16
/** 企业微信媒体加密使用 PKCS#7 填充（支持 16 字节与 32 字节块大小） */
const MAX_PKCS7_PADDING = 32

/**
 * 将企业微信下发的 base64 `aeskey` 解码为 32 字节 AES-256 密钥。
 * 兼容 43 位（无尾部 `=`）与 44 位（含尾部 `=`）两种写法。
 */
export function decodeAesKey(aeskey: string): Buffer {
  const trimmed = aeskey.trim()
  if (!trimmed) throw new Error('企业微信媒体解密失败：缺少 aeskey')
  const remainder = trimmed.length % 4
  const padded = remainder === 0 ? trimmed : trimmed + '='.repeat(4 - remainder)
  const key = Buffer.from(padded, 'base64')
  if (key.length !== 32) {
    throw new Error(`企业微信媒体解密失败：aeskey 解码长度应为 32 字节，实际为 ${key.length} 字节`)
  }
  return key
}

/**
 * 使用 AES-256-CBC 解密企业微信入站加密媒体文件。
 * - Key: Base64 解码后的 32 字节密钥
 * - IV: Key 的前 16 字节
 * - Padding: PKCS#7（兼容 16 字节与企微 32 字节块填充），严格校验全部填充字节
 */
export function decryptWecomMedia(encrypted: Buffer | Uint8Array, aeskey: string): Buffer {
  const key = decodeAesKey(aeskey)
  const data = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted)
  if (data.length === 0 || data.length % AES_BLOCK_SIZE !== 0) {
    throw new Error(`企业微信媒体解密失败：密文长度无效 (${data.length})`)
  }
  const iv = key.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  decipher.setAutoPadding(false)
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()])
  if (decrypted.length === 0) {
    throw new Error('企业微信媒体解密失败：解密结果为空')
  }
  const padLen = decrypted[decrypted.length - 1]
  if (padLen < 1 || padLen > MAX_PKCS7_PADDING || padLen > decrypted.length) {
    throw new Error(`企业微信媒体解密失败：PKCS#7 填充长度无效 (${padLen})`)
  }
  for (let i = decrypted.length - padLen; i < decrypted.length; i++) {
    if (decrypted[i] !== padLen) {
      throw new Error('企业微信媒体解密失败：PKCS#7 填充校验未通过')
    }
  }
  return decrypted.subarray(0, decrypted.length - padLen)
}

export function md5Hex(data: Buffer | Uint8Array): string {
  return createHash('md5').update(data).digest('hex')
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

export function redactSecrets(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('<secret>')
    }
  }
  return out
}

/** 移除 URL 中的查询参数与凭据，防止签名链接或密钥泄露到日志 */
export function sanitizeUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    return parsed.href
  } catch {
    return '<url>'
  }
}
