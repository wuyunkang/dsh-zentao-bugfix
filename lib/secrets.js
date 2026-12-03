/**
 * 禅道密码的存放。
 *
 * 优先用 DSH 的凭据服务（`ctx.credentials`）：值由 [dsh-credentials-local] 这类提供方持有，
 * 插件自己的状态文件里只有站点与账号。两种情况下拿不到它写权限，就降级到本地加密文件：
 * - 站点跑在没有 credentials 服务的组合里；
 * - 密码已经由环境变量提供（提供方会拒绝写入：写进去也解析不出来，只会变成「改了但不生效」）。
 *
 * 本地文件是 AES-256-GCM 加密的，密钥是同目录的 `secret.key`（0600）。
 * 解密失败（换了密钥、文件被改坏）一律当作「没有密码」，绝不抛错 ——
 * 一个读不出来的密码不该让整块面板 500。
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const KEY_BYTES = 32
const IV_BYTES = 12
const FILE_VERSION = 1
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

let tempCounter = 0

export function createSecretStore(options = {}) {
  const ref = options.ref
  if (typeof ref !== 'string' || !REF_PATTERN.test(ref)) {
    throw new Error('凭据引用名必须是合法的环境变量名（当前：' + String(ref) + '）')
  }
  const credentials = options.credentials ?? null
  const filePath = options.filePath
  const keyPath = options.keyPath
  const logger = options.logger ?? {}
  let cachedKey = null

  /**
   * credentials 的 describe：任何异常都按「不可用且不可写」处理。
   * 没有 credentials 服务本身不算不可写 —— 那种组合下面板直接写本地加密文件。
   */
  async function describeCredential() {
    if (credentials === null || typeof credentials.describe !== 'function') return { available: false, writable: true }
    try {
      const info = await credentials.describe(ref)
      return { available: true, writable: info?.writable === true }
    } catch (error) {
      logger.warn?.('[dsh-zentao-bugfix] 读取凭据状态失败，按不可写处理：' + String(error?.message ?? error))
      return { available: true, writable: false }
    }
  }

  async function resolveCredential() {
    if (credentials === null || typeof credentials.resolve !== 'function') return null
    try {
      const resolved = await credentials.resolve(ref)
      if (resolved === undefined || resolved === null) return null
      const value = typeof resolved.value === 'string' ? resolved.value : ''
      if (value === '') return null
      return { value, source: typeof resolved.source === 'string' && resolved.source !== '' ? resolved.source : 'credentials' }
    } catch (error) {
      logger.warn?.('[dsh-zentao-bugfix] 读取凭据失败，降级到本地文件：' + String(error?.message ?? error))
      return null
    }
  }

  /** 读（或首次生成）本地加密密钥。 */
  async function loadKey() {
    if (cachedKey !== null) return cachedKey
    try {
      const text = (await readFile(keyPath, 'utf8')).trim()
      const key = Buffer.from(text, 'base64url')
      if (key.length === KEY_BYTES) {
        cachedKey = key
        return key
      }
      logger.warn?.('[dsh-zentao-bugfix] 密钥文件长度不对，本地保存的密码将无法解开')
      return null
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn?.('[dsh-zentao-bugfix] 读密钥文件失败：' + String(error?.message ?? error))
        return null
      }
    }
    const key = randomBytes(KEY_BYTES)
    await mkdir(dirname(keyPath), { recursive: true })
    await writeFile(keyPath, key.toString('base64url') + '\n', { encoding: 'utf8', mode: 0o600 })
    cachedKey = key
    return key
  }

  async function writeEncrypted(value) {
    const key = await loadKey()
    if (key === null) throw new Error('本地密钥不可用，无法保存密码')
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const payload = JSON.stringify({
      v: FILE_VERSION,
      iv: iv.toString('base64url'),
      tag: cipher.getAuthTag().toString('base64url'),
      data: data.toString('base64url'),
    })
    const temporary = filePath + '.tmp-' + process.pid + '-' + (tempCounter += 1)
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(temporary, payload + '\n', { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, filePath)
  }

  async function readEncrypted() {
    let parsed
    try {
      parsed = JSON.parse(await readFile(filePath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn?.('[dsh-zentao-bugfix] 本地密码文件不可读，按未保存处理：' + String(error?.message ?? error))
      }
      return null
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== FILE_VERSION) return null
    const key = await loadKey()
    if (key === null) return null
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(String(parsed.iv), 'base64url'))
      decipher.setAuthTag(Buffer.from(String(parsed.tag), 'base64url'))
      const plain = Buffer.concat([decipher.update(Buffer.from(String(parsed.data), 'base64url')), decipher.final()])
      const value = plain.toString('utf8')
      return value === '' ? null : value
    } catch (error) {
      logger.warn?.('[dsh-zentao-bugfix] 本地保存的密码解不开（密钥被换过？），请重新填写：' + String(error?.message ?? error))
      return null
    }
  }

  return {
    /** 目前不做 IO（文件按需读写），保留这个入口让装配顺序显式。 */
    async load() {
      return undefined
    },

    /** 面板要的「有没有密码、从哪来、能不能改」。 */
    async describe() {
      const resolved = await resolveCredential()
      if (resolved !== null) {
        const credential = await describeCredential()
        return {
          stored: true,
          source: resolved.source,
          writable: credential.writable,
          note: credential.writable ? '' : '密码由环境变量提供，面板里改不了它',
        }
      }
      const fromFile = await readEncrypted()
      if (fromFile !== null) return { stored: true, source: 'file', writable: true, note: '' }
      const credential = await describeCredential()
      return { stored: false, source: 'none', writable: credential.writable, note: '' }
    },

    /** 取当前可用的密码：credentials 优先，其次本地加密文件。 */
    async get() {
      const resolved = await resolveCredential()
      if (resolved !== null) return resolved.value
      return readEncrypted()
    },

    /** 保存密码。空值不写（清空请用 clear）：避免把「没填」变成「填了个空串」。 */
    async set(value) {
      const text = typeof value === 'string' ? value : ''
      if (text === '') return { stored: false, source: 'none' }

      const credential = await describeCredential()
      if (credential.available && credential.writable) {
        try {
          await credentials.set(ref, text)
          return { stored: true, source: 'credentials' }
        } catch (error) {
          logger.warn?.('[dsh-zentao-bugfix] 凭据服务写入失败，降级到本地加密文件：' + String(error?.message ?? error))
        }
      }
      await writeEncrypted(text)
      return {
        stored: true,
        source: 'file',
        note: credential.available && !credential.writable
          ? '当前密码来自环境变量，这里保存的值不会生效'
          : '',
      }
    },

    /** 两处都清：credentials 里的记录与本地文件。 */
    async clear() {
      if (credentials !== null && typeof credentials.unset === 'function') {
        try {
          await credentials.unset(ref)
        } catch (error) {
          logger.warn?.('[dsh-zentao-bugfix] 清除凭据失败：' + String(error?.message ?? error))
        }
      }
      try {
        await unlink(filePath)
      } catch (error) {
        if (error.code !== 'ENOENT') {
          logger.warn?.('[dsh-zentao-bugfix] 删除本地密码文件失败：' + String(error?.message ?? error))
        }
      }
    },
  }
}
