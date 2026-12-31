import { articlePage, BUILTIN_PLATFORMS } from './link-platforms.js'
import { isDeepStrictEqual as equal } from 'node:util'

const sites = ['wechat', 'x', 'xiaohongshu']
export const siteNames = keys => keys.map(key => BUILTIN_PLATFORMS.find(p => p.key === key).name).join('、')

export function articleOf(operations, targets, modelDestination) {
  return linkOperation(operations, targets, 'article.save', modelDestination)
}

export function mixedOf(operations, targets) {
  return linkOperation(operations, targets, 'link.organize')
}

const media = '家庭语音服务（媒体下载与本地转写）'

// 所有链接操作共有的目录字段。
export function linkOffer(operations, targets, id, sites) {
  if (!operations.some(o => o.id === id)) return { summary: { state: 'unauthorized' } }
  const item = operations.find(o => o.id === id && o.major === 1)
  if (item?.state === 'unavailable') return { summary: { state: 'unavailable' } }
  const platforms = item?.input?.platforms
  const allowed = item?.delivery_targets
  if (item?.state !== 'ready' || item.approval !== 'per_run' ||
      typeof item.title !== 'string' || !item.title.trim() ||
      typeof item.offer_revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.offer_revision) ||
      !Array.isArray(allowed) || !allowed.length || new Set(allowed).size !== allowed.length ||
      allowed.some(t => !targets.includes(t)) ||
      item.input?.kind !== 'link.url' || !Array.isArray(platforms) || !platforms.length ||
      !equal(platforms, sites.filter(key => platforms.includes(key)))) return { summary: { state: 'unsupported' } }
  return { item, delivery_targets: Object.freeze(allowed.toSorted()) }
}

function linkOperation(operations, targets, id, modelDestination) {
  const mixed = id === 'link.organize'
  const { item, delivery_targets, summary } = linkOffer(operations, targets, id, sites)
  if (!item) return { summary }
  const unsupported = { summary: { state: 'unsupported' } }
  const { platforms } = item.input
  const names = siteNames(platforms)
  const destination = '已批准站点（' + names + '）'
  const disclosures = [{ material: 'link.url', destination }]
  const vision = !mixed && item.options?.length === 1
  const model = vision ? item.data_use?.[1]?.destination : undefined
  if (mixed) disclosures.push({ material: 'media.direct', destination: media })
  if (vision) {
    if (!modelDestination(model)) return unsupported
    disclosures.push({ material: 'images', destination: model })
  }
  if (!equal(item.options, vision ? [{ id: 'read_images', type: 'boolean', default: false }] : []) ||
      !equal(item.data_use, disclosures) || !equal(item.required_outputs, mixed ? ['source.json'] : ['article.md']) ||
      !equal(item.optional_outputs, mixed ? ['article.md', 'transcript.md', 'subtitles.srt'] : vision ? ['ocr.txt'] : [])) return unsupported
  const offer = Object.freeze({ id, major: 1, offer_revision: item.offer_revision, platforms: Object.freeze(platforms),
    delivery_targets, destination, model, media: mixed ? media : undefined, disclosures })
  return { offer, summary: { state: 'ready', targets: delivery_targets, sites: names, vision, platforms,
    uses: disclosures.filter(d => d.material !== 'images').map(d => d.destination), ...(vision ? { model } : {}) } }
}

export function validateArticleSource(source, invalid) {
  const { kind, url, platform, canonical_url, work_id, title, author, image_count, published_at = null } = source
  const submitted = articlePage(url)
  const page = articlePage(canonical_url)
  if (kind !== 'link.url' || !submitted || !page || submitted.platform !== platform || page.platform !== platform ||
      page.workId === undefined || work_id !== page.workId ||
      (submitted.workId !== undefined && submitted.workId !== work_id) ||
      !Number.isSafeInteger(image_count) || image_count < 0 || image_count > 256 ||
      typeof title !== 'string' || typeof author !== 'string' ||
      (published_at !== null && (typeof published_at !== 'string' || published_at.length > 64 || Number.isNaN(Date.parse(published_at))))) invalid()
  if (platform === 'wechat') {
    if (page.url.pathname === '/s') {
      if (submitted.url.pathname === '/s' && ['__biz', 'mid', 'idx'].some(k =>
        submitted.url.searchParams.get(k) !== page.url.searchParams.get(k))) invalid()
    } else if (page.url.pathname.replace(/\/$/, '') !== submitted.url.pathname.replace(/\/$/, '')) invalid()
  }
  return { kind, url, platform, canonical_url, work_id, title, author, image_count,
    ...(Object.hasOwn(source, 'published_at') ? { published_at } : {}) }
}

