// 发布分页：审核成稿和已确认的文章，主稿与平台版本逐行对照，确认后发布到 Rin 博客。
//   GET  /api/beer/publish[?includePublished=1]
//        → { articles: [{ path, title, status, main, versions: [{ platform, content, diff, userEdited }] }] }
//   POST /api/beer/publish/confirm { path } → 成稿 → 已确认 → 已发布（发布失败时停在已确认，可重试）
//   POST /api/beer/publish/retry { path }   → 对已确认的文章重跑发布
//   POST /api/beer/publish/update { path }  → 已发布的文章把最新主稿更新到博客上同一篇（#89）
//
// 更新（#89）：从 发布记录.md 最后一条 Rin 博客记录里取文章编号，图片处理和首次发布完全一样，
// 再 POST {rinApiBase}/api/feed/<编号> 覆盖原文（必须带 listed: true，否则 Rin 会把文章改成不在列表里）。
// 覆盖前先 GET /api/feed/<编号> 核对：已被删（404），或博客上这个编号标题不同、创建时间又晚于记录里
// 最后一次发布的时间（Rin 删文后会把编号复用给下一篇），都按重新发布处理：同一份内容 POST /api/feed 新建，记录写新编号，
// 绝不覆盖别的文章。
// 状态保持「已发布」，主稿一个字节都不改；成功才写记录（「Rin 博客更新」或重新发布时的「Rin 博客」）。
//
// 规则：
// - 默认只列「成稿」「已确认」的文章（归档区不列）；includePublished=1 时补上「已发布」，
//   给知乎 / 小红书发布包补记录和重看包用。#16 的 publish-packages.js 复用这里的
//   readArticle / setStatus / appendRecordLine。
// - main / content 都是去掉开头属性区的正文；diff 以主稿为基准，added 是平台版本新增的行。
// - 主稿只允许改 frontmatter 的 `状态:` / `状态时间:` 两行，正文逐字不动；改状态走 library.saveNote 的版本校验。
// - 图片：条目 images/ 下被正文引用（代码外出现 images/x.png）的图片才上传，正文里的 images/x.png 换成上传后的地址；
//   Obsidian 的 ![[图片]] / ![[图片|300]] / ![[图片|说明]] 按 library.findAsset 的规则在库里找
//   （笔记所在文件夹 → 库根 → 整个库按文件名），上传后换成标准的 ![说明](地址)。
//   有一张 ![[图片]] 找不到就整篇不发（422 image_missing），一张图都不传。主稿正文不改。
// - 外链图片 ![说明](https://...)（#61）：先全部下载（remote-images.js：不带 Referer、拒绝内网地址），
//   全部成功后才开始上传；按内容哈希命名，同一张图只传一次，再换成图床地址。代码块 / 行内代码里的、
//   已经在自己图床上的不动。有一张下载失败就整篇不发（422 image_download_failed），一张图都不传。
// - Rin 博客接口：POST {rinApiBase}/api/feed 新建文章，POST {rinApiBase}/api/storage 上传图片，
//   用钥匙串里的 `rin-admin-username` / `rin-admin-password` 调 POST {rinApiBase}/api/auth/login
//   换管理员令牌（JWT，Rin 签 24 小时）。令牌只存在内存里：快过期时提前重新登录，
//   被拒（401/403）时重新登录一次再重试同一个请求。发布记录追加到条目里的 `发布记录.md`。
// - 复用已有的图（#102）：Rin 用图片内容的 SHA-1 当对象名，地址形如 <图床>/images/<sha1>.png。
//   更新时先读博客上这篇的原文，里面已有同一 SHA-1 的图就直接用原地址，不再上传；一次发布里同样内容的图也只传一次。
// - 断线重试（#102）：登录、读文章、上传图片、更新已有文章这些重发无害的请求，遇到网络错误（超时、连接被断开）
//   最多试 3 次；新建文章（POST /api/feed）不重发，免得博客上出现两篇。报错写明是哪一步、什么原因。
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { HttpError } from '../http/router.js'
import {
  STATUS_CONFIRMED,
  STATUS_FINAL,
  STATUS_PUBLISHED,
  articleIndexPath,
  parseFrontmatter,
  withStatusLine,
} from './articles.js'
import { createNote, findAsset, listFolder, locate, readNote, saveNote } from './library.js'
import { PLATFORMS, bodyOf, diffLineList } from './versions.js'
import { preparePackages } from './publish-packages.js'
import { versionEdited } from '../platform-versions.js'
import { localDateTime } from '../dates.js'
import { codeRanges, downloadRemoteImages, findRemoteImages, ownImageHosts, replaceRemoteImages } from './remote-images.js'

