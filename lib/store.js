/**
 * 插件状态：禅道站点、账号、上次选的「项目 + 执行」。
 *
 * 两条硬约定：
 * 1. **密码与 Token 不进这个文件**（密码归 credentials 服务，Token 只在内存里）——
 *    状态文件是普通 JSON，谁都能读；
 * 2. 读取永不因为脏数据把用户的东西删掉：畸形 JSON 只告警并按空状态启动。
 *
 * 投递目标是「当前会话」而不是记住下来的绑定会话，所以这里没有会话映射 ——
 * 少一份会过期的缓存，就少一类「表里记着但会话早就没了」的故障。
 *
 * 写入走「临时文件 + rename」的原子替换，并且串行化：面板上连点两下不会写坏文件。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const STATE_VERSION = 1

let tempCounter = 0

function defaultSelection() {
  return { projectId: null, projectName: '', executionId: null, executionName: '' }
}

function defaultState() {
  return {
    version: STATE_VERSION,
    site: '',
    account: '',
    selection: defaultSelection(),
  }
}

function asText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 归一化一个可能来自旧版本 / 手改过的状态对象（不认识的键一律忽略）。 */
function normalizeState(raw) {
  const state = defaultState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return state

  state.site = asText(raw.site)
  state.account = asText(raw.account)

  if (raw.selection !== null && typeof raw.selection === 'object') {
    const selection = raw.selection
    state.selection.projectId = Number.isFinite(Number(selection.projectId)) && Number(selection.projectId) > 0
      ? Number(selection.projectId)
      : null
    state.selection.executionId = Number.isFinite(Number(selection.executionId)) && Number(selection.executionId) > 0
      ? Number(selection.executionId)
      : null
    state.selection.projectName = asText(selection.projectName)
    state.selection.executionName = asText(selection.executionName)
  }
  return state
}

/**
 * @param {{ filePath: string, logger?: { warn?: Function, info?: Function } }} options
 */
export function createStateStore(options) {
  const filePath = options.filePath
  if (typeof filePath !== 'string' || filePath === '') throw new Error('状态文件路径不能为空')
  const logger = options.logger ?? {}
  let state = defaultState()
  let chain = Promise.resolve()

  /** 把一次写操作排进写链：失败不回滚前面的写，但会被调用方看到。 */
  function enqueue(task) {
    const next = chain.then(task, task)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  async function persist() {
    const text = JSON.stringify(state, null, 2) + '\n'
    const temporary = filePath + '.tmp-' + process.pid + '-' + (tempCounter += 1)
    await mkdir(dirname(filePath), { recursive: true })
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, filePath)
  }

  return {
    /** 读盘；文件不存在按首次运行处理，畸形内容告警后按空状态启动。 */
    async load() {
      let text
      try {
        text = await readFile(filePath, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        state = defaultState()
        return state
      }
      try {
        state = normalizeState(JSON.parse(text))
      } catch (error) {
        logger.warn?.('[dsh-zentao-bugfix] 状态文件不是合法 JSON，本次按空状态启动（文件保留原样）：' + String(error?.message ?? error))
        state = defaultState()
      }
      return state
    },

    /** 状态快照：外部改它不会污染内部。 */
    getState() {
      return {
        version: state.version,
        site: state.site,
        account: state.account,
        selection: { ...state.selection },
      }
    },

    async setSite(siteUrl) {
      return enqueue(async () => {
        state.site = asText(siteUrl)
        await persist()
        return state.site
      })
    },

    async setAccount(account) {
      return enqueue(async () => {
        state.account = asText(account)
        await persist()
        return state.account
      })
    },

    /** 记下上次选的「项目 + 执行」；没给的字段保持原值。 */
    async setSelection(patch = {}) {
      return enqueue(async () => {
        const next = { ...state.selection }
        for (const key of ['projectId', 'executionId']) {
          if (Object.prototype.hasOwnProperty.call(patch, key)) {
            const value = Number(patch[key])
            next[key] = Number.isFinite(value) && value > 0 ? value : null
          }
        }
        for (const key of ['projectName', 'executionName']) {
          if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = asText(patch[key])
        }
        state.selection = next
        await persist()
        return { ...state.selection }
      })
    },
  }
}
