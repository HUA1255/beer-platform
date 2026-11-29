// 开发调试：把 DSH 网页版当前的登录链接写到 Beer 数据目录，供 Claude 在内置浏览器里打开调试。
//
// DSH Desktop 0.14 起不再把 `dsh web: http://…?token=…` 打印进 harness.log，令牌每次启动随机、
// 只在 harness 内存里。Beer 本来就注入了 webServer 和 connection，能和 DSH 窗口一样生成这条链接。
//
// 开关：数据目录（root）里有空文件 `dev-mode` 才写，默认不写。
//   - 有 dev-mode：把链接写进 `dev-web-url`（权限 0600，只有本机用户能读），每次启动都更新；
//   - 没有 dev-mode：不写，已有的 `dev-web-url` 顺手删掉，免得旧链接留在磁盘上。
// 这条链接等于 DSH 的完整控制权，和 0.13 写进 harness.log 的是同一样东西；不要外传。
import { rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const DEV_MODE_FILE = 'dev-mode'
export const DEV_WEB_URL_FILE = 'dev-web-url'

/**
 * 按开关写 / 删链接文件。webServer 还没绑定端口时返回 'pending'，调用方稍后再试。
 * @returns 'written' | 'removed' | 'pending'
 */
export async function syncDevWebUrl({ root, webServer, connection }) {
  const target = join(root, DEV_WEB_URL_FILE)
  if (!(await exists(join(root, DEV_MODE_FILE)))) {
    await rm(target, { force: true })
    return 'removed'
  }
  const port = webServer?.port
  if (!port || typeof connection?.authenticatedUrl !== 'function') return 'pending'
  const protocol = webServer.protocol ?? 'http:'
  const url = connection.authenticatedUrl(`${protocol}//127.0.0.1:${port}/`)
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, url + '\n', { mode: 0o600 })
  await rename(temp, target)
  return 'written'
}

/**
 * 插件启动后调用：端口还没绑定时每秒再试一次，最多试 retries 次；任何错误只记一条日志，
 * 不影响 Beer 本身。返回停止重试的函数（插件卸载时调用）。
 */
export function startDevWebUrl(deps, { retries = 60, intervalMs = 1000, log = console.error } = {}) {
  let timer = null
  let stopped = false
  let left = retries
  const attempt = async () => {
    if (stopped) return
    try {
      const result = await syncDevWebUrl(deps)
      if (result === 'pending' && left-- > 0 && !stopped) timer = setTimeout(attempt, intervalMs)
    } catch (e) {
      log(`Beer 没能写开发调试链接：${e?.message ?? e}`)
    }
  }
  void attempt()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}
