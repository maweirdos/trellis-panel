import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lstatSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import { readBounded, writeAtomic, writeExclusiveAtomic } from '@main/platform/files'
import { profileRoot } from '@main/platform/storage-paths'

const valid = /^[0-9a-f]{64}$/
let cached: string | undefined
let session: string | undefined

function paths() {
  const root = profileRoot(app)
  return { protectedFile: join(root, 'access-token.protected'), clientFile: join(root, 'access-token') }
}

function readFile(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return
  if (stat.nlink !== 1 || !stat.isFile() || stat.isSymbolicLink()) throw new Error('接入凭据文件不安全')
  return readBounded(file, 16384).trim()
}

function decrypt(text: string): string {
  if (!text.startsWith('v1:')) throw new Error('接入凭据格式未知')
  const bytes = Buffer.from(text.slice(3), 'base64')
  if (!bytes.length || bytes.toString('base64') !== text.slice(3)) throw new Error('接入凭据已损坏')
  const token = safeStorage.decryptString(bytes)
  if (!valid.test(token)) throw new Error('接入凭据校验失败')
  return token
}

function encrypt(token: string): string {
  if (!safeStorage.isEncryptionAvailable() ||
    (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text')) {
    throw new Error('系统凭据保护不可用，原凭据已保留')
  }
  const text = `v1:${safeStorage.encryptString(token).toString('base64')}`
  if (decrypt(text) !== token) throw new Error('系统凭据保护校验失败')
  return text
}

export function getAccessToken(): string {
  if (cached) return cached
  const { protectedFile, clientFile } = paths()
  const stored = readFile(protectedFile)
  if (stored !== undefined) {
    const token = decrypt(stored)
    if (readFile(clientFile) === token) unlinkSync(clientFile)
    cached = token
    return cached
  }
  const original = readFile(clientFile)
  if (original !== undefined && !valid.test(original)) throw new Error('原接入凭据格式异常，已保留')
  const token = original ?? randomBytes(32).toString('hex')
  writeExclusiveAtomic(protectedFile, encrypt(token))
  if (decrypt(readFile(protectedFile) ?? '') !== token) throw new Error('凭据保存校验失败')
  if (original && readFile(clientFile) === original) unlinkSync(clientFile)
  cached = token
  return token
}

export function issueClientToken(): void {
  getAccessToken()
  const { clientFile } = paths()
  const previous = readFile(clientFile)
  if (previous !== undefined && !valid.test(previous)) throw new Error('接入客户端凭据格式异常，已保留')
  const next = randomBytes(32).toString('hex')
  writeAtomic(clientFile, next + '\n')
  session = next
}

export function revokeClientToken(): void {
  const current = session
  session = undefined
  if (!current) return
  try {
    const { clientFile } = paths()
    if (readFile(clientFile) === current) unlinkSync(clientFile)
  } catch { process.emitWarning('过期客户端凭据未能移除', { code: 'CLIENT_GRANT_CLEANUP_FAILED' }) }
}

export function rotateAccessToken(): string {
  const current = getAccessToken()
  const { protectedFile } = paths()
  if (decrypt(readFile(protectedFile) ?? '') !== current) throw new Error('接入凭据已变更，请重新打开应用')
  const next = randomBytes(32).toString('hex')
  const ciphertext = encrypt(next)
  if (session) issueClientToken()
  writeAtomic(protectedFile, ciphertext)
  cached = next
  return next
}

export function verifyToken(candidate: string | undefined | null, allowClient = false): boolean {
  if (!candidate || !valid.test(candidate)) return false
  const bytes = Buffer.from(candidate, 'hex')
  return timingSafeEqual(bytes, Buffer.from(getAccessToken(), 'hex')) ||
    Boolean(allowClient && session && timingSafeEqual(bytes, Buffer.from(session, 'hex')))
}
