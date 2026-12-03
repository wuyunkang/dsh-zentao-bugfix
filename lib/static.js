/**
 * 面板页的静态资源。
 *
 * 静态资源走**白名单表**而不是拼接请求路径 —— 查表命中才读文件，不存在路径穿越的可能。
 * 响应带 ETag + `no-cache`：开发期改了前端文件，刷新即生效，不用清缓存。
 *
 * 内存缓存必须**跟着磁盘状态失效**（mtime + size）：只按路径缓存会让改动永远不生效 ——
 * 磁盘上是新代码、浏览器拿到的是旧代码，而 200 + ETag 看起来一切正常。
 */
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { notFound } from './errors.js'

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 路径 → 磁盘文件与 MIME。**新增前端文件必须在这里登记**，否则拿不到。 */
export const STATIC_FILES = new Map([
  ['/web/panel.css', { file: 'web/panel.css', type: 'text/css;charset=UTF-8' }],
  ['/web/panel.js', { file: 'web/panel.js', type: 'text/javascript;charset=UTF-8' }],
  ['/web/worklogs.js', { file: 'web/worklogs.js', type: 'text/javascript;charset=UTF-8' }],
  ['/web/worklogs.css', { file: 'web/worklogs.css', type: 'text/css;charset=UTF-8' }],
])

/** 读进内存的静态资源缓存（磁盘 mtime/size + 内容指纹 + 字节）。 */
const cache = new Map()

/** 读取静态资源；未知路径按 404 处理。 */
export async function readStatic(pathname) {
  const entry = STATIC_FILES.get(pathname)
  if (entry === undefined) notFound('未知静态资源：' + String(pathname))

  const file = join(PACKAGE_ROOT, entry.file)
  const stats = await stat(file)
  const cached = cache.get(pathname)
  if (cached === undefined || cached.mtimeMs !== stats.mtimeMs || cached.size !== stats.size) {
    const bytes = await readFile(file)
    cache.set(pathname, {
      bytes,
      etag: '"' + createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '"',
      mtimeMs: stats.mtimeMs,
      size: stats.size,
    })
  }

  const fresh = cache.get(pathname)
  return { file: entry.file, type: entry.type, bytes: fresh.bytes, etag: fresh.etag }
}

export { PACKAGE_ROOT }