export const PUBLISHABLE_STATUSES = [STATUS_FINAL, STATUS_CONFIRMED]
export const RECORD_FILE = '发布记录.md'
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif'])
const ARTICLES_DIR = '内容库/文章'
const IMAGE_DIR = 'images'
const IMAGE_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
}
const RIN_TIMEOUT_MS = 30_000
// 网络错误后的等待：第 2 次在 0.5 秒后，第 3 次再等 1.5 秒；之后放弃。
const RETRY_DELAYS_MS = [500, 1500]
const USERNAME_NAME = 'rin-admin-username'
const PASSWORD_NAME = 'rin-admin-password'
// 离过期不到 5 分钟就当已过期；令牌里读不出 exp 时按 23 小时算（Rin 签的是 24 小时）。
const TOKEN_EARLY_EXPIRY_MS = 5 * 60_000
const TOKEN_FALLBACK_TTL_MS = 23 * 60 * 60_000
// 每个 Beer 上下文一份登录状态：{ base, token, expiresAt }。
const rinSessions = new WeakMap()
export const RIN_SECRET_NAMES = [USERNAME_NAME, PASSWORD_NAME]

/** 设置弹层改了 Rin 账号或密码后调用：丢掉内存里的令牌，下次发布用新账号密码重新登录。 */
export function forgetRinSession(ctx) {
  rinSessions.delete(ctx)
}

export function register(router, ctx) {
  router.get('/publish', async req => listPublishable(ctx, {
    includePublished: req.query.get('includePublished') === '1',
  }))
  // 不发布到 Rin 时也能手动确认稿件，然后用已有平台版本制作发布包。
  router.post('/publish/approve', async req => {
    const { path, baseVersion } = await req.json() ?? {}
    const article = await readArticle(ctx, path)
    if (article.note.version !== baseVersion || article.meta['状态'] !== STATUS_FINAL) {
      throw new HttpError(409, 'edit_conflict', '成稿已变更，请刷新后再确认')
    }
    await setStatus(ctx, article, STATUS_CONFIRMED)
    return { path, status: STATUS_CONFIRMED }
  })
  router.post('/publish/confirm', async req => {
    const body = (await req.json()) ?? {}
    return confirmPublish(ctx, body.path)
  })
  router.post('/publish/retry', async req => {
    const body = (await req.json()) ?? {}
    return retryPublish(ctx, body.path)
  })
  router.post('/publish/update', async req => {
    const body = (await req.json()) ?? {}
    return updatePublished(ctx, body.path)
  })
}

// ---- 列表 ----

/** `includePublished` 给发布分页补记录用：已发布的文章也能重看包、补另一个平台的链接。 */
async function listPublishable(ctx, { includePublished = false } = {}) {
  const statuses = includePublished ? [...PUBLISHABLE_STATUSES, STATUS_PUBLISHED] : PUBLISHABLE_STATUSES
  const listing = await listFolder(ctx, ARTICLES_DIR)
  if (!listing.exists) return { articles: [] }
  const articles = []
  for (const entry of listing.entries) {
    if (entry.kind !== 'folder' || entry.name.startsWith('.') || entry.name === '_归档') continue
    const path = entry.path + '/index.md'
    let note
    try {
      note = await readNote(ctx, path)
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) continue // 不是文章条目
      throw e
    }
    const meta = parseFrontmatter(note.content)
    const status = meta['状态'] || ''
    if (!statuses.includes(status)) continue
    const main = bodyOf(note.content)
    const versions = []
    for (const platform of PLATFORMS) {
      const version = await readVersion(ctx, entry.path, platform, main)
      if (version) versions.push(version)
    }
    articles.push({
      path,
      title: meta['标题'] || stripDate(entry.name),
      status,
      main,
      version: note.version,
      versions,
      modifiedAt: note.modifiedAt,
    })
  }
  // 待确认的成稿在前，其次已确认，最后已发布；同状态里最近改过的在前；结果稳定。
  const rank = { [STATUS_FINAL]: 0, [STATUS_CONFIRMED]: 1, [STATUS_PUBLISHED]: 2 }
  articles.sort((a, b) => {
    if (a.status !== b.status) return rank[a.status] - rank[b.status]
    return b.modifiedAt.localeCompare(a.modifiedAt) || a.title.localeCompare(b.title, 'zh-Hans-CN')
  })
  return { articles: articles.map(({ modifiedAt, ...article }) => article) }
}

/** 读一个平台版本；不存在返回 null。userEdited 的判断和 versions.js 一致（frontmatter 里的生成内容版本）。 */
async function readVersion(ctx, folder, platform, main) {
  const path = folder + '/' + platform + '.md'
  let note
  try {
    note = await readNote(ctx, path)
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null
    throw e
  }
  const meta = parseFrontmatter(note.content)
  const content = bodyOf(note.content)
  const recorded = meta['生成内容版本'] || null
  return {
    platform,
    content,
    diff: diffLineList(main, content),
    // 没有生成元数据的平台文件视为用户自己写的，和 versions.js 一样。
    userEdited: versionEdited(content, recorded),
  }
}

