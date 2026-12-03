/** 跨进程写锁：同数据目录的不同DSH进程不能同时录入同站点。 */
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { AppError } from '../errors.js'
const busy = () => new AppError('worklog-busy', '该数据目录已有进程正在执行写操作，请等待；不自动绕过仍存活进程的锁', { httpStatus: 409 })
export function createWorklogLease({ dataDir }) {
  const dir = resolve(dataDir, 'worklogs', 'locks')
  return {
    async isActive(key) {
      const path = join(dir, createHash('sha256').update(String(key)).digest('hex') + '.lock')
      let owner
      try { owner = JSON.parse(await readFile(path, 'utf8')) } catch (e) { return e.code !== 'ENOENT' }
      if (!Number.isSafeInteger(owner.pid) || owner.pid < 1) return true
      try { process.kill(owner.pid, 0); return true } catch (e) { return e.code !== 'ESRCH' }
    },
    async acquire(key) {
      await mkdir(dir, { recursive: true })
      const path = join(dir, createHash('sha256').update(String(key)).digest('hex') + '.lock')
      if (resolve(path).slice(0, dir.length + 1) !== dir + (process.platform === 'win32' ? '\\' : '/')) throw busy()
      const owner = { pid: process.pid, nonce: randomUUID(), at: new Date().toISOString() }
      let handle
      try { handle = await open(path, 'wx', 0o600) }
      catch (e) {
        if (e.code !== 'EEXIST') throw e
        // 不自动删除死进程锁：无法原子比较并删除，竞争恢复可能删掉另一个进程的新锁。
        // 异常退出后由操作者确认无写进程再清理锁，批次仍按持久意图回读恢复。
        throw busy()
      }
      try { await handle.writeFile(JSON.stringify(owner), 'utf8') } finally { await handle.close() }
      let released = false
      return {
        async release() {
          if (released) return
          const current = JSON.parse(await readFile(path, 'utf8'))
          if (current.nonce !== owner.nonce || current.pid !== owner.pid) throw busy()
          await unlink(path); released = true
        },
      }
    },
  }
}
