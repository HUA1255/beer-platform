import { lstat, mkdir, readdir, rename, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import { hostname } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'

// 先在临时目录放入唯一的持有者标记，再原子改名。非空目录无法被另一进程替换。
// 只清理确认已退出进程的标记，不能按超时抢锁，慢请求仍可能写回钥匙串。
export async function withDirectoryLock(lock, action, busy, { shared = false } = {}) {
  // 本机 Profile 沿用旧标记。库可能位于共享盘，只尝试回收本机退出进程的锁。
  const host = shared ? createHash('sha256').update(hostname()).digest('hex') + '-' : ''
  const owner = process.pid + '-' + host + randomUUID()
  const staging = lock + '-' + owner
  async function release(dir, marker) {
    await rmdir(join(dir, marker)).catch(() => {})
    await rmdir(dir).catch(() => {}) // 已被新持有者替换时非空，不会删除它的锁
  }
  await mkdir(join(staging, owner), { recursive: true })
  try {
    try {
      await rename(staging, lock)
    } catch {
      if (!(await lstat(lock)).isDirectory()) throw new Error()
      const [marker] = await readdir(lock)
      const pid = Number(marker?.match(/^(\d+)-/)?.[1])
      if (Number.isSafeInteger(pid) && pid > 0 && marker.startsWith(pid + '-' + host)) {
        try { process.kill(pid, 0) } catch (error) {
          if (error.code === 'ESRCH') await release(lock, marker)
        }
      }
      await rename(staging, lock)
    }
  } catch {
    await release(staging, owner)
    return busy()
  }
  try {
    return await action()
  } finally {
    await release(lock, owner)
  }
}

// 同一宿主可能同时打开多个设置面板。每次轮到自己时重新读当前绑定。
const queues = new Map()
export function withProfileLock(root, action, busy) {
  const next = (queues.get(root) ?? Promise.resolve()).then(() => withDirectoryLock(root, action, busy))
  const tail = next.catch(() => {}).finally(() => {
    if (queues.get(root) === tail) queues.delete(root)
  })
  queues.set(root, tail)
  return next
}
