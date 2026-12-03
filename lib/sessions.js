/**
 * 会话桥：把 Host 的 `ctx.sessionController` 收窄成面板要的两件事 ——
 * 「认一认当前会话是谁」和「把这段文本投进那个会话」。
 *
 * 为什么走 Host 服务而不是让浏览器直接发：会话的 prompt 是 Host 权威状态，
 * Client 侧的 remote 命名空间是给第一方包用的生成代码；插件这里用服务端
 * 调 Host 服务，面板只跟自己的同源 HTTP 路由说话。
 *
 * 投递用 `mode: 'queue'`：不打断目标会话正在跑的回合，只把这条投进它的收件箱 ——
 * 用户在会话里点「修复」，期待的是「它下一轮会看到」，不是「当场把当前这轮掐掉」。
 */
import { randomUUID } from 'node:crypto'

import { SUPPORTED_IMAGE_TYPES } from './bug-images.js'
import { AppError, badRequest, sessionNotFound } from './errors.js'

/** Host 调用自身的超时：这些都是本机调用，慢到这个程度就是出问题了。 */
const HOST_CALL_TIMEOUT_MS = 15000

/** 取路径最后一段（Win/Posix 分隔符都认）。 */
export function basenameOf(path) {
  const text = typeof path === 'string' ? path.trim() : ''
  if (text === '') return ''
  const parts = text.split(/[\\/]+/).filter((part) => part !== '')
  return parts.length === 0 ? '' : parts[parts.length - 1]
}

/** 会话 id 的短写法：标题与 cwd 都没有时至少还能认出是哪一个。 */
function shortId(sessionId) {
  const text = String(sessionId ?? '')
  return text.length > 8 ? text.slice(0, 8) : text
}

/**
 * 归一投递载荷：字符串等价于「只有文本」；图片只收 Host 支持的那几种类型，
 * 其它一律丢掉（塞进去会被 Host 拒掉，进而把整条消息一起带走）。
 */
function normalizePayload(payload) {
  if (typeof payload === 'string') return { text: payload, images: [] }
  if (payload === null || typeof payload !== 'object') return { text: '', images: [] }
  const text = typeof payload.text === 'string' ? payload.text : ''
  const images = Array.isArray(payload.images)
    ? payload.images.filter((image) => (
      image !== null && typeof image === 'object' &&
      SUPPORTED_IMAGE_TYPES.includes(String(image.mediaType ?? '')) &&
      typeof image.data === 'string' && image.data !== ''
    ))
    : []
  return { text, images }
}

/** 把 Host 抛出来的东西归成面板认得的错误码。 */function classifyPromptError(error, sessionId) {
  const code = String(error?.code ?? '')
  const message = String(error?.message ?? error)
  const haystack = (code + ' ' + message).toLowerCase()
  if (haystack.includes('not-found') || haystack.includes('not found')) return sessionNotFound(sessionId)
  if (haystack.includes('agent-busy') || haystack.includes('busy')) {
    return new AppError('session-busy', '目标会话正忙，这次投递没有进去', {
      httpStatus: 409,
      hint: '等它这一轮跑完再点一次「修复」',
      detail: error,
    })
  }
  // Host 在接纳 prompt 前会校验该会话当前路由的 provider 有没有适配器：
  // 那个会话若选了一个没配 key 的模型，投递会以 model-unavailable 被拒。
  if (haystack.includes('model-unavailable') || haystack.includes('no adapter serves')) {
    return new AppError('session-model-unavailable', '目标会话选的模型当前不可用（没有适配器在服务这个 provider）', {
      httpStatus: 409,
      hint: '切到那个会话，选一个当前可用的模型，再回来点「修复」',
      detail: error,
    })
  }
  return new AppError('session-prompt-failed', '发送到会话失败：' + message, { httpStatus: 502, detail: error })
}

/**
 * @param {{ getSessionController: () => object|null, logger?: { warn?: Function } }} options
 */
