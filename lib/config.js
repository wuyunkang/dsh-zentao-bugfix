/**
 * 配置解析与校验。
 *
 * 非法配置在**加载期**响亮失败（抛错 → fiber FAILED），不做静默兜底：
 * 一个写错的 mountPath 或凭据引用名应该在启动日志里就看得见，
 * 而不是等用户点了「登录」才发现请求打到了别的地方。
 *
 * 所有可调参数都在这里，别处不硬编码。
 */

export const DEFAULTS = Object.freeze({
  enabled: true,
  mountPath: '/dsh-zentao-bugfix',
  tabLabel: '禅道 Bug',
  credentialRef: 'ZENTAO_PASSWORD',
  dataDir: null,
  requestTimeoutMs: 15000,
  pageSize: 50,
  allowRemote: false,
  token: '',
  promptTemplate: null,
})

function requireBoolean(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new Error(key + ' 必须是布尔值')
  return value
}

function requireString(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(key + ' 必须是字符串')
  return value
}

/** 绝对路径前缀：必须以 `/` 开头、不能是根、不能以 `/` 结尾。 */
function requireMountPath(value, key, fallback) {
  const raw = requireString(value, key, fallback).trim()
  if (!raw.startsWith('/')) throw new Error(key + ' 必须以 / 开头')
  if (raw === '/') throw new Error(key + ' 不能是根路径')
  if (raw.endsWith('/')) throw new Error(key + ' 不能以 / 结尾')
  return raw
}

function requirePositiveNumber(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new Error(key + ' 必须是正有限数')
  return number
}

/** 非空字符串（去掉首尾空白后判断）。 */
function requireLabel(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(key + ' 必须是字符串')
  const raw = value.trim()
  if (raw === '') throw new Error(key + ' 不能为空')
  return raw
}

/**
 * 凭据引用名：DSH credentials 用 POSIX 风格环境变量名定位一条凭据，
 * 名字不合法时 `ctx.credentials` 会整条拒绝 —— 这里提前拦住。
 */
function requireCredentialRef(value, fallback) {
  const raw = requireLabel(value, 'credentialRef', fallback)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) {
    throw new Error('credentialRef 必须是合法的环境变量名（字母或下划线开头，只含字母数字下划线）')
  }
  return raw
}

/** 数据目录：留空走默认（`~/.dsh/dsh-zentao-bugfix`），给了就必须非空。 */
function requireDataDir(value) {
  if (value === undefined || value === null) return DEFAULTS.dataDir
  if (typeof value !== 'string') throw new Error('dataDir 必须是字符串')
  const raw = value.trim()
  return raw === '' ? DEFAULTS.dataDir : raw
}

/**
 * 投递文案模板：留空用内置模板；给了就必须至少带 `{id}` ——
 * 一条不含 Bug 编号的模板发到会话里，agent 无从知道自己要修哪一个。
 */
function requireTemplate(value) {
  if (value === undefined || value === null) return DEFAULTS.promptTemplate
  if (typeof value !== 'string') throw new Error('promptTemplate 必须是字符串')
  const raw = value.trim()
  if (raw === '') return DEFAULTS.promptTemplate
  if (!raw.includes('{id}')) throw new Error('promptTemplate 必须包含 {id}（否则投递出去的文案说不清是哪个 Bug）')
  return raw
}

/**
 * @param {object|undefined|null} rawConfig - cordis 下发的插件 config
 * @returns {{ enabled: boolean, mountPath: string, tabLabel: string, credentialRef: string,
 *   dataDir: string|null, requestTimeoutMs: number, pageSize: number,
 *   allowRemote: boolean, token: string, promptTemplate: string|null }}
 */
export function resolveConfig(rawConfig) {
  const raw = rawConfig ?? {}
  if (typeof raw !== 'object') throw new Error('插件 config 必须是对象')

  return {
    enabled: requireBoolean(raw.enabled, 'enabled', DEFAULTS.enabled),
    mountPath: requireMountPath(raw.mountPath, 'mountPath', DEFAULTS.mountPath),
    tabLabel: requireLabel(raw.tabLabel, 'tabLabel', DEFAULTS.tabLabel),
    credentialRef: requireCredentialRef(raw.credentialRef, DEFAULTS.credentialRef),
    dataDir: requireDataDir(raw.dataDir),
    requestTimeoutMs: requirePositiveNumber(raw.requestTimeoutMs, 'requestTimeoutMs', DEFAULTS.requestTimeoutMs),
    pageSize: requirePositiveNumber(raw.pageSize, 'pageSize', DEFAULTS.pageSize),
    allowRemote: requireBoolean(raw.allowRemote, 'allowRemote', DEFAULTS.allowRemote),
    token: requireString(raw.token, 'token', DEFAULTS.token),
    promptTemplate: requireTemplate(raw.promptTemplate),
  }
}
