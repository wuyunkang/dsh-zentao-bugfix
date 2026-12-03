/**
 * 解析 DSH 数据目录与插件自己的存储路径。
 * 只依赖 node 内置模块 —— 插件不在 DSH 仓库内，不 import 任何 @deepseek-ai 包。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** DSH 主目录：优先 `DSH_HOME`，否则 `~/.dsh`。 */
export function resolveDshHome(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

/** 插件数据目录：状态文件、降级用密钥都在这里。 */
export function resolveDataDir(configured, env = process.env) {
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(resolveDshHome(env), 'dsh-zentao-bugfix')
}