function stripDate(name) {
  return name.replace(/^\d{4}-\d{2}-\d{2}-/, '')
}

// ---- 确认与发布 ----

/**
 * 确认发布：
 * 1. 成稿先把状态改成「已确认」（只动状态行）；已经是「已确认」的跳过这步，直接重跑发布。
 * 2. 上传条目 images/ 下的图片，替换正文里的相对路径，再调 Rin 的 /api/feed。
 * 3. 成功后状态改成「已发布」，并往 发布记录.md 追加一行。
 * 任何一步失败都不写发布记录，状态停在失败前的那一步（原状态或「已确认」）。
 */
async function confirmPublish(ctx, rawPath) {
  const article = await readArticle(ctx, rawPath)
  const status = article.meta['状态'] || ''
  if (status === STATUS_PUBLISHED) throw new HttpError(409, 'status_invalid', '这篇文章已经发布过了')
  if (!PUBLISHABLE_STATUSES.includes(status)) {
    throw new HttpError(409, 'status_invalid', '只有「成稿」或「已确认」的文章能发布')
  }
  rinBase(ctx)
  if (status === STATUS_FINAL) await setStatus(ctx, article, STATUS_CONFIRMED)
  return finishPublish(ctx, article.path)
}

/** 重试：只对已确认（发布失败）的文章重跑发布，不重复改状态。 */
async function retryPublish(ctx, rawPath) {
  const article = await readArticle(ctx, rawPath)
  const status = article.meta['状态'] || ''
  if (status !== STATUS_CONFIRMED) {
    throw new HttpError(409, 'status_invalid', `当前状态是「${status || '无'}」，只有「已确认」的文章能重试发布`)
  }
  return finishPublish(ctx, article.path)
}

/** 发布本身：读最新主稿（状态已确认）→ 上传图片 → 提交 feed → 改状态 → 写记录。 */
async function finishPublish(ctx, path) {
  const article = await readArticle(ctx, path)
  const published = await publishToRin(ctx, article)

  // 发完再读一次主稿，只改状态行；中间用户在 Obsidian 里改了正文也逐字保留。
  const latest = await readArticle(ctx, path)
  await setStatus(ctx, latest, STATUS_PUBLISHED)
  const recordPath = await appendRecord(ctx, latest, published)
  const packages = await buildPublishPackages(ctx, latest.path)

  return {
    path: latest.path,
    status: STATUS_PUBLISHED,
    feedId: published.feedId,
    link: published.link,
    images: published.images,
    record: recordPath,
    publishedAt: ctx.now().toISOString(),
    ...packages,
  }
}

/**
 * 更新已发布的文章（#89）：用最新主稿覆盖博客上同一篇；那篇已被删时重新发布一篇。
 * 主稿不改（状态仍是「已发布」），不重新准备知乎 / 小红书发布包。
 */
async function updatePublished(ctx, rawPath) {
  const article = await readArticle(ctx, rawPath)
  const status = article.meta['状态'] || ''
  if (status !== STATUS_PUBLISHED) {
    throw new HttpError(409, 'status_invalid', `当前状态是「${status || '无'}」，只有「已发布」的文章能更新到博客`)
  }
  const record = await readRecord(ctx, article.folder)
  const records = parseRinRecords(record.content)
  const target = records.at(-1)?.target ?? null
  const feedId = target && feedIdOf(target)
  if (!feedId) {
    throw new HttpError(409, 'rin_feed_unknown', '发布记录.md 里找不到这篇在 Rin 博客上的文章编号，没法更新')
  }

  const base = rinBase(ctx)
  // 先登录再读博客上的原文，账号密码有问题时一个别的请求都不发。
  await rinToken(ctx, base)
  const current = await readFeed(ctx, base, feedId)
  // 先确认博客上这个编号还是这篇：被删了（404），或者编号已被后来发的别的文章复用
  // （Rin 删文后会把最大编号重新分给下一篇），都按「原文已不在」重新发布，不能覆盖别人。
  let gone = feedGone(current, lastPublishedAt(records, feedId), articleTitle(article).trim())
  // 原文里已有的图（同一 SHA-1）直接用原地址，不再上传（#102）。
  const prepared = await prepareRinPost(ctx, base, article, { known: blogImages(current?.content) })
  if (!gone) {
    // 更新不传 tags：Rin 收到 tags 会重绑标签，传空数组等于清掉博客上原来的标签。
    const { tags: _tags, ...updatePayload } = prepared.payload
    const res = await rinFetch(ctx, base, '/api/feed/' + encodeURIComponent(feedId), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(updatePayload),
    }, { allowStatuses: [404], step: `更新博客上的第 ${feedId} 篇`, retry: true })
    if (res.status === 404) gone = 'deleted'
  }

  let published
  const republished = !!gone
  if (gone) {
    // 等于重新发布：图片地址已经换好，不再上传一遍。
    published = await createFeed(ctx, base, prepared)
  } else {
    published = { feedId, link: /^https?:\/\//i.test(target) ? target : null, images: prepared.images }
  }

  const latest = await readArticle(ctx, article.path)
  const line = formatRecordLine(ctx.now(), republished ? 'Rin 博客' : 'Rin 博客更新', published.link || published.feedId)
  const recordPath = (await appendRecordLine(ctx, latest.folder, line)).path
  return {
    path: latest.path,
    status: STATUS_PUBLISHED,
    feedId: published.feedId,
    link: published.link,
    images: published.images,
    record: recordPath,
    republished,
    ...(gone ? { republishReason: gone, previousFeedId: feedId } : {}),
    updatedAt: ctx.now().toISOString(),
  }
}

