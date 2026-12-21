import { readFile, utimes } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { decodeAesKey, decryptWecomMedia, redactSecrets, sanitizeUrl } from '../src/crypto.js'
import { MediaStore, sniffExt } from '../src/media.js'
import { encryptWecomMedia, FakeWecomServer, makeAesKey } from './fakeWecom.js'

describe('AES-256-CBC media decryption & crypto helpers', () => {
  it('decrypts both 32-byte and 16-byte PKCS#7 padded payloads with 44-char and 43-char base64 keys', () => {
    const key44 = makeAesKey(false)
    const key43 = makeAesKey(true)
    expect(decodeAesKey(key44).length).toBe(32)
    expect(decodeAesKey(key43).length).toBe(32)

    // Test various lengths including exact multiples of 16 and 32
    for (const len of [1, 15, 16, 17, 31, 32, 33, 1024]) {
      const plain = Buffer.from('A'.repeat(len), 'utf8')
      const enc32 = encryptWecomMedia(plain, key43, 32)
      expect(decryptWecomMedia(enc32, key43)).toEqual(plain)

      const enc16 = encryptWecomMedia(plain, key44, 16)
      expect(decryptWecomMedia(enc16, key44)).toEqual(plain)
    }
  })

  it('rejects wrong keys, bad padding, invalid ciphertext length, and never leaks aeskey in errors', () => {
    const key = makeAesKey()
    const wrongKey = makeAesKey()
    const plain = Buffer.from('confidential image bytes', 'utf8')
    const encrypted = encryptWecomMedia(plain, key, 32)

    expect(() => decryptWecomMedia(encrypted, wrongKey)).toThrow(/解密失败/)
    expect(() => decryptWecomMedia(Buffer.from('short'), key)).toThrow(/密文长度无效/)
    expect(() => decryptWecomMedia(Buffer.alloc(0), key)).toThrow(/密文长度无效/)
    expect(() => decryptWecomMedia(encrypted, 'too-short')).toThrow(/32 字节/)

    // Tamper padding byte
    const tampered = Buffer.from(encrypted)
    tampered[tampered.length - 1] ^= 0xff
    try {
      decryptWecomMedia(tampered, key)
      expect.unreachable('should fail padding check')
    } catch (e) {
      expect(String(e)).not.toContain(key)
    }
  })

  it('sanitizes signed URLs and redacts secrets', () => {
    expect(sanitizeUrl('https://cos.example.com/a/b.bin?sign=secret123#hash')).toBe('https://cos.example.com/a/b.bin')
    expect(redactSecrets('failed with sec_abc and sec_abc', ['sec_abc'])).toBe('failed with <secret> and <secret>')
  })

  it('sniffs common file extensions from decrypted magic bytes', () => {
    expect(sniffExt(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe('.png')
    expect(sniffExt(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('.jpg')
    expect(sniffExt(Buffer.from('%PDF-1.7'))).toBe('.pdf')
    expect(sniffExt(Buffer.from('#!AMR\n1234'))).toBe('.amr')
  })
})

describe('MediaStore', () => {
  let app: TestApp
  let server: FakeWecomServer
  let warnings: string[]

  beforeEach(async () => {
    server = new FakeWecomServer()
    await server.start()
    app = await createTestApp()
    warnings = []
  })

  afterEach(async () => {
    await app.dispose()
    await server.stop()
  })

  it('downloads, decrypts, saves as file:// URL, deduplicates, enforces size cap, and cleans up old files', async () => {
    const store = new MediaStore(
      app.ctx.std.http,
      () => app.ctx.storage.dir('bot', 'wecom:test'),
      1024,
      msg => warnings.push(msg),
    )

    const aeskey = makeAesKey(true)
    const pngBytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fake-png-payload')])
    const mediaUrl = server.registerEncryptedMedia('img1.enc', pngBytes, aeskey, { blockSize: 32 })

    const local1 = await store.url({ url: mediaUrl, aeskey })
    expect(local1).toMatch(/^file:\/\/.*\.png$/)
    expect(local1).not.toContain(aeskey)
    expect(local1).not.toContain('signed_secret_query')

    const diskBytes = await readFile(fileURLToPath(local1!))
    expect(diskBytes).toEqual(pngBytes)

    // Deduplication returns same path without failing
    const local2 = await store.url({ url: mediaUrl, aeskey })
    expect(local2).toBe(local1)

    // Oversized file is skipped
    const bigBytes = Buffer.alloc(2048, 0x42)
    const bigUrl = server.registerEncryptedMedia('big.enc', bigBytes, aeskey)
    expect(await store.url({ url: bigUrl, aeskey })).toBeUndefined()
    expect(await store.url({ url: mediaUrl, aeskey, filesize: 5000 })).toBeUndefined()

    // Bad decryption logs warning without exposing aeskey or signed query string
    const badKey = makeAesKey()
    const badRes = await store.url({ url: mediaUrl, aeskey: badKey })
    expect(badRes).toBeUndefined()
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings.at(-1)).not.toContain(badKey)
    expect(warnings.at(-1)).not.toContain('signed_secret_query')

    // TTL cleanup removes stale file
    const filePath = fileURLToPath(local1!)
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await utimes(filePath, tenDaysAgo, tenDaysAgo)
    await store.cleanup(7)
    await expect(readFile(filePath)).rejects.toThrow()
  })
})
