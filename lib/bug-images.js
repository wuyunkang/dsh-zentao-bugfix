/**
 * 把 Bug 重现步骤里的图片取成能投进会话的附件。
 *
 * 会话的 prompt 支持 `{ type: 'image', mediaType, data }`，所以站内图片由插件在
 * 服务端带着 Token 取回来再转 base64 —— 浏览器那边给不出禅道的登录态。
 *
 * 三条克制：
 * 1. **一张图坏掉不能拖垮整条投递**：失败的那张记进 `skipped`，其余照发；
 * 2. **数量与体积都有上限**：无上限地往会话里塞图，等于把一次代码修复变成一次图片搬运；
 * 3. 类型只认 Host 明确支持的那几种，其余宁可跳过 —— 塞进去会被拒，整条消息一起失败。
 */

/** Host 的 prompt 附件支持这些图片类型；其余一律不发。 */
export const SUPPORTED_IMAGE_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

const EXTENSION_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
})

const DEFAULT_MAX_COUNT = 4
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

/**
 * 归一媒体类型：`content-type` 优先（去掉 charset 之类的参数），
 * 缺失或不认识时按地址扩展名兜底；两者都给不出受支持的类型就返回 null。
 */
export function mediaTypeOf(contentType, url) {
  const declared = String(contentType ?? '').split(';')[0].trim().toLowerCase()
  if (SUPPORTED_IMAGE_TYPES.includes(declared)) return declared
  if (declared !== '' && declared !== 'application/octet-stream') return null

  let pathname = ''
  try {
    pathname = new URL(String(url ?? '')).pathname
  } catch {
    pathname = String(url ?? '')
  }
  const match = /\.([a-z0-9]+)$/i.exec(pathname)
  if (match === null) return null
  return EXTENSION_TYPES[match[1].toLowerCase()] ?? null
}

/** 给附件起个名字：Host 只是用来展示，缺了就留空。 */
function nameOf(alt, url, index) {
  const text = typeof alt === 'string' ? alt.trim() : ''
  if (text !== '') return text
  if (typeof url === 'string' && url !== '') {
    const tail = url.split('/').pop() ?? ''
    if (tail !== '') return tail.split('?')[0]
  }
  return 'bug-image-' + String(index + 1)
}

/**
 * @param {{ fetchBinary: Function }|null} client - 已登录的禅道客户端
 * @param {object[]} images - `normalizeBug(...).images`
 * @param {{ maxCount?: number, maxBytes?: number }} [options]
 * @returns {Promise<{ attachments: object[], skipped: {url: string, reason: string}[], requested: number }>}
 */
export async function collectBugImages(client, images, options = {}) {
  const list = Array.isArray(images) ? images : []
  if (list.length === 0) return { attachments: [], skipped: [], requested: 0 }
  if (client === null || client === undefined || typeof client.fetchBinary !== 'function') {
    return { attachments: [], skipped: [], requested: 0 }
  }

  const maxCount = Number.isFinite(options.maxCount) && options.maxCount > 0
    ? Math.floor(options.maxCount)
    : DEFAULT_MAX_COUNT
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? Math.floor(options.maxBytes)
    : DEFAULT_MAX_BYTES

  const attachments = []
  const skipped = []
  let index = 0

  for (const image of list) {
    const current = index
    index += 1
    if (attachments.length >= maxCount) {
      skipped.push({ url: image.url ?? '内嵌图片', reason: '超过本次投递的图片数量上限（' + maxCount + ' 张）' })
      continue
    }

    if (image.kind === 'data') {
      const mediaType = SUPPORTED_IMAGE_TYPES.includes(image.mediaType) ? image.mediaType : null
      if (mediaType === null) {
        skipped.push({ url: '内嵌图片', reason: '不支持的图片类型：' + String(image.mediaType ?? '未知') })
        continue
      }
      attachments.push({ mediaType, data: String(image.base64 ?? ''), name: nameOf(image.alt, '', current) })
      continue
    }

    const url = String(image.url ?? '')
    try {
      const file = await client.fetchBinary(url, { maxBytes })
      const mediaType = mediaTypeOf(file.contentType, url)
      if (mediaType === null) {
        skipped.push({ url, reason: '拿到的不是支持的图片类型：' + String(file.contentType ?? '未知') })
        continue
      }
      attachments.push({ mediaType, data: file.bytes.toString('base64'), name: nameOf(image.alt, url, current) })
    } catch (error) {
      skipped.push({ url, reason: String(error?.message ?? error) })
    }
  }

  return { attachments, skipped, requested: list.length }
}