// 记录发布时间只精确到分钟，Rin 的 createdAt 精确到秒：留 2 分钟余量。
const FEED_CREATED_SLACK_MS = 2 * 60_000

/** 读博客上的一篇文章；404 回 null，其余回解析后的 JSON（解析不了回 {}）。 */
async function readFeed(ctx, base, feedId) {
  const res = await rinFetch(ctx, base, '/api/feed/' + encodeURIComponent(feedId), { method: 'GET' },
    { allowStatuses: [404], step: `读取博客上的第 ${feedId} 篇` })
  if (res.status === 404) return null
  return (await readJson(res)) ?? {}
}

/**
 * 博客上这个编号是否已经不是这篇了：404（feed 为 null）→ 'deleted'；标题不同且创建时间晚于发布记录里最后一次发布的时间
 * → 'reused'（编号被后来的文章复用）；还是这篇 → false。标题相同、读不出创建时间时都按还是这篇处理。
 */
function feedGone(feed, since, title) {
  if (!feed) return 'deleted'
  if (typeof feed?.title === 'string' && feed.title.trim() === title) return false
  const createdAt = Date.parse(feed?.createdAt ?? '')
  if (since && Number.isFinite(createdAt) && createdAt > since.getTime()) return 'reused'
  return false
}

/**
 * 这个编号最后一次「发布」（不算「Rin 博客更新」）的时间上限：分钟记录 + 余量，只有日期时取当天结束；没有回 null。
 * 取最后一次：删掉重发时 Rin 常常把同一个编号再分回来，博客上的创建时间对应的是最后那次。
 */
function lastPublishedAt(records, feedId) {
  const mine = records.filter(r => feedIdOf(r.target) === feedId)
  const last = mine.filter(r => !r.update).at(-1) ?? mine[0]
  if (!last) return null
  return new Date(last.at.getTime() + (last.dateOnly ? 24 * 60 * 60_000 - 1 : FEED_CREATED_SLACK_MS))
}

// 手写的旧记录可能只有日期没有时间：`- 2026-11-27 Rin 博客 25`；也可能在链接前写说明：
// `- 2026-11-11 15:19 Rin 博客 更新（改写）https://…/feed/6`。行尾是链接时前面允许有说明，纯编号必须单独一个词。
const RIN_RECORD_LINE = /^- (\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}))? Rin 博客(更新)? (?:.*?(https?:\/\/\S+)|(\S+))\s*$/

/**
 * 发布记录里的 Rin 博客（含「Rin 博客更新」）记录，按出现顺序：[{ at: 本地时间, dateOnly, update, target }]。
 * `update` 是「Rin 博客更新」行；手写的 `Rin 博客 更新（…）<链接>` 看不出来，算发布。
 */
export function parseRinRecords(content) {
  const records = []
  for (const line of String(content).split(/\r?\n/)) {
    const m = RIN_RECORD_LINE.exec(line.trim())
    if (!m) continue
    const [, y, mo, d, h, mi, update, url, word] = m
    const target = url ?? word
    const dateOnly = h === undefined
    records.push({ at: new Date(+y, +mo - 1, +d, dateOnly ? 0 : +h, dateOnly ? 0 : +mi), dateOnly, update: !!update, target })
  }
  return records
}

/** 发布记录里最后一条 Rin 博客（含「Rin 博客更新」）记录的链接或编号；没有回 null。 */
export function lastRinTarget(content) {
  return parseRinRecords(content).at(-1)?.target ?? null
}

