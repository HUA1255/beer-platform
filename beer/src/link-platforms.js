// 平台链接仅在本机分类，托管操作另行核对获准站点。
//
// 匹配规则和家里一致：只认 http / https；主机名（去掉末尾的点、转小写）等于清单里的域名或以「.<域名>」结尾；
// path 为 null 时不限路径，否则是从路径开头匹配的正则；按清单顺序取第一个命中的平台。
//
//   matchPlatform(url, list)  → 命中的平台 { key, name, hosts, path } 或 null
//   firstLinkOf(text)         → 分享文字里的第一个 http(s) 链接；没有时返回 null

export const BUILTIN_PLATFORMS = Object.freeze([
  { key: 'bilibili', name: 'B 站', hosts: ['bilibili.com', 'b23.tv'], path: null },
  { key: 'youtube', name: 'YouTube', hosts: ['youtube.com', 'youtu.be'], path: null },
  { key: 'x', name: 'X', hosts: ['x.com', 'twitter.com'], path: '^/[A-Za-z0-9_]+/status/[0-9]+/?$' },
  { key: 'zhihu', name: '知乎', hosts: ['zhihu.com'], path: '^/zvideo/[0-9]+(/|$)' },
  { key: 'xiaohongshu', name: '小红书', hosts: ['xiaohongshu.com', 'rednote.com', 'xhslink.com', 'xhslink.cn'], path: null },
  // 公众号单篇文章（#97）：/s/<短 ID> 或 /s?__biz=...；主页、合集按普通链接处理
  { key: 'wechat', name: '公众号', hosts: ['mp.weixin.qq.com'], path: '^/s(/[A-Za-z0-9_-]+)?/?$' },
])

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

/** 一段文字里的全部 http(s) 链接，去掉重复的。表单、后端和对话工具共用。 */
export function linksOf(text) {
  const all = (typeof text === 'string' ? text.match(new RegExp(LINK_RE, 'gi')) ?? [] : [])
    .map(link => link.replace(TRAILING, '')).filter(link => URL.canParse(link))
  const urls = [...new Map(all.map(link => [new URL(link).href, link])).values()]
  return { urls, duplicates: all.length - urls.length }
}

/** 分享文字里的第一个 http(s) 链接；本身就是链接时原样返回（去掉首尾空白）。 */
export function firstLinkOf(text) {
  if (typeof text !== 'string') return null
  const m = LINK_RE.exec(text)
  if (!m) return null
  return m[0].replace(TRAILING, '') || null
}

// 拒绝端口、用户信息、分享文案和嵌套网址。
function plainPage(raw) {
  if (typeof raw !== 'string' || /[^\x21-\x7e]|[<>\\]/.test(raw) || raw.split('://').length !== 2) return
  const site = matchPlatform(raw)
  if (!site) return
  const url = new URL(raw)
  const host = url.hostname
  const parts = /^https?:\/\/([^/?#]+)([^?#]*)/i.exec(raw)
  if (parts?.[1].toLowerCase() !== host || parts[2] !== url.pathname) return
  return { platform: site.key, site, url, host }
}

const VIDEO_SITES = ['bilibili', 'youtube', 'zhihu']

/** 交给视频转写的链接。 */
export function videoPage(raw) {
  const page = plainPage(raw)
  if (!page || !VIDEO_SITES.includes(page.platform) || (!/[^/]/.test(page.url.pathname) && !page.url.search)) return
  return { platform: page.platform, url: page.url }
}

// 托管操作只接受单篇地址，匹配本地规则和当前已批准站点的交集，绝不查询旧 Home。
export function articlePage(raw) {
  const page = plainPage(raw)
  if (!page) return
  const { platform, site, url, host } = page
  if (platform === 'wechat' && host === 'mp.weixin.qq.com') {
    if (/^\/s\/[A-Za-z0-9_-]+\/?$/.test(url.pathname) || (url.pathname === '/s' &&
        ['__biz', 'mid', 'idx', 'sn'].every(key => url.searchParams.getAll(key).length === 1 && url.searchParams.get(key)))) {
      return { platform, url, workId: null }
    }
  }
  if (platform === 'x' && ['x.com', 'twitter.com', 'mobile.twitter.com', 'www.x.com', 'www.twitter.com'].includes(host)) {
    return { platform, url, workId: url.pathname.split('/')[3] }
  }
  if (platform === 'xiaohongshu' && site.hosts.includes(host.replace(/^www\./, ''))) {
    if (/^(?:www\.)?xhslink\.(?:com|cn)$/.test(host)) {
      if (/[^/]/.test(url.pathname)) return { platform, url }
    } else {
      const match = /^\/(?:explore|discovery\/item|user\/profile\/[^/]+)\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname)
      if (match) return { platform, url, workId: match[1] }
    }
  }
}
