/**
 * dsh-zentao-bugfix — Host / Node 半边。
 *
 * 职责：
 * 1. 在 `<mountPath>` 下提供面板页与 API —— 右侧侧边栏用 iframe 打开它；
 * 2. 把三件能力接进面板：禅道 HTTP 客户端、DSH 会话服务（认当前会话 + 投递 prompt）、
 *    凭据服务（存禅道密码）。
 *
 * Host装配通过 node 内置模块与 ctx 服务；日志Excel模块另用固定版本ExcelJS。
 * 不 import 任何 @deepseek-ai 包；插件不在DSH仓库内也可解析，无需构建步骤。
 *
 * `sessionController` 与 `credentials` 都是**可选**能力：拿不到时插件照常加载，
 * 面板会在用到的那一刻给出「能力不可用」的可读提示，而不是整个插件 FAILED。
 */
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { resolveConfig } from './lib/config.js'
import { createZentaoGateway } from './lib/gateway.js'
import { panelBootPayload, renderPanelPage } from './lib/panel.js'
import { resolveDataDir } from './lib/paths.js'
import { createRequestHandler } from './lib/router.js'
import { createSecretStore } from './lib/secrets.js'
import { createSessionBridge } from './lib/sessions.js'
import { readStatic } from './lib/static.js'
import { createStateStore } from './lib/store.js'
import { createWorklogStore } from './lib/worklogs/store.js'
import { createWorklogService } from './lib/worklogs/service.js'
import { createWorklogLease } from './lib/worklogs/lease.js'

/** 插件版本（面板上显示，便于确认装的是哪一版）。 */
const { version: PLUGIN_VERSION } = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
)

/** 插件名（cordis 契约字段）。 */
export const name = 'dsh-zentao-bugfix'

/** 注册 `<mountPath>/*` 路由；webServer 不可用时只告警，不阻塞插件加载。 */
function installRoutes(ctx, state) {
  ctx.inject(['webServer'], (scoped) => {
    scoped.effect(() => {
      const webServer = scoped.get('webServer')
      if (!webServer || typeof webServer.register !== 'function') {
        ctx.logger?.warn?.('[dsh-zentao-bugfix] webServer 不可用，HTTP 路由未注册（面板打不开）')
        return undefined
      }
      return webServer.register({
        kind: 'prefix',
        path: state.config.mountPath,
        handler: createRequestHandler(state),
      })
    }, 'dsh-zentao-bugfix: HTTP 路由')
  })
}

/**
 * 接上 Host 的会话服务。
 *
 * 用 scoped.effect 记下真实实例、并在服务消失时清空：服务是可选能力，
 * 它晚到就该晚接上，它走了面板就该老实说「投递不了」。
 */
function installSessionController(ctx, state) {
  ctx.inject(['sessionController'], (scoped) => {
    scoped.effect(() => {
      const controller = scoped.get('sessionController')
      state.sessionController = controller ?? null
      ctx.logger?.info?.('[dsh-zentao-bugfix] 已接上 DSH 会话服务（可以把 Bug 投递给当前会话）')
      return () => {
        if (state.sessionController === controller) state.sessionController = null
      }
    }, 'dsh-zentao-bugfix: 会话服务')
  })
}

/** 接上凭据服务；拿不到时密码退回插件数据目录里的加密文件。 */
function installCredentials(ctx, state) {
  ctx.inject(['credentials'], (scoped) => {
    scoped.effect(() => {
      const credentials = scoped.get('credentials')
      state.credentials = credentials ?? null
      return () => {
        if (state.credentials === credentials) state.credentials = null
      }
    }, 'dsh-zentao-bugfix: 凭据服务')
  })
}

/**
 * 插件入口。同步完成全部注册（路由先就位，初始化期间接口回 503），
 * 返回的 Promise 才是异步初始化 —— 失败会让 fiber FAILED 并响亮报错。
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)

  if (!config.enabled) {
    ctx.logger?.info?.('[dsh-zentao-bugfix] 已在配置中禁用')
    return undefined
  }

  const dataDir = resolveDataDir(config.dataDir)
  const state = {
    config,
    logger: ctx.logger,
    version: PLUGIN_VERSION,
    ready: false,
    dataDir,
    /** 由 install* 回调填入的可选能力。 */
    sessionController: null,
    credentials: null,
    store: null,
    secrets: null,
    gateway: null,
    sessions: null,
    bootPayload: () => panelBootPayload(config),
    renderPanel: () => renderPanelPage(config),
    readStatic,
  }

  /**
   * 凭据服务的延迟代理：服务绑定是异步的，而 secrets 实例在 apply 期间就要造出来。
   * 代理把「服务还没到」与「服务不可用」都收敛成「不可写 → 走本地加密文件」。
   */
  const credentialsProxy = {
    async resolve(ref) {
      const service = state.credentials
      if (service === null || typeof service.resolve !== 'function') return undefined
      return service.resolve(ref)
    },
    async describe(ref) {
      const service = state.credentials
      if (service === null || typeof service.describe !== 'function') return { configured: false, writable: true }
      return service.describe(ref)
    },
    async set(ref, value) {
      const service = state.credentials
      if (service === null || typeof service.set !== 'function') throw new Error('凭据服务不可用')
      return service.set(ref, value)
    },
    async unset(ref) {
      const service = state.credentials
      if (service === null || typeof service.unset !== 'function') return undefined
      return service.unset(ref)
    },
  }

  state.store = createStateStore({ filePath: join(dataDir, 'state.json'), logger: ctx.logger })
  state.secrets = createSecretStore({
    ref: config.credentialRef,
    credentials: credentialsProxy,
    filePath: join(dataDir, 'secrets.json'),
    keyPath: join(dataDir, 'secret.key'),
    logger: ctx.logger,
  })
  state.gateway = createZentaoGateway({
    store: state.store,
    secrets: state.secrets,
    logger: ctx.logger,
    requestTimeoutMs: config.requestTimeoutMs,
  })
  state.worklogStore = createWorklogStore({ dataDir })
  state.worklogs = createWorklogService({ store: state.worklogStore, gateway: state.gateway, lease: createWorklogLease({ dataDir }), logger: ctx.logger })
  state.sessions = createSessionBridge({
    getSessionController: () => state.sessionController,
    logger: ctx.logger,
  })

  // 主页面与 iframe 都用同一份公开白名单；desktop boot 也读取这个结构化 global。
  // 不发布 config 本身（其中含 token / credentialRef / dataDir 等非公开字段）。
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: '__DSH_ZENTAO_BUGFIX__', value: state.bootPayload() })
  })
  installRoutes(ctx, state)
  installSessionController(ctx, state)
  installCredentials(ctx, state)

  return (async () => {
    await mkdir(dataDir, { recursive: true })
    await state.store.load()
    await state.worklogStore.load()
    state.ready = true
    ctx.logger?.info?.(
      '[dsh-zentao-bugfix] 就绪：挂载 ' + config.mountPath + '，数据目录 ' + dataDir +
      '，凭据引用 ' + config.credentialRef,
    )
  })()
}