/** 记录里的链接或编号 → Rin 文章编号：纯编号直接用，链接取 /feed/<数字>；取不到回 null。 */
export function feedIdOf(target) {
  if (!/^https?:\/\//i.test(target)) return target.includes('/') ? null : target
  try {
    const m = /\/feed\/(\d+)\/?$/.exec(new URL(target).pathname)
    return m ? m[1] : null
  } catch {
    return null
  }
}

/**
 * 发布成功后顺手准备知乎 / 小红书发布包（只读库、写 Beer 数据目录，不向任何平台发请求）。
 * 包准备失败不影响已经成功的发布：回空数组和错误说明，文章状态和发布记录保持已发布。
 */
async function buildPublishPackages(ctx, path) {
  try {
    return { packages: await preparePackages(ctx, path) }
  } catch (e) {
    return { packages: [], packageError: e?.message ?? String(e) }
  }
}

/** 只替换 frontmatter 的 `状态:` / `状态时间:` 两行；带读取时的版本保存，被别处改过就 409。 */
export async function setStatus(ctx, article, status) {
  const content = withStatusLine(article.note.content, status, ctx.now().toISOString())
  const saved = await saveNote(ctx, article.path, content, article.note.version)
  if (saved.conflict) {
    throw new HttpError(409, 'edit_conflict', '这篇文章在你确认时被别处改过，状态没有保存，原文件保持不变')
  }
  return saved
}

// ---- Rin 博客 ----

async function publishToRin(ctx, article) {
  const base = rinBase(ctx)
  return createFeed(ctx, base, await prepareRinPost(ctx, base, article))
}

function rinBase(ctx) {
  const base = String(ctx.config.rinApiBase ?? '').trim().replace(/\/+$/, '')
  if (!base || !ctx.capabilities.rin) throw new HttpError(503, 'rin_not_configured', '还没配置 Rin 博客接口地址（配置项 rinApiBase）')
  return base
}

/**
 * 准备要发给 Rin 的文章：登录、上传图片、把正文里的图片地址换成图床地址。
 * 回 { payload, images }；发布和更新共用。
 */
async function prepareRinPost(ctx, base, article, { known = new Map() } = {}) {
  // 先拿到令牌：账号密码缺失或登录失败时，一张图片都不上传。
  await rinToken(ctx, base)

  // 上传任何图片前，先确认 ![[图片]] 都找得到、外链图片都下载得到。
  const embeds = await resolveEmbeds(ctx, article)
  const remote = findRemoteImages(article.body, ownImageHosts(ctx.config))
  const downloads = await downloadRemoteImages(ctx, remote.map(image => image.url))

  const uploaded = new Map() // 磁盘路径 → url，同一张图只传一次
  // SHA-1 → 图床地址：博客上已有的图、这次已经传过的图都不再上传（#102）。
  const store = { base, known }
  const images = await uploadImages(ctx, store, article, uploaded)

  // 外链图片按内容哈希命名：不同地址指向同一张图时也只传一次。先按位置换外链，
  // 后面的 ![[...]] / images/ 替换不会碰到它们。
  const byHash = new Map()
  for (const [url, image] of downloads) {
    if (!byHash.has(image.hash)) {
      const name = image.hash.slice(0, 16) + image.ext
      const stored = await uploadBytes(ctx, store, image.bytes, image.type, name, name)
      byHash.set(image.hash, stored)
      images.push({ name, url: stored, source: url })
    }
  }
  let content = replaceRemoteImages(article.body, remote, url => byHash.get(downloads.get(url)?.hash))
  const embedMarkdown = new Map() // ![[...]] 原文 → ![说明](地址)
  for (const embed of embeds) {
    let url = uploaded.get(embed.file)
    if (!url) {
      const name = basename(embed.file)
      url = await uploadImage(ctx, store, embed.file, name, name.replace(/\s+/g, '-'))
      uploaded.set(embed.file, url)
      images.push({ name, url })
    }
    embedMarkdown.set(embed.raw, `![${embed.alt}](${url})`)
  }
  // 先换嵌入再换 images/ 路径，免得 ![[images/x.png]] 里的路径先被换掉；代码里的 ![[...]] 原样保留。
  content = replaceEmbeds(content, embedMarkdown)
  for (const image of images) content = replaceImageRef(content, image.name, image.url)

  const payload = {
    title: articleTitle(article),
    content,
    draft: false,
    listed: true,
    tags: [],
  }
  const summary = article.meta['摘要'] || article.meta['summary']
  if (summary) payload.summary = summary
  return { payload, images }
}

/** 在 Rin 上新建一篇文章；回 { feedId, link, images }。 */
async function createFeed(ctx, base, { payload, images }) {
  // 新建不重发：断线时博客可能已经建好了，重发会多出一篇。
  const res = await rinFetch(ctx, base, '/api/feed', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }, { step: '新建文章', retry: false })
  const data = await readJson(res)
  const feedId = data?.insertedId ?? data?.id
  if (!isId(feedId)) {
    throw new HttpError(502, 'rin_bad_response', 'Rin 博客没有返回文章编号，发布结果无法确认')
  }
  const rawLink = typeof data?.url === 'string' ? data.url.trim() : ''
  const link = rawLink ? (rawLink.startsWith('/') ? base + rawLink : rawLink) : null
  return { feedId: String(feedId), link, images }
}

