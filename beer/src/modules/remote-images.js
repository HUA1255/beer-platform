// 发布到 Rin 时转存正文里的外链图片（#61）。
//
// 外链图片（`![说明](https://...)`）原样写进博客时，图床有防盗链就会裂图（比如语雀 cdn.nlark.com
// 按 Referer 拦截）。发布时先把它们下载下来，再交给 publish.js 传到 Rin 图床、换成图床地址。
//
// 规则：
// - 只认标准 Markdown 图片语法、地址是 http / https 的；代码块（``` / ~~~）和行内代码里的不动；
//   已经在自己图床上的（和 rinApiBase 同一个上级域名，或配置 rinImageHosts 里列的主机）不动。
// - 不带 Referer 下载；全部成功才算成功，任何一张失败都抛 422 image_download_failed，
//   列出失败的图片和原因，由调用方保证这时一张图都没上传。
// - 只允许 http / https；主机解析出的地址必须全是公网地址（拒绝本机、内网、链路本地、
//   Tailscale 的 100.64.0.0/10 等）；手动跟随重定向，每一跳都重新校验，最多 5 跳。
// - 每张图 20 秒超时、最大 20 MB；按文件头判断格式，只收 png / jpg / gif / webp / avif。
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { HttpError } from '../http/router.js'

const DOWNLOAD_TIMEOUT_MS = 20_000
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_REDIRECTS = 5
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'

const BLOCKED = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(net, prefix, 'ipv4')
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96], ['2001:db8::', 32],
]) BLOCKED.addSubnet(net, prefix, 'ipv6')

/** 这个 IP 是不是本机 / 内网 / 保留地址。IPv4 映射的 IPv6（::ffff:10.0.0.1）按 IPv4 判断。 */
export function isPrivateAddress(address) {
  const text = String(address).replace(/^\[|\]$/g, '')
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text)
  if (mapped) return BLOCKED.check(mapped[1], 'ipv4')
  const family = isIP(text)
  if (family === 4) return BLOCKED.check(text, 'ipv4')
  if (family === 6) return BLOCKED.check(text, 'ipv6')
  return true
}

const IMAGE_PATTERN = /!\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s)<>]+)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/gi

/**
 * 找出正文里要转存的外链图片：[{ start, end, raw, alt, url }]（按出现顺序）。
 * 代码块、行内代码里的，以及已经在自己图床上的跳过。
 */
export function findRemoteImages(body, ownHosts = []) {
  const code = codeRanges(body)
  const inCode = index => code.some(([from, to]) => index >= from && index < to)
  const found = []
  for (const match of body.matchAll(IMAGE_PATTERN)) {
    if (inCode(match.index)) continue
    let url
    try {
      url = new URL(match[2])
    } catch {
      continue
    }
    if (isOwnHost(url.hostname, ownHosts)) continue
    found.push({ start: match.index, end: match.index + match[0].length, raw: match[0], alt: match[1], url: url.href })
  }
  return found
}

/** 用新地址替换找到的外链图片；只按位置换，代码块里同样的文字不受影响。 */
export function replaceRemoteImages(body, images, urlFor) {
  let out = ''
  let cursor = 0
  for (const image of images) {
    const url = urlFor(image.url)
    if (!url) continue
    out += body.slice(cursor, image.start) + `![${image.alt}](${url})`
    cursor = image.end
  }
  return out + body.slice(cursor)
}

/**
 * 自己图床的主机：rinApiBase 所在的上级域名（blog.example.com → example.com 及其子域名），
 * 加上配置 rinImageHosts 里写的主机。
 */
export function ownImageHosts(config) {
  const hosts = []
  try {
    const host = new URL(String(config.rinApiBase ?? '')).hostname.toLowerCase()
    if (host && !isIP(host)) {
      const labels = host.split('.')
      hosts.push(labels.length > 2 ? labels.slice(1).join('.') : host)
    }
  } catch {
    // 没配 rinApiBase 时没有可推断的图床
  }
  for (const entry of config.rinImageHosts ?? []) {
    const host = String(entry).trim().toLowerCase()
    if (host) hosts.push(host)
  }
  return hosts
}

function isOwnHost(hostname, ownHosts) {
  const host = hostname.toLowerCase()
  return ownHosts.some(own => host === own || host.endsWith('.' + own))
}

