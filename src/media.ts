import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Http } from '@luckylillia-dev/plugin-sdk'
import { decryptWecomMedia, sanitizeUrl, sha256Hex } from './crypto.js'

export interface FetchedFile {
  data: ArrayBuffer
  type: string
  filename: string
}

export async function fetchHttpFile(http: Http, url: string, signal?: AbortSignal): Promise<FetchedFile> {
  const response = await http(url, { method: 'GET', signal })
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim())
  const type = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
  let filename = ''
  const cd = response.headers.get('content-disposition')
  if (cd) {
    const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(cd)
    const plain = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(cd)
    filename = utf8 ? decodeURIComponent(utf8[1]) : (plain?.[1]?.trim() ?? '')
  }
  if (!filename && !url.startsWith('data:')) {
    try {
      const seg = new URL(url).pathname.split('/').pop() ?? ''
      filename = decodeURIComponent(seg)
    } catch {}
  }
  const data = await response.arrayBuffer()
  return { data, type, filename }
}

const DAY = 24 * 60 * 60 * 1000

export interface InboundMedia {
  url: string
  aeskey?: string
  filename?: string
  filesize?: number
  defaultExt?: string
}

const MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'audio/amr': '.amr',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
}

/**
 * 下载并解密企业微信入站加密媒体，写入机器人本地存储目录并返回 `file://` 地址。
 * 绝不向外泄露 `aeskey` 或带有签名的原始下载链接。
 */
export class MediaStore {
  /** hash → file name on disk */
  private known?: Map<string, string>
  private pending = new Map<string, Promise<string | undefined>>()

  constructor(
    private readonly http: Http,
    private readonly directory: () => Promise<string>,
    /** 字节上限（0 表示关闭下载） */
    private readonly maxSize: number,
    private readonly warn: (message: string) => void,
  ) {}

  private async dir(): Promise<string> {
    const dir = path.join(await this.directory(), 'media')
    if (!this.known) {
      await mkdir(dir, { recursive: true })
      this.known = new Map()
      for (const name of await readdir(dir)) this.known.set(stem(name), name)
    }
    return dir
  }

  /** 下载、AES-256-CBC 解密并缓存为 `file://` URL；超限或失败时返回 undefined */
  async url(media: InboundMedia): Promise<string | undefined> {
    if (this.maxSize <= 0 || !media.url) return
    if (media.filesize !== undefined && media.filesize > this.maxSize) return
    const key = sha256Hex(`${media.url}\0${media.filename ?? ''}\0${media.aeskey ?? ''}`).slice(0, 32)
    let task = this.pending.get(key)
    if (!task) {
      task = this.downloadAndDecrypt(key, media).finally(() => this.pending.delete(key))
      this.pending.set(key, task)
    }
    return task
  }

  private async downloadAndDecrypt(key: string, media: InboundMedia): Promise<string | undefined> {
    const dir = await this.dir()
    const cached = this.known!.get(key)
    if (cached) return pathToFileURL(path.join(dir, cached)).href
    try {
      const downloaded = await fetchHttpFile(this.http, media.url)
      if (downloaded.data.byteLength > this.maxSize) return
      const raw = Buffer.from(downloaded.data)
      const plain = media.aeskey ? decryptWecomMedia(raw, media.aeskey) : raw
      if (plain.length > this.maxSize) return
      const ext = extOf(media.filename)
        || sniffExt(plain)
        || extOf(downloaded.filename)
        || MIME_EXT[downloaded.type.split(';')[0].trim().toLowerCase()]
        || media.defaultExt
        || ''
      const fileName = key + ext
      await writeFile(path.join(dir, fileName), plain)
      this.known!.set(key, fileName)
      return pathToFileURL(path.join(dir, fileName)).href
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e)
      const safe = media.aeskey && detail.includes(media.aeskey) ? detail.split(media.aeskey).join('<aeskey>') : detail
      const label = media.filename || sanitizeUrl(media.url)
      this.warn(`下载或解密企业微信媒体 ${label} 失败: ${safe}`)
      return undefined
    }
  }

  /** 清理超过 `days` 天的本地缓存媒体文件 */
  async cleanup(days: number): Promise<void> {
    const dir = await this.dir()
    const before = Date.now() - days * DAY
    for (const name of await readdir(dir)) {
      const full = path.join(dir, name)
      const info = await stat(full).catch(() => undefined)
      if (!info?.isFile() || info.mtimeMs >= before) continue
      await rm(full, { force: true })
      this.known!.delete(stem(name))
    }
  }
}

function stem(name: string): string {
  const ext = path.extname(name)
  return ext ? name.slice(0, -ext.length) : name
}

function extOf(name?: string): string {
  if (!name) return ''
  const ext = path.extname(name).replace(/[^.\w]/g, '')
  return ext.length <= 10 ? ext.toLowerCase() : ''
}

/** 通过解密后的魔数推断常见图片/文档/音视频后缀 */
export function sniffExt(buf: Buffer): string {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return '.gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === '%PDF') return '.pdf'
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii') === '#!AMR\n') return '.amr'
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') return '.ogg'
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return '.mp4'
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) return '.zip'
  return ''
}