/**
 * 逐张上传条目 images/ 下被正文引用的图片（#102：没引用的不传）；返回 [{ name, url }]，顺序按文件夹列表。
 * uploaded 记下 磁盘路径 → url。
 */
async function uploadImages(ctx, store, article, uploaded) {
  const listing = await listFolder(ctx, article.folder + '/' + IMAGE_DIR)
  if (!listing.exists) return []
  const images = []
  for (const entry of listing.entries) {
    if (entry.kind !== 'file') continue
    if (!IMAGE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
    if (!referencesImage(article.body, entry.name)) continue
    const file = await locate(ctx, entry.path)
    const url = await uploadImage(ctx, store, file, entry.name, entry.name)
    uploaded.set(file, url)
    images.push({ name: entry.name, url })
  }
  return images
}

async function uploadImage(ctx, store, file, name, key) {
  const bytes = await readFile(file)
  return uploadBytes(ctx, store, bytes, IMAGE_TYPES[extname(name).toLowerCase()], name, key)
}

/** 上传一张图；store.known 里已有同一 SHA-1 的地址就直接用，不发请求。 */
async function uploadBytes(ctx, store, bytes, type, name, key) {
  const hash = createHash('sha1').update(bytes).digest('hex')
  const existing = store.known.get(hash)
  if (existing) return existing
  const form = new FormData()
  form.append('file', new Blob([bytes], { type }), name)
  form.append('key', key)
  const res = await rinFetch(ctx, store.base, '/api/storage', { method: 'POST', body: form },
    { step: `上传图片「${name}」`, retry: true })
  const data = await readJson(res)
  if (typeof data?.url !== 'string' || !data.url) {
    throw new HttpError(502, 'rin_bad_response', `Rin 博客没有返回「${name}」的地址，发布失败`)
  }
  store.known.set(hash, data.url)
  return data.url
}

// 图床地址末尾的 <40 位十六进制 SHA-1>.<扩展名>（Rin 的 /api/storage 就这样命名）。
const HASHED_IMAGE_URL = /!\[[^\]\n]*\]\((https?:\/\/[^)\s]*\/([0-9a-f]{40})\.[A-Za-z0-9]+)\)/g

/** 博客正文里已有的图：SHA-1 → 地址。 */
export function blogImages(content) {
  const known = new Map()
  if (typeof content !== 'string') return known
  for (const m of content.matchAll(HASHED_IMAGE_URL)) if (!known.has(m[2])) known.set(m[2], m[1])
  return known
}

/** 正文在代码外是否提到 images/<name>（和 replaceImageRef 的匹配规则一致）。 */
function referencesImage(body, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const inCode = inCodeOf(body)
  for (const m of body.matchAll(new RegExp(`(?:\\./)?${IMAGE_DIR}/${escaped}`, 'g'))) if (!inCode(m.index)) return true
  return false
}

const EMBED_PATTERN = /!\[\[([^\]\n]+?)\]\]/g

/**
 * 找出正文里的 Obsidian 图片嵌入 ![[目标|别名]]，在库里定位文件。不是图片的嵌入（笔记等）不管。
 * 别名是数字（300、300x200）时是 Obsidian 的显示尺寸，不当说明文字。
 * 有找不到的就报 422，列出全部缺的图。
 */
async function resolveEmbeds(ctx, article) {
  const embeds = []
  const missing = []
  const inCode = inCodeOf(article.body)
  for (const match of article.body.matchAll(EMBED_PATTERN)) {
    // 代码块、行内代码里的 ![[图片]] 是在讲语法，不是嵌图：不找、不传、不报缺图。
    if (inCode(match.index)) continue
    const [target, ...rest] = match[1].split('|')
    const name = target.split('#')[0].trim()
    if (!IMAGE_EXTENSIONS.has(extname(name).toLowerCase())) continue
    const alias = rest.join('|').trim()
    try {
      const file = await findAsset(ctx, name, article.path)
      embeds.push({ raw: match[0], alt: /^\d+(x\d+)?$/.test(alias) ? '' : alias, file })
    } catch (e) {
      if (!(e instanceof HttpError) || (e.status !== 404 && e.status !== 400)) throw e
      if (!missing.includes(name)) missing.push(name)
    }
  }
  if (missing.length) {
    throw new HttpError(422, 'image_missing', `库里找不到这些图片：${missing.join('、')}，没有发布`)
  }
  return embeds
}

function inCodeOf(body) {
  const ranges = codeRanges(body)
  return index => ranges.some(([from, to]) => index >= from && index < to)
}