export function createSessionBridge(options = {}) {
  const logger = options.logger ?? {}
  const getController = typeof options.getSessionController === 'function' ? options.getSessionController : () => null

  function controllerOf() {
    const controller = getController()
    return controller !== null && typeof controller === 'object' ? controller : null
  }

  async function titleOf(controller, summary) {
    try {
      if (typeof controller.projections !== 'function') return null
      const baseline = await controller.projections({ sessionId: summary.sessionId }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
      const title = baseline?.values?.title
      return typeof title === 'string' && title.trim() !== '' ? title.trim() : null
    } catch (error) {
      logger.warn?.('[dsh-zentao-bugfix] 读会话标题失败（回退到目录名）：' + String(error?.message ?? error))
      return null
    }
  }

  return {
    /**
     * 认一认「当前会话」是谁 —— 面板把外壳给的 sessionId 传回来，这里查它的标题 / 目录 / 是否在跑。
     * 查不到（会话被删或归档）与查不了（服务不可用）必须分开报，否则面板会把两种情况说成同一句。
     *
     * @param {string} sessionId
     * @returns {Promise<{ available: boolean, found: boolean, sessionId: string, title: string,
     *   cwd: string, running: boolean, error?: string }>}
     */
    async describeSession(sessionId) {
      const id = String(sessionId ?? '').trim()
      const controller = controllerOf()
      if (controller === null || typeof controller.list !== 'function') {
        return {
          available: false,
          found: false,
          sessionId: id,
          title: '',
          cwd: '',
          running: false,
          error: 'DSH 会话服务不可用（这台 DSH 没有加载 session-controller）',
        }
      }
      if (id === '') {
        return {
          available: true,
          found: false,
          sessionId: '',
          title: '',
          cwd: '',
          running: false,
          error: '没有拿到当前会话 id：请从某个会话的右侧栏打开这个面板',
        }
      }

      let raw
      try {
        const value = await controller.list({}, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
        raw = Array.isArray(value?.items) ? value.items : []
      } catch (error) {
        return {
          available: false,
          found: false,
          sessionId: id,
          title: '',
          cwd: '',
          running: false,
          error: '读取会话列表失败：' + String(error?.message ?? error),
        }
      }

      const found = raw.find((item) => item !== null && typeof item === 'object' && String(item.sessionId ?? '') === id)
      if (found === undefined) {
        return { available: true, found: false, sessionId: id, title: '', cwd: '', running: false }
      }
      const cwd = typeof found.cwd === 'string' ? found.cwd.trim() : ''
      const title = await titleOf(controller, found)
      return {
        available: true,
        found: true,
        sessionId: id,
        title: title ?? (basenameOf(cwd) || shortId(id)),
        cwd,
        running: found.running === true,
      }
    },

    /**
     * 把一段内容投进指定会话：一条文本，外加若干图片（Bug 重现步骤里的截图）。
     *
     * @param {string} sessionId
     * @param {string|{ text?: string, images?: object[] }} payload - 只给字符串时等于「只有文本」
     * @returns {Promise<{ accepted: true, sessionId: string, mode: 'queue', requestId: string, imageCount: number }>}
     */
    async sendPrompt(sessionId, payload) {
      const controller = controllerOf()
      if (controller === null || typeof controller.prompt !== 'function') {
        throw new AppError('session-unavailable', 'DSH 会话服务不可用，无法投递', { httpStatus: 503 })
      }
      const id = String(sessionId ?? '').trim()
      if (id === '') throw badRequest('要投递到哪个会话？会话 id 不能为空', 'invalid-session-id')

      const { text, images } = normalizePayload(payload)
      if (text.trim() === '' && images.length === 0) throw badRequest('投递内容不能为空', 'empty-prompt')

      const content = []
      // 文本在前、图片在后：模型先读到「这是哪个 Bug」，再看图。
      if (text.trim() !== '') content.push({ type: 'text', text })
      for (const image of images) {
        content.push({
          type: 'image',
          mediaType: image.mediaType,
          data: image.data,
          ...(typeof image.name === 'string' && image.name !== '' ? { name: image.name } : {}),
        })
      }

      const requestId = randomUUID()
      try {
        await controller.prompt({
          requestId,
          sessionId: id,
          mode: 'queue',
          content,
        }, AbortSignal.timeout(HOST_CALL_TIMEOUT_MS))
      } catch (error) {
        throw classifyPromptError(error, id)
      }
      return { accepted: true, sessionId: id, mode: 'queue', requestId, imageCount: images.length }
    },
  }
}
