// 平台清单（#64）：哪些链接交给家里（POST /links），由家里决定走哪条流程。
// 链接规则的唯一出处是家里的 GET /links/platforms；这里第一次用到时读一次并缓存（每个 Beer 实例一份），
// 读不到（家里没开、旧版本家里没有这个接口）就用内置清单，过 RETRY_MS 再试。
// 内置清单是家里清单的离线副本：两边的测试用同一份样例（home/tests/fixtures/link_platforms.json）。
//
// 匹配规则和家里一致：只认 http / https；主机名（去掉末尾的点、转小写）等于清单里的域名或以「.<域名>」结尾；
// path 为 null 时不限路径，否则是从路径开头匹配的正则；按清单顺序取第一个命中的平台。
//
//   linkPlatforms(ctx)        → 当前清单（必要时先读家里）
//   matchPlatform(url, list)  → 命中的平台 { key, name, hosts, path } 或 null
//   firstLinkOf(text)         → 分享文字里的第一个 http(s) 链接；没有时返回 null
import { homeJson } from './home-client.js'

export const BUILTIN_PLATFORMS = Object.freeze([
  { key: 'bilibili', name: 'B 站', hosts: ['bilibili.com', 'b23.tv'], path: null },
  { key: 'youtube', name: 'YouTube', hosts: ['youtube.com', 'youtu.be'], path: null },
  { key: 'x', name: 'X', hosts: ['x.com', 'twitter.com'], path: '^/[A-Za-z0-9_]+/status/[0-9]+/?$' },
  { key: 'zhihu', name: '知乎', hosts: ['zhihu.com'], path: '^/zvideo/[0-9]+(/|$)' },
  { key: 'xiaohongshu', name: '小红书', hosts: ['xiaohongshu.com', 'rednote.com', 'xhslink.com', 'xhslink.cn'], path: null },
  // 公众号单篇文章（#97）：/s/<短 ID> 或 /s?__biz=...；主页、合集不交给家里
  { key: 'wechat', name: '公众号', hosts: ['mp.weixin.qq.com'], path: '^/s(/[A-Za-z0-9_-]+)?/?$' },
])

const FETCH_TIMEOUT_MS = 3_000
const RETRY_MS = 5 * 60 * 1000
const caches = new WeakMap()

/** 当前清单：家里读到过就用家里的，否则用内置的（失败后 RETRY_MS 内不再打扰家里）。 */
export async function linkPlatforms(ctx) {
  if (!ctx.capabilities.home) return BUILTIN_PLATFORMS
  let cache = caches.get(ctx)
  if (!cache || cache.base !== ctx.config.homeApiBase) {
    cache = { base: ctx.config.homeApiBase, list: null, failedAt: 0, inflight: null }
    caches.set(ctx, cache)
  }
  if (cache.list) return cache.list
  if (cache.failedAt && ctx.now().getTime() - cache.failedAt < RETRY_MS) return BUILTIN_PLATFORMS
  cache.inflight ??= loadFromHome(ctx).finally(() => { cache.inflight = null })
  const list = await cache.inflight
  if (list) cache.list = list
  else cache.failedAt = ctx.now().getTime()
  return list ?? BUILTIN_PLATFORMS
}

async function loadFromHome(ctx) {
  try {
    const body = await homeJson(ctx, 'GET', '/links/platforms', { timeout: FETCH_TIMEOUT_MS })
    return validPlatforms(body?.platforms)
  } catch {
    return null
  }
}

/** 家里给的清单逐项校验；有一项不对就整份不用（退回内置清单），免得规则错一半。 */
export function validPlatforms(raw) {
  if (!Array.isArray(raw) || !raw.length) return null
  const list = []
  for (const item of raw) {
    if (!item || typeof item.key !== 'string' || !item.key || typeof item.name !== 'string' || !item.name) return null
    if (!Array.isArray(item.hosts) || !item.hosts.length || !item.hosts.every(h => typeof h === 'string' && h)) return null
    if (item.path !== null && typeof item.path !== 'string') return null
    if (item.path !== null) {
      try { new RegExp(item.path) } catch { return null }
    }
    list.push(Object.freeze({ key: item.key, name: item.name, hosts: [...item.hosts], path: item.path }))
  }
  return Object.freeze(list)
}

/** 链接（字符串或 URL）命中的平台；不是 http(s) 链接或不在清单里时返回 null。 */
export function matchPlatform(raw, list = BUILTIN_PLATFORMS) {
  let url
  try {
    url = raw instanceof URL ? raw : new URL(String(raw).trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return null
  const path = url.pathname || '/'
  return list.find(p =>
    p.hosts.some(h => host === h || host.endsWith(`.${h}`)) &&
    (p.path === null || new RegExp(p.path).test(path))) ?? null
}

// 链接到空白或中文标点为止（小红书「复制链接」的分享文字：标题 + 链接 + 「复制本条信息，打开【小红书】App…」）
const LINK_RE = /https?:\/\/[^\s<>"'`，。！？、；：“”‘’（）【】《》「」]+/i
// 链接末尾粘着的英文标点不算链接
const TRAILING = /[.,;:!?)\]}]+$/

/** 分享文字里的第一个 http(s) 链接；本身就是链接时原样返回（去掉首尾空白）。 */
export function firstLinkOf(text) {
  if (typeof text !== 'string') return null
  const m = LINK_RE.exec(text)
  if (!m) return null
  return m[0].replace(TRAILING, '') || null
}