/** 按位置把代码外的 ![[...]] 换成标准 Markdown 图片；代码里同样的文字不动。 */
function replaceEmbeds(content, markdownByRaw) {
  if (!markdownByRaw.size) return content
  const inCode = inCodeOf(content)
  return content.replace(EMBED_PATTERN, (raw, _inner, offset) =>
    !inCode(offset) && markdownByRaw.has(raw) ? markdownByRaw.get(raw) : raw)
}

/** 把正文里指向图片的相对路径（images/x.png、./images/x.png）换成上传后的地址。 */
function replaceImageRef(content, name, url) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const inCode = inCodeOf(content) // 代码里提到的路径原样保留
  return content.replace(new RegExp(`(?:\\./)?${IMAGE_DIR}/${escaped}`, 'g'), (raw, offset) => inCode(offset) ? raw : url)
}

/**
 * 调 Rin 接口：统一超时、鉴权头和错误码。令牌被拒时重新登录一次、重发同一个请求；
 * 新令牌也被拒才报错（被拒说明请求没生效，重发不会重复建文章）。
 * `allowStatuses` 里的状态码原样回给调用方处理（更新时用 404 判断博客上的文章已被删）。
 */
async function rinFetch(ctx, base, path, init = {}, { allowStatuses = [], step = '请求', retry = init.method === 'GET' } = {}) {
  const send = async token => rinSend(ctx, base + path, {
    ...init,
    headers: { ...init.headers, authorization: `Bearer ${token}` },
  }, { step, retry })
  let res = await send(await rinToken(ctx, base))
  if (isDenied(res)) {
    res = await send(await rinToken(ctx, base, { fresh: true }))
    if (isDenied(res)) {
      throw new HttpError(502, 'rin_unauthorized', 'Rin 博客刚登录拿到的管理员令牌也被拒绝了，请检查博客账号是否还有管理员权限')
    }
  }
  if (!res.ok && !allowStatuses.includes(res.status)) {
    throw new HttpError(502, 'rin_upstream_error', `Rin 博客返回 ${res.status}，发布失败`)
  }
  return res
}

/**
 * 发一个请求到 Rin。网络错误（超时、连接被断开、连不上）时：retry 为真就按 RETRY_DELAYS_MS 等一下再发，
 * 最多 3 次；都失败或不许重发时报 rin_unreachable，写明哪一步、什么原因。HTTP 错误码不在这里重试。
 */
