// 维护用：把桌面版当前的登录链接写到 Beer 数据目录，本机的 Agent 读它就能打开网页版，不用配对。
//
// 开关：数据目录（root）里有空文件 `dev-mode` 才写，默认不写。
//   - 有 dev-mode：启动后把链接写进 `dev-web-url`（权限 0600，只有本机用户能读），退出时删掉；
//   - 没有 dev-mode：不写，已有的 `dev-web-url` 顺手删掉。
// 链接由宿主的 `webserver/entry-url` 事件给出，令牌每次启动都换。它等于 DSH 的完整控制权，不要外传。
import { rmSync } from 'node:fs'
import { rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const DEV_MODE_FILE = 'dev-mode'
export const DEV_WEB_URL_FILE = 'dev-web-url'

/** 向宿主要带令牌的登录链接；登录服务还没就绪时没有。 */
export function loginUrl(ctx, baseUrl) {
  const entries = []
  ctx.emit(ctx.webServer, 'webserver/entry-url', baseUrl, entries)
  return entries.map(entry => entry?.url).find(url => {
    try {
      return new URL(url).origin === new URL(baseUrl).origin && new URL(url).searchParams.has('token')
    } catch { return false }
  })
}

/**
 * 按开关写 / 删链接文件。端口没绑定或登录服务没就绪时返回 'pending'，调用方稍后再试。
 * @returns 'written' | 'removed' | 'pending'
 */
export async function syncDevWebUrl({ root, ctx }) {
  const target = join(root, DEV_WEB_URL_FILE)
  if (!(await exists(join(root, DEV_MODE_FILE)))) {
    await rm(target, { force: true })
    return 'removed'
  }
  const port = ctx.webServer?.port
  const url = port && loginUrl(ctx, `${ctx.webServer.protocol ?? 'http:'}//127.0.0.1:${port}/`)
  if (!url) return 'pending'
  const temp = `${target}.${process.pid}.tmp`
  await writeFile(temp, url + '\n', { mode: 0o600 })
  await rename(temp, target)
  return 'written'
}

/**
 * 插件启动后调用：端口还没绑定时每秒再试一次，最多试 retries 次；任何错误只记一条日志，
 * 不影响 Beer 本身。返回停止函数：插件卸载时停止重试，并删掉已经失效的链接。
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
      log(`Beer 没能写出本机登录链接：${e?.message ?? e}`)
    }
  }
  void attempt()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
    rmSync(join(deps.root, DEV_WEB_URL_FILE), { force: true })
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
