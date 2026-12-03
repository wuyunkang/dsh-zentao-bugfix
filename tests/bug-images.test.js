import { test } from 'node:test'
import assert from 'node:assert/strict'

import { collectBugImages, mediaTypeOf } from '../lib/bug-images.js'

/** 假禅道客户端：fetchBinary 按 URL 表返回或抛错。 */
function fakeClient(table) {
  const calls = []
  return {
    calls,
    async fetchBinary(url, options) {
      calls.push({ url, options })
      const entry = table[url]
      if (entry === undefined) throw Object.assign(new Error('取不到：' + url), { code: 'E_HTTP_404' })
      if (typeof entry === 'function') return entry()
      return entry
    },
  }
}

const png = (bytes = 4) => ({ bytes: Buffer.alloc(bytes, 1), contentType: 'image/png' })

test('媒体类型：归一 content-type（去参数、小写），缺失或非图片时按扩展名兜底', () => {
  assert.equal(mediaTypeOf('image/png', ''), 'image/png')
  assert.equal(mediaTypeOf('IMAGE/JPEG; charset=binary', ''), 'image/jpeg')
  assert.equal(mediaTypeOf('', 'https://x.com/a.JPG'), 'image/jpeg')
  assert.equal(mediaTypeOf('', 'https://x.com/a.png?v=2'), 'image/png')
  assert.equal(mediaTypeOf('', 'https://x.com/a.gif'), 'image/gif')
  assert.equal(mediaTypeOf('', 'https://x.com/a.webp'), 'image/webp')
  // 不认识的一律 null：宁可不发，也不要塞一个 Host 会拒掉的类型
  assert.equal(mediaTypeOf('application/pdf', 'https://x.com/a.pdf'), null)
  assert.equal(mediaTypeOf('text/html', 'https://x.com/a'), null)
  assert.equal(mediaTypeOf('image/bmp', ''), null)
})

test('collectBugImages：内嵌 data 图直接用，远端图去取，取不到的老实记下来', async () => {
  const client = fakeClient({ 'https://zt.example.com/ok.png': png() })
  const result = await collectBugImages(client, [
    { kind: 'data', mediaType: 'image/png', base64: 'AAAA', alt: '粘贴的图' },
    { kind: 'remote', url: 'https://zt.example.com/ok.png', alt: '截图' },
    { kind: 'remote', url: 'https://zt.example.com/gone.png', alt: '' },
  ])

  assert.equal(result.attachments.length, 2)
  assert.deepEqual(result.attachments[0], { mediaType: 'image/png', data: 'AAAA', name: '粘贴的图' })
  assert.equal(result.attachments[1].mediaType, 'image/png')
  assert.equal(result.attachments[1].data, Buffer.alloc(4, 1).toString('base64'))
  assert.equal(result.attachments[1].name, '截图')

  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].reason, /404|取不到/)
  assert.equal(result.requested, 3)
})

test('collectBugImages：远端返回的不是图片就跳过（别让 Host 因为畸形附件拒掉整条消息）', async () => {
  const client = fakeClient({
    'https://zt.example.com/fake.png': { bytes: Buffer.from('不是图片'), contentType: 'text/html' },
    'https://zt.example.com/no-type.png': { bytes: Buffer.from([1]), contentType: '' },
  })
  const result = await collectBugImages(client, [
    { kind: 'remote', url: 'https://zt.example.com/fake.png' },
    { kind: 'remote', url: 'https://zt.example.com/no-type.png' },
  ])
  assert.equal(result.attachments.length, 1)
  assert.equal(result.attachments[0].mediaType, 'image/png')
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].reason, /不是支持的图片类型/)
})

test('collectBugImages：图片太大 / 下载失败都只影响那一张', async () => {
  const tooLarge = Object.assign(new Error('图片超过上限（999 > 10 字节）'), { code: 'E_TOO_LARGE' })
  const client = fakeClient({
    'https://zt.example.com/big.png': () => { throw tooLarge },
    'https://zt.example.com/ok.png': png(),
  })
  const result = await collectBugImages(client, [
    { kind: 'remote', url: 'https://zt.example.com/big.png' },
    { kind: 'remote', url: 'https://zt.example.com/ok.png' },
  ], { maxBytes: 10 })
  assert.equal(result.attachments.length, 1)
  assert.equal(result.skipped.length, 1)
  assert.match(result.skipped[0].reason, /太大|上限/)
})

test('collectBugImages：数量上限以内才发（避免把会话喂成图库）', async () => {
  const client = fakeClient(Object.fromEntries(
    [1, 2, 3, 4, 5, 6].map((index) => ['https://zt.example.com/' + index + '.png', png()]),
  ))
  const images = [1, 2, 3, 4, 5, 6].map((index) => ({ kind: 'remote', url: 'https://zt.example.com/' + index + '.png' }))
  const result = await collectBugImages(client, images, { maxCount: 2 })
  assert.equal(result.attachments.length, 2)
  assert.equal(result.skipped.length, 4)
  assert.match(result.skipped[0].reason, /上限/)
  // 超过上限的**不再发请求**：省掉无谓的往返
  assert.equal(client.calls.length, 2)
})

test('collectBugImages：没有图片时安静返回空结果', async () => {
  const result = await collectBugImages(fakeClient({}), [])
  assert.deepEqual(result, { attachments: [], skipped: [], requested: 0 })
  assert.deepEqual(await collectBugImages(null, [{ kind: 'remote', url: 'https://x.com/a.png' }]), {
    attachments: [], skipped: [], requested: 0,
  })
})