async function rinSend(ctx, url, init, { step, retry = false, failure = '发布失败' }) {
  const attempts = retry ? RETRY_DELAYS_MS.length + 1 : 1
  let lastError
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(RETRY_DELAYS_MS[i - 1])
    if (!url.startsWith(rinBase(ctx) + '/api/')) throw new HttpError(409, 'service_changed', 'Rin 地址已更改，请核对后重试')
    try {
      return await ctx.fetch(url, { ...init, redirect: 'error', signal: ctx.services.signal('rin', RIN_TIMEOUT_MS) })
    } catch (e) {
      lastError = e
    }
  }
  const tried = attempts > 1 ? `，试了 ${attempts} 次` : ''
  throw new HttpError(502, 'rin_unreachable', `连不上 Rin 博客：${step}时${networkCause(lastError)}${tried}，${failure}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 把 fetch 抛出的网络错误说成人话，带上底层错误码。 */
export function networkCause(e) {
  if (e?.name === 'TimeoutError' || e?.cause?.name === 'TimeoutError') return `超时（${RIN_TIMEOUT_MS / 1000} 秒没有响应）`
  const code = e?.cause?.code ?? e?.code
  if (['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE', 'UND_ERR_CLOSED'].includes(code)) return `连接被断开（${code}）`
  if (code === 'ECONNREFUSED') return `连接被拒绝（${code}）`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `域名解析失败（${code}）`
  if (code) return `网络错误（${code}）`
  return `网络错误（${e?.cause?.message ?? e?.message ?? String(e)}）`
}

const isDenied = res => res.status === 401 || res.status === 403

/** 取管理员令牌：内存里有且没快过期就直接用，否则用钥匙串里的账号密码登录一次。 */
async function rinToken(ctx, base, { fresh = false } = {}) {
  const now = ctx.now().getTime()
  const cached = rinSessions.get(ctx)
  if (!fresh && cached && cached.base === base && cached.expiresAt - TOKEN_EARLY_EXPIRY_MS > now) {
    return cached.token
  }
  rinSessions.delete(ctx)

  const { username, password } = await rinCredentials(ctx)
  if (base !== rinBase(ctx)) throw new HttpError(409, 'service_changed', 'Rin 地址已更改，请核对后重试')
  // 登录重发无害：断线时重试。
  const res = await rinSend(ctx, base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  }, { step: '登录', retry: true, failure: '登录失败' })
  if (res.status === 429) {
    throw new HttpError(502, 'rin_login_rate_limited', 'Rin 博客登录太频繁，暂时被拒绝，过几分钟再试')
  }
  if (res.status === 400 || isDenied(res)) {
    throw new HttpError(502, 'rin_login_failed', 'Rin 博客不认钥匙串里的账号密码（rin-admin-username / rin-admin-password），请检查后重试')
  }
  if (!res.ok) throw new HttpError(502, 'rin_upstream_error', `Rin 博客登录返回 ${res.status}`)
  const token = (await readJson(res))?.token
  if (typeof token !== 'string' || !token) {
    throw new HttpError(502, 'rin_bad_response', 'Rin 博客登录成功但没有返回令牌')
  }
  rinSessions.set(ctx, { base, token, expiresAt: jwtExpiresAt(token) ?? now + TOKEN_FALLBACK_TTL_MS })
  return token
}

async function rinCredentials(ctx) {
  let username
  let password
  try {
    username = await ctx.secrets.get(USERNAME_NAME)
    password = await ctx.secrets.get(PASSWORD_NAME)
  } catch {
    throw new HttpError(503, 'rin_no_credentials', '读不出钥匙串里的 Rin 博客账号密码（钥匙串可能已锁定）')
  }
  if (!username || !password) {
    throw new HttpError(503, 'rin_no_credentials', '钥匙串里还没有 Rin 博客的账号密码（账号名 rin-admin-username、rin-admin-password）')
  }
  return { username, password }
}

/** 读 JWT 里的 exp（秒）换成毫秒；读不出时回 undefined。不校验签名，只用来判断何时重新登录。 */
function jwtExpiresAt(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return typeof payload?.exp === 'number' ? payload.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

function readJson(res) {
  return res.json().catch(() => undefined)
}

function isId(value) {
  return (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value))
}

function articleTitle(article) {
  return article.meta['标题'] || firstBodyHeading(article.body)
}

function firstBodyHeading(body) {
  const m = /^#\s+(.+)$/m.exec(body)
  return m ? m[1].trim() : '未命名'
}

// ---- 发布记录 ----

/** 读条目里的发布记录；没有时回空内容，不建文件。 */
export async function readRecord(ctx, folder) {
  const path = folder + '/' + RECORD_FILE
  try {
    const note = await readNote(ctx, path)
    return { path, content: note.content, version: note.version }
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return { path, content: '', version: null }
    throw e
  }
}

/** 发布记录里的一行：`- <YYYY-MM-DD HH:mm> <平台> <链接>`。 */
export function formatRecordLine(date, platform, target) {
  return `- ${localDateTime(date)} ${platform} ${target}`
}

/**
 * 往条目里的 发布记录.md 追加一行；文件不存在就新建，已有内容原样保留。
 * `skipIf(现有内容)` 为真时视为已经有了，不写文件（回 appended: false）。
 * @returns {Promise<{ path: string, appended: boolean }>}
 */
export async function appendRecordLine(ctx, folder, line, { skipIf } = {}) {
  const path = folder + '/' + RECORD_FILE
  const record = await readRecord(ctx, folder)
  if (skipIf && skipIf(record.content)) return { path, appended: false }
  const separator = record.content && !record.content.endsWith('\n') ? '\n' : ''
  const content = record.content + separator + line + '\n'
  if (record.version) {
    const saved = await saveNote(ctx, path, content, record.version)
    if (saved.conflict) throw new HttpError(409, 'edit_conflict', '发布记录.md 刚被别处改过，没有写入这一行')
  } else {
    try {
      await createNote(ctx, path, content)
    } catch (e) {
      if (e instanceof HttpError && e.code === 'file_exists') {
        throw new HttpError(409, 'edit_conflict', '发布记录.md 刚被别处改过，没有写入这一行')
      }
      throw e
    }
  }
  return { path, appended: true }
}

async function appendRecord(ctx, article, published) {
  const target = published.link || published.feedId
  const result = await appendRecordLine(ctx, article.folder, formatRecordLine(ctx.now(), 'Rin 博客', target))
  return result.path
}

/** 发布记录里的本地时间：`YYYY-MM-DD HH:mm` 由 dates.localDateTime 统一给出。 */

// ---- 主稿 ----

/** 读文章的 index.md（也接受条目文件夹路径），并解析开头属性和正文。 */
export async function readArticle(ctx, rawPath) {
  const path = articleIndexPath(rawPath)
  let note
  try {
    note = await readNote(ctx, path)
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw new HttpError(404, 'not_found', '库里没有这篇文章')
    throw e
  }
  return {
    path,
    folder: path.slice(0, -'/index.md'.length),
    note,
    meta: parseFrontmatter(note.content),
    body: bodyOf(note.content),
  }
}