/** 代码区间 [start, end)：围栏代码块（``` / ~~~，没闭合就到文末）和行内代码。publish.js 找 ![[图片]] 时也用。 */
export function codeRanges(body) {
  const ranges = []
  const lineRe = /[^\n]*(?:\n|$)/g
  let fence = null
  let fenceStart = 0
  for (const match of body.matchAll(lineRe)) {
    if (match[0] === '') break
    const line = match[0]
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)
    if (fence) {
      if (opener && opener[1][0] === fence[0] && opener[1].length >= fence.length && !line.slice(opener[0].length).trim()) {
        ranges.push([fenceStart, match.index + line.length])
        fence = null
      }
    } else if (opener) {
      fence = opener[1]
      fenceStart = match.index
    }
  }
  if (fence) ranges.push([fenceStart, body.length])

  const outside = index => !ranges.some(([from, to]) => index >= from && index < to)
  for (const match of body.matchAll(/(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g)) {
    if (outside(match.index)) ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

/**
 * 下载全部外链图片。返回 Map：原地址 → { bytes, ext, type, hash }。
 * 任何一张失败都抛 422 image_download_failed（列出每张失败的图片和原因），不返回部分结果。
 */
export async function downloadRemoteImages(ctx, urls) {
  const unique = [...new Set(urls)]
  const results = await Promise.all(unique.map(async url => {
    try {
      return { url, image: await downloadImage(ctx, url) }
    } catch (e) {
      return { url, error: e instanceof DownloadError ? e.message : '下载出错' }
    }
  }))
  const failed = results.filter(entry => entry.error)
  if (failed.length) {
    const list = failed.map(entry => `${entry.url}（${entry.error}）`).join('；')
    throw new HttpError(422, 'image_download_failed', `这些外链图片下载失败，没有发布：${list}`)
  }
  return new Map(results.map(entry => [entry.url, entry.image]))
}

class DownloadError extends Error {}

async function downloadImage(ctx, href) {
  let url = new URL(href)
  for (let hop = 0; ; hop++) {
    await assertPublicUrl(ctx, url)
    let res
    try {
      res = await ctx.fetch(url.href, {
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT, accept: 'image/*' },
        referrerPolicy: 'no-referrer',
        signal: ctx.services.signal('rin', DOWNLOAD_TIMEOUT_MS),
      })
    } catch (e) {
      throw new DownloadError(e?.name === 'TimeoutError' ? '超时' : '连不上')
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel().catch(() => {})
      if (hop >= MAX_REDIRECTS) throw new DownloadError('重定向太多次')
      url = new URL(res.headers.get('location'), url)
      continue
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      throw new DownloadError(`返回 ${res.status}`)
    }
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) {
      await res.body?.cancel().catch(() => {})
      throw new DownloadError('超过 20 MB')
    }
    const bytes = await readLimited(res)
    const format = sniffImage(bytes)
    if (!format) throw new DownloadError('不是 png / jpg / gif / webp / avif 图片')
    return { bytes, ...format, hash: createHash('sha256').update(bytes).digest('hex') }
  }
}

async function readLimited(res) {
  const chunks = []
  let total = 0
  try {
    for await (const chunk of res.body ?? []) {
      total += chunk.byteLength
      if (total > MAX_IMAGE_BYTES) throw new DownloadError('超过 20 MB')
      chunks.push(Buffer.from(chunk))
    }
  } catch (e) {
    if (e instanceof DownloadError) throw e
    throw new DownloadError(e?.name === 'TimeoutError' ? '超时' : '下载中断')
  }
  return Buffer.concat(chunks)
}

async function assertPublicUrl(ctx, url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new DownloadError('只支持 http / https')
  if (url.username || url.password) throw new DownloadError('地址里不能带账号密码')
  const host = url.hostname.replace(/^\[|\]$/g, '')
  let addresses
  if (isIP(host)) {
    addresses = [host]
  } else {
    try {
      const lookup = ctx.lookup ?? dnsLookup
      addresses = (await lookup(host, { all: true })).map(entry => entry.address)
    } catch {
      throw new DownloadError('域名解析失败')
    }
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) {
    throw new DownloadError('指向本机或内网地址，不下载')
  }
}

/** 按文件头判断图片格式，不信 content-type。 */
function sniffImage(bytes) {
  const at = (offset, text) => bytes.subarray(offset, offset + text.length).toString('latin1') === text
  if (bytes.length >= 8 && bytes[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return { ext: '.png', type: 'image/png' }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ext: '.jpg', type: 'image/jpeg' }
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return { ext: '.gif', type: 'image/gif' }
  if (at(0, 'RIFF') && at(8, 'WEBP')) return { ext: '.webp', type: 'image/webp' }
  if (at(4, 'ftyp') && (at(8, 'avif') || at(8, 'avis'))) return { ext: '.avif', type: 'image/avif' }
  return null
}
