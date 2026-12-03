/** 日志专用路由；由外层router执行同源/回环/令牌/ready检查。 */
import { AppError } from '../errors.js'
const MAX_JSON = 15 * 1024 * 1024 // 10MiB Excel的base64及元数据
const MAX_EDIT = 2 * 1024 * 1024
const fail = (message, status = 400) => new AppError('worklog-request', message, { httpStatus: status })
export async function readWorklogBody(request, limit = MAX_EDIT) {
  let bytes = 0, parts = []
  if (typeof request?.[Symbol.asyncIterator] === 'function') {
    for await (const chunk of request) {
      const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      bytes += part.length
      if (bytes > limit) throw fail('日志请求体超过安全上限', 413)
      parts.push(part)
    }
  } else {
    const data = typeof request.body === 'object' && !Buffer.isBuffer(request.body) ? JSON.stringify(request.body) : request.body ?? ''
    const part = Buffer.from(data)
    if (part.length > limit) throw fail('日志请求体超过安全上限', 413)
    parts = [part]
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
    if (value === null || Array.isArray(value) || typeof value !== 'object') throw fail('请求体必须为对象')
    return value
  } catch (e) { if (e instanceof AppError) throw e; throw fail('请求体不是有效JSON') }
}
export function createWorklogRoutes(service) {
  const rates = new Map()
  function importGate(request) {
    const key = request.socket?.remoteAddress ?? 'local'
    const now = Date.now(), times = (rates.get(key) ?? []).filter(t => now - t < 60_000)
    if (times.length >= 10) throw fail('导入过于频繁，请一分钟后重试', 429)
    times.push(now); rates.set(key, times)
    if (rates.size > 100) for (const [k, v] of rates) if (!v.some(t => now - t < 60_000)) rates.delete(k)
  }
  return async function route(request, response, relative, url) {
    if (!relative.startsWith('/api/worklogs')) return false
    const method = String(request.method ?? 'GET').toUpperCase()
    const expect = allowed => { if (!allowed.includes(method)) throw fail('不支持此方法', 405) }
    let value
    if (relative === '/api/worklogs') { expect(['GET']); value = await service.list() }
    else if (relative === '/api/worklogs/catalog') { expect(['GET']); value = await service.catalog() }
    else if (relative === '/api/worklogs/rules') { expect(['PUT']); value = await service.saveRules((await readWorklogBody(request)).rules) }
    else if (relative === '/api/worklogs/import' || relative === '/api/worklogs/receipts/import') {
      expect(['POST']); importGate(request)
      const body = await readWorklogBody(request, MAX_JSON)
      value = relative.endsWith('/receipts/import') ? await service.importReceipt(body.receipt) : await service.importDraft(body)
    } else {
      const match = /^\/api\/worklogs\/([a-zA-Z0-9-]+)(?:\/(allocate|preflight|submit|resume|pause|receipt))?$/.exec(relative)
      if (!match) throw fail('未知日志接口', 404)
      const [, id, action] = match
      if (!action) {
        expect(['GET', 'PATCH'])
        value = method === 'GET' ? await service.get(id) : await service.edit(id, await readWorklogBody(request))
      } else if (action === 'receipt') {
        expect(['GET'])
        const format = url.searchParams.get('format') ?? 'json'
        if (!['xlsx', 'json'].includes(format)) throw fail('回执格式必须为xlsx或json')
        value = await service.receipt(id, format)
        if (format === 'xlsx') {
          response.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            'Content-Length': value.length, 'Content-Disposition': 'attachment; filename="worklog-' + id + '.xlsx"', 'Cache-Control': 'no-store' })
          response.end(value); return true
        }
      } else {
        expect(['POST'])
        const body = await readWorklogBody(request)
        if (action === 'allocate') value = await service.allocate(id, body.revision)
        else if (action === 'preflight') value = await service.preflight(id, body.revision)
        else if (action === 'pause') value = await service.pause(id, body.revision)
        else value = await service.submit(id, body)
      }
    }
    const data = Buffer.from(JSON.stringify({ ok: true, value }))
    response.writeHead(200, { 'Content-Type': 'application/json;charset=UTF-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' })
    response.end(data); return true
  }
}