const types = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' }
const imagesOf = artifacts => artifacts.filter(a => a.role.startsWith('image-')).sort((a, b) => a.role.localeCompare(b.role))
export function validateArticleImages({ source, artifacts }, invalid) {
  const images = imagesOf(artifacts)
  if (images.length !== source.image_count || images.reduce((sum, a) => sum + a.bytes, 0) > 128 * 1024 ** 2) invalid()
  images.forEach((part, i) => {
    const match = /^image-(\d{4})\.(jpg|png|gif|webp)$/.exec(part.role)
    if (!match || Number(match[1]) !== i + 1 || types[match[2]] !== part.media_type || part.bytes > 32 * 1024 ** 2) invalid()
  })
}

export function validateArticle({ source, artifacts, missing }, invalid) {
  const normalized = validateArticleSource(source, invalid)
  if (!equal(normalized, source)) invalid()
  validateArticleImages({ source, artifacts }, invalid)
  const ocr = artifacts.some(a => a.role === 'ocr.txt' && a.media_type === 'text/plain')
  if (!artifacts.some(a => a.role === 'article.md' && a.media_type === 'text/markdown') ||
      artifacts.length !== 1 + source.image_count + Number(ocr)) invalid()
  if (missing.some(name => !/^ocr(-\d{4})?\.txt$/.test(name)) || (ocr && missing.includes('ocr.txt'))) invalid()
  return normalized
}

function signature(data, type) {
  const ascii = data.toString('latin1', 0, 12)
  if (type === 'image/jpeg') return ascii.startsWith('\xff\xd8\xff')
  if (type === 'image/png') return ascii.startsWith('\x89PNG\r\n\x1a\n')
  if (type === 'image/gif') return /^GIF8[79]a/.test(ascii)
  return ascii.startsWith('RIFF') && ascii.slice(8) === 'WEBP'
}

export async function verifyArticleFiles(manifest, read, conflict) {
  const images = imagesOf(manifest.artifacts)
  for (const image of images) if (!signature(await read(image.role), image.media_type)) conflict()
  const decode = async name => {
    try {
      const value = new TextDecoder('utf-8', { fatal: true }).decode(await read(name))
      if (value.trim() && !value.includes('\0')) return value
    } catch {}
    conflict()
  }
  const ocr = manifest.artifacts.some(a => a.role === 'ocr.txt') && await decode('ocr.txt')
  const text = await decode('article.md')
  // 正文只嵌入本次保存的配图，其他方括号和尖括号转义，预览时不会读取外部内容。
  const used = new Set()
  let body = text.split(/(!\[\]\(image-\d{4}\.(?:jpg|png|gif|webp)\))/).map((part, i) => {
    const name = part.slice(4, -1)
    if (i % 2 && images.some(image => image.role === name)) return used.add(name) && part
    return part.replace(/[<>[\]]/g, c => '&#' + c.charCodeAt(0) + ';')
  }).join('')
  const rest = images.filter(image => !used.has(image.role)).map(image => '![](' + image.role + ')')
  if (rest.length) body = [body.trimEnd(), ...rest].join('\n\n') + '\n'
  if (!ocr) return body
  // 图片里的文字放在正文后面，同样不能带出嵌入或 HTML，小标题降一级。
  const escaped = ocr.replace(/[<>[\]]/g, c => '&#' + c.charCodeAt(0) + ';').replace(/^#{1,5} /gm, '#$&')
  return body.trimEnd() + '\n\n## 图片文字\n\n' + escaped.trim() + '\n'
}
