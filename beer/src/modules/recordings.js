// 录音分页（#19）：把录音上传转发给家里服务，列出 / 查询录音，把就绪的结果取回写成素材条目，
// 以及顶栏要的三台机器在线状态。家里服务接口见 home/README.md。
//
//   POST /api/beer/recordings              multipart 原文转发给家里 POST /recordings（不读进内存）
//   GET  /api/beer/recordings[?status=]    转发 GET /recordings（只读）
//   GET  /api/beer/recordings/:id          转发单条录音
//   GET  /api/beer/recordings/:id/entry       按编号在当前资料库查找已取回的条目（只读）
//   GET  /api/beer/recordings/:id/transcript  转发文字稿和摘要（面板展开摘要用）
//   POST /api/beer/recordings/:id/retry    转发重试
//   DELETE /api/beer/recordings/:id        转发删除（失败或已完成的记录，NAS 原件不动），成功后把对应素材条目移到回收站、清本机音频缓存
//   POST /api/beer/recordings/:id/summarize  转给家里 POST /resummarize，按指定类型重做摘要
//   POST /api/beer/recordings/sync         取回 status=ready 的结果写入内容库，再向家里确认入库
//   GET  /api/beer/machines                家里 /health 的三台机器在线状态
//
// 平台清单里的链接（#34、#64）由素材导入调 submitVideo 交给家里 POST /links，之后和录音同一套接口；
// 家里视图里 kind 为 video。取回时写成类型「视频」的条目，来源是原链接，来源平台是平台中文名。
// 图文（小红书图文、混合笔记 #65，公众号文章、X 帖子 #97）家里视图里 kind 为 note：取回时写成类型「图文」的条目，
// 带 原文.md（正文加图上文字）和原图（经家里 GET /recordings/{id}/files/{file_id} 下载）；混合的另有 transcript.md / .srt。
// 公众号、X 的正文是 Markdown，里面的配图地址换成条目里的本地原图。
// 原来 X 没有视频的帖子由家里交回、Beer 按普通链接存（#64 的 NO_VIDEO_IN_POST），#97 起 X 由家里按图文采集，不再交回。
//
// 家里连不上时一律 502 home_unreachable「家里暂时连不上」，不写本地队列；
// 家里自己的错误（如 503 ORIGINALS_UNAVAILABLE、409 NOT_FAILED）按原状态码和错误码透传。
//
// 对话里的三个 AI 工具（#22）也在这里执行，绕过 HTTP 直接调同一套家里转发：
//   submitFromPath(ctx, { filePath, filename })  读本机文件 → 家里 POST /recordings
//   toolStatus(ctx, id)                          家里 GET /recordings/{id}
//   toolResult(ctx, id)                          家里 GET /recordings/{id}/transcript
import { createReadStream } from 'node:fs'
import { stat, lstat, readFile, mkdir, rmdir } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { HttpError, reply } from '../http/router.js'
import { publishEntry, restoreMissingFile, locate, listFolder, parseFrontmatter, readNote, safeEntryName, saveNote } from './library.js'
import { createUploadTap, dropCachedAudio } from './audio.js'
import { findRemoteImages } from './remote-images.js'
import { moveToTrash } from './trash.js'
import { HOME_DOWN, homeError, homeFetch, homeJson, homeUpload, readHomeBody } from '../home-client.js'
import { resolveVault, runInVault } from './vault.js'
import { matchPlatform } from '../link-platforms.js'
import { localDate, localDateTime } from '../dates.js'

const HOME_STATUSES = new Set(['processing', 'failed', 'ready', 'stored'])
const MATERIALS_FOLDER = '内容库/素材'
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000 // 大文件经本机转发，给足时间
const activeSyncs = new WeakMap()

// AI 工具提交本机文件时接受的扩展名 → multipart 里的 content-type。
// 和面板的 accept="audio/*,video/*" 对齐，常见格式都收，其余给清楚的中文错误。
const AUDIO_TYPES = new Map([
  ['.m4a', 'audio/mp4'],
  ['.mp3', 'audio/mpeg'],
  ['.wav', 'audio/wav'],
  ['.aac', 'audio/aac'],
  ['.flac', 'audio/flac'],
  ['.ogg', 'audio/ogg'],
  ['.opus', 'audio/opus'],
  ['.wma', 'audio/x-ms-wma'],
  ['.amr', 'audio/amr'],
  ['.aiff', 'audio/aiff'],
  ['.aif', 'audio/aiff'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.mkv', 'video/x-matroska'],
  ['.webm', 'video/webm'],
])

const STEP_KEYS = ['upload', 'queue', 'transcribe', 'summarize', 'store']
const STEP_NAMES = { upload: '上传', resolve: '解析', queue: '排队', transcribe: '转写', summarize: '摘要', store: '入库' }
const STEP_STATUS_NAMES = { pending: '待处理', running: '进行中', done: '已完成', failed: '失败' }
const RECORDING_STATUS_NAMES = { processing: '处理中', failed: '失败', ready: '结果已就绪', stored: '已入库' }

export function register(router, ctx) {
  router.post('/recordings', async req => upload(ctx, req))
  router.get('/recordings', async req => listRecordings(ctx, req))
  router.get('/recordings/:id', async req => forward(ctx, 'GET', recordingPath(req), { after: withTextSourceLabel }))
  router.get('/recordings/:id/entry', async req => {
    const { id } = req.params
    const vaultPath = await resolveVault(ctx)
    return runInVault(vaultPath, async () => {
      const path = (await entriesByRecordingId(ctx)).get(id)
      if (path === undefined) throw new HttpError(404, 'entry_missing', '当前资料库没有这条素材，请先取回')
      const header = path && await recordingHeader(ctx, path)
      if (header?.get('录音编号') !== id) throw new HttpError(409, 'entry_conflict', '录音编号有冲突，请核对素材条目')
      return { path, vaultPath, source: header.get('来源'), original: header.get('原件') }
    })
  })
  router.get('/recordings/:id/transcript', async req => forward(ctx, 'GET', recordingPath(req) + '/transcript'))
  router.post('/recordings/:id/retry', async req => forward(ctx, 'POST', recordingPath(req) + '/retry'))
  router.delete('/recordings/:id', async req =>
    runInVault(await resolveVault(ctx), () => deleteRecording(ctx, req.params.id)))
  router.post('/recordings/:id/summarize', async req => {
    const vault = await resolveVault(ctx)
    const body = await req.json()
    return forward(ctx, 'POST', recordingPath(req) + '/resummarize', {
      body,
      after: async view => ({ ...view, entryUpdated: await runInVault(vault, () => syncSummaryEntry(ctx, req.params.id, view)) }),
    })
  })
  router.post('/recordings/sync', async req => {
    const { vaultPath } = await req.json()
    return syncRecordings(ctx, { vaultPath })
  })
  router.get('/machines', async () => machines(ctx))
}

/** 把上传请求体（multipart 原文）流式转给家里，保留 content-type 里的 boundary。 */
async function upload(ctx, req) {
  const contentType = req.headers['content-type']
  if (typeof contentType !== 'string' || !/^multipart\/form-data\b/i.test(contentType)) {
    throw new HttpError(400, 'upload_invalid', '上传录音要用 multipart/form-data（字段名 file）')
  }
  const headers = { 'content-type': contentType }
  if (req.headers['content-length']) headers['content-length'] = req.headers['content-length']

  // 边转发边把同一份请求体写到缓存目录的临时文件：家里接收成功后再从里面抽出音频文件，
  // 这样本机上传的录音马上就能本地播放；失败时 discard，临时文件不留。
  const tap = await createUploadTap(ctx, req.req, { length: Number(req.headers['content-length']) })
  let res
  try {
    res = await homeUpload(ctx, 'POST', '/recordings', {
      body: tap.body,
      headers,
      timeout: UPLOAD_TIMEOUT_MS,
    })
  } catch (e) {
    await tap.discard()
    throw e
  }
  const body = await readHomeBody(res)
  if (!res.ok) {
    await tap.discard()
    throw homeError(res.status, body)
  }
  if (body === undefined) {
    await tap.discard()
    throw new HttpError(502, 'home_bad_response', '家里返回的内容看不懂')
  }
  // 家里接收成功才有录音编号，把这次上传的原件留一份到缓存，播放时直接读本地。
  if (typeof body.id === 'string' && body.id) await tap.save({ id: body.id, contentType })
  else await tap.discard()
  return reply(res.status, body)
}

/**
 * 删除录音（#30、#75）：家里删失败或已完成的记录（还在处理 409 STILL_RUNNING），NAS 上的原件不动。
 * 家里删成功（204）后，把这条录音写成的素材条目（`录音编号:` 对得上的）移到回收站，再清本机音频缓存；
 * 家里拒绝或连不上时条目和缓存都原样保留。返回的 trashed 列出移走的条目，没取回过的为空。
 */
async function deleteRecording(ctx, id) {
  const res = await homeFetch(ctx, 'DELETE', '/recordings/' + encodeURIComponent(id))
  if (!res.ok) throw homeError(res.status, await readHomeBody(res))
  const trashed = []
  for (const path of await entriesOfRecording(ctx, id)) {
    const item = await moveToTrash(ctx, path)
    trashed.push({ path, trashedTo: item.trashedTo })
  }
  const cacheCleared = await dropCachedAudio(ctx, id)
  return { deleted: true, id, cacheCleared, trashed }
}

/** 这条录音写成的所有素材条目文件夹（正常只有一个）。 */
async function entriesOfRecording(ctx, id) {
  const listing = await listFolder(ctx, MATERIALS_FOLDER)
  if (!listing.exists) return []
  const paths = []
  for (const item of listing.entries) {
    if (item.kind !== 'folder') continue
    if ((await recordingHeader(ctx, item.path))?.get('录音编号') === id) paths.push(item.path)
  }
  return paths
}

async function recordingHeader(ctx, folder) {
  let note
  try {
    note = await readNote(ctx, `${folder}/index.md`)
  } catch (e) {
    if (e instanceof HttpError && (e.code === 'not_found' || e.code === 'not_markdown')) return null
    throw e
  }
  return identity(note.content)
}

// 编号有冲突时，两边都禁止重写。正常的引号、空格、列表沿用素材分页的解析规则。
function identity(content) {
  const fields = new Map()
  const { attributes } = parseFrontmatter(content, {
    onAttribute(key, value) {
      if (!fields.has(key)) fields.set(key, [])
      fields.get(key).push(value)
    },
  })
  return {
    ids: new Set([...(fields.get('录音编号') ?? []), attributes['录音编号']].flat().filter(Boolean)),
    get: key => fields.get(key)?.length === 1 ? attributes[key] : undefined,
  }
}

async function listRecordings(ctx, req) {
  const status = req.query.get('status')
  if (status !== null && !HOME_STATUSES.has(status)) {
    throw new HttpError(400, 'status_invalid', 'status 只能是 processing / failed / ready / stored')
  }
  const query = status === null ? '' : `?status=${encodeURIComponent(status)}`
  return forward(ctx, 'GET', '/recordings' + query, { after: withTextSourceLabels })
}

/** 视频记录补上 `text_source_label`（#67），面板直接显示，叫法和素材条目一致；录音原样返回。 */
function withTextSourceLabel(rec) {
  return isVideo(rec) ? { ...rec, text_source_label: textSourceLabel(rec.text_source, rec.prefer) } : rec
}

/** 列表里的每条视频记录都补上 `text_source_label`。 */
function withTextSourceLabels(body) {
  if (!Array.isArray(body?.recordings)) return body
  return { ...body, recordings: body.recordings.map(withTextSourceLabel) }
}

const SUMMARY_TIMEOUT_MS = 5_000

/**
 * 首页汇总用：家里正在处理 / 失败的录音摘要，不返回整份列表。
 * 家里连不上（含没配密钥）时返回 online: false 和 error，不抛错，首页照常可用。
 */
export async function recordingSummary(ctx) {
  let body
  try {
    // 首页只是看一眼进度，家里不在线时别让整个首页等满 15 秒。
    body = await homeJson(ctx, 'GET', '/recordings', { timeout: SUMMARY_TIMEOUT_MS })
  } catch (e) {
    const message = e instanceof HttpError && e.code === 'home_unreachable' ? HOME_DOWN
      : e instanceof HttpError ? e.message : HOME_DOWN
    return { online: false, processing: [], failedCount: 0, error: message }
  }
  const recordings = Array.isArray(body?.recordings) ? body.recordings : []
  const processing = recordings
    .filter(rec => rec?.status === 'processing')
    .map(rec => ({
      id: typeof rec.id === 'string' ? rec.id : String(rec.id ?? ''),
      filename: typeof rec.filename === 'string' ? rec.filename : '',
      title: displayName(rec),
      kind: isVideo(rec) ? 'video' : isNote(rec) ? 'note' : 'recording',
      progress: progressOf(rec.progress),
      step: currentStepOf(rec.steps),
    }))
  const failedCount = recordings.filter(rec => rec?.status === 'failed').length
  return { online: true, processing, failedCount }
}

/** 列表里显示的名字：家里给的 title（视频标题 / 录音文件名），老版本家里没有 title 就用文件名。 */
function displayName(rec) {
  if (typeof rec?.title === 'string' && rec.title.trim()) return rec.title.trim()
  return typeof rec?.filename === 'string' ? rec.filename : ''
}

function isVideo(rec) {
  return rec?.kind === 'video'
}

/** 图文：小红书图文、混合笔记（#65），公众号文章、X 帖子（#97）。 */
function isNote(rec) {
  return rec?.kind === 'note'
}

/** 按链接提交的（视频、笔记）：素材类型固定，摘要类型单独记在 `摘要类型:`。 */
function hasSourceLink(rec) {
  return isVideo(rec) || isNote(rec)
}

/** 工具回复里怎么称呼这条记录。 */
function kindName(rec) {
  return isVideo(rec) ? '视频' : isNote(rec) ? '图文' : '录音'
}

/** 视频文字怎么来（#67）：asr 本地转录（默认），platform 平台字幕优先、没有字幕再本地转录。 */
export const VIDEO_PREFERS = ['asr', 'platform']

/** 校验并补默认值：不传（undefined / null / 空串）就是本地转录；其他非法值 400 prefer_invalid。 */
export function videoPreferOf(value) {
  if (value === undefined || value === null || value === '') return 'asr'
  if (!VIDEO_PREFERS.includes(value)) {
    throw new HttpError(400, 'prefer_invalid', 'prefer 只能是 asr（本地转录）或 platform（平台字幕）')
  }
  return value
}

/**
 * 把平台清单里的链接交给家里（POST /links，#64），返回家里的录音视图。错误按家里的状态码和错误码透传。
 * prefer 由入口用 videoPreferOf 校验好再传进来，这里总是显式带给家里，不依赖家里的默认值；
 * 返回的视图里家里没给 prefer 时补上这次的选择。
 */
export async function submitVideo(ctx, url, { prefer }) {
  const res = await homeFetch(ctx, 'POST', '/links', {
    body: JSON.stringify({ url, prefer }),
    headers: { 'content-type': 'application/json' },
  })
  const body = await readHomeBody(res)
  if (!res.ok) throw homeError(res.status, body)
  if (!body || typeof body !== 'object' || typeof body.id !== 'string' || !body.id) {
    throw new HttpError(502, 'home_bad_response', '家里返回的内容看不懂：没有任务编号，提交可能没成功，请再试一次')
  }
  return { ...body, prefer: body.prefer ?? prefer }
}

function progressOf(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(100, Math.round(n)))
}

/** 进行中的那一步名称；没有 running 时退回最后一个 done 的步骤名。 */
function currentStepOf(steps) {
  if (!Array.isArray(steps)) return ''
  const running = steps.find(step => step?.status === 'running')
  if (running && typeof running.name === 'string') return running.name
  const done = [...steps].reverse().find(step => step?.status === 'done')
  return done && typeof done.name === 'string' ? done.name : ''
}

/** 原样转发一个 JSON 请求；状态码和错误码都保留家里的。body 有值时按 JSON 发。after 用来补返回字段。 */
async function forward(ctx, method, path, { body: payload, after } = {}) {
  const res = await homeFetch(ctx, method, path, payload === undefined ? {} : {
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' },
  })
  const body = await readHomeBody(res)
  if (!res.ok) throw homeError(res.status, body)
  if (body === undefined) throw new HttpError(502, 'home_bad_response', '家里返回的内容看不懂')
  return reply(res.status, after ? await after(body) : body)
}

/** 顶栏用：家里三台机器的在线状态。连不上不报错，返回 online: false 让面板显示「家里暂时连不上」。 */
async function machines(ctx) {
  if (!ctx.capabilities.home) throw new HttpError(503, 'home_disabled', '请先在设置里启用 Home')
  let health
  try {
    health = await homeJson(ctx, 'GET', '/health')
  } catch (e) {
    const message = e instanceof HttpError && e.code === 'home_unreachable' ? HOME_DOWN : e?.message ?? HOME_DOWN
    return { online: false, error: message }
  }
  const m = health?.machines
  if (!m || typeof m !== 'object') return { online: false, error: HOME_DOWN }
  const online = value => ({ online: value?.online === true })
  return {
    online: true,
    machines: { mac_mini: online(m.mac_mini), windows: online(m.windows), nas: online(m.nas) },
  }
}

/**
 * 取回家里 status=ready 的录音，写成 `内容库/素材/<日期>-<名称>/`：
 * index.md（开头属性 + 摘要）、transcript.md、transcript.srt，然后向家里确认入库。
 * 已经写过的录音（条目里的 `录音编号:` 对得上）不再写、不覆盖，只补一次入库确认。
 * 条目日期取取回当天（本机时区）。
 */
export async function syncRecordings(ctx, { signal, vaultPath } = {}) {
  const snapshot = ctx.capabilities
  const vault = await resolveVault(ctx)
  if (vaultPath !== undefined && vaultPath !== vault) {
    throw new HttpError(409, 'vault_changed', '资料库已切换，请刷新后再取回')
  }
  function checkActive() {
    if (signal?.aborted || ctx.capabilities !== snapshot) {
      throw new HttpError(409, 'sync_interrupted', '资料库或连接设置已变更，请核对后重新取回')
    }
  }
  checkActive()
  const active = activeSyncs.get(ctx)
  if (active) {
    if (active.vault !== vault || active.snapshot !== snapshot) {
      throw new HttpError(409, 'sync_busy', '上一次取回正在结束，请稍后再试')
    }
    return active.task
  }
  // 各次请求都会重新读凭据。在网络边界再次检查，可阻止换 Home 后把旧任务提交给新地址。
  const scoped = {
    ...ctx,
    checkActive,
    fetch(url, options) {
      checkActive()
      if (signal) options.signal = AbortSignal.any([signal, options.signal])
      return ctx.fetch(url, options)
    },
  }
  const task = runInVault(vault, async () => {
    const list = await homeJson(scoped, 'GET', '/recordings?status=ready')
    checkActive()
    const recordings = Array.isArray(list?.recordings) ? list.recordings : []
    return importReady(scoped, recordings, ctx.now())
  }).finally(() => activeSyncs.delete(ctx))
  activeSyncs.set(ctx, { task, vault, snapshot })
  return task
}

async function importReady(ctx, recordings, now) {
  const imported = []
  const skipped = []
  const ready = new Map()
  for (const rec of recordings) {
    if (rec?.status !== 'ready' || !oneLine(rec.id)) continue
    ready.set(rec.id, ready.has(rec.id) ? null : rec)
  }
  for (const [id, rec] of ready) {
    if (!rec) {
      skipped.push({ id, reason: 'incomplete', missing: 'duplicate' })
      continue
    }
    ctx.checkActive()
    const result = await importRecording(ctx, rec, localDate(now))
    if (result.imported) imported.push(result.item)
    else skipped.push(result.item)
  }
  return { imported, skipped }
}

// 进程间用同一套按编号的锁，兼容旧写入方。必须拿锁后才查重，确认返回后才释放。
// 崩溃遗留的锁不自动抢占，避免重复提交仍在处理的入库确认。
async function importRecording(ctx, rec, date) {
  const { id, filename } = rec
  const incomplete = (missing, path) => ({ item: { id, filename, path, reason: 'incomplete', missing } })
  await mkdir(await locate(ctx, MATERIALS_FOLDER), { recursive: true })
  const lock = await locate(ctx, MATERIALS_FOLDER + '/.sync-' + createHash('sha256').update(id).digest('hex'))
  try {
    await mkdir(lock)
  } catch (e) {
    if (e.code === 'EEXIST') return incomplete('pending')
    throw e
  }
  try {
    const existing = (await entriesByRecordingId(ctx)).get(id)
    if (existing === null) return incomplete('duplicate')
    let transcript
    try {
      transcript = await homeJson(ctx, 'GET', `/recordings/${encodeURIComponent(id)}/transcript`)
    } catch (e) {
      if (e instanceof HttpError && e.status >= 400 && e.status < 500) {
        return { item: { id, filename, reason: e.code } }
      }
      throw e
    }
    if (!matchesSource(rec, transcript)) return incomplete('source')
    if ((!isNote(rec) || rec.note_kind === 'mixed') && !transcriptText(transcript.markdown).trim()) {
      return incomplete('transcript.md')
    }
    const name = safeEntryName(hasSourceLink(rec) ? videoTitle(rec, transcript) : fileStem(filename), kindName(rec))
    const files = isNote(rec) ? await noteFiles(ctx, rec, transcript, date) : {
      'index.md': isVideo(rec) ? videoIndexNote(rec, transcript, date) : indexNote(rec, transcript, date),
      'transcript.md': transcript.markdown,
      'transcript.srt': transcriptText(transcript.srt),
    }
    if (typeof files === 'string') return incomplete(files)
    ctx.checkActive()
    const path = existing ?? (await publishEntry(ctx, MATERIALS_FOLDER, `${date}-${name}`, files)).path
    const missing = await verifyEntry(ctx, path, rec, files)
    if (missing) return incomplete(missing, path)
    ctx.checkActive()
    await confirmStored(ctx, id)
    return { imported: !existing, item: { id, filename, path } }
  } finally {
    await rmdir(lock)
  }
}

// 旧 Home 不返回 source_verified。原链接可以逐字对照，直链必须由 Home 核验，
// 或者能和用户提交的页面链接直接核对。标题、文件名都不能证明两个链接相同。
function matchesSource(rec, transcript) {
  if (!rec.id || rec.id !== oneLine(rec.id) || transcript?.id !== rec.id) return false
  const { source, note, source_verified: verified } = transcript
  if (!hasSourceLink(rec)) {
    return !rec.source_url && !transcript.source_url && (rec.kind ?? 'recording') === 'recording' &&
      (transcript.kind ?? 'recording') === 'recording' && transcript.filename === rec.filename
  }
  if (!/^https?:\/\//i.test(rec.source_url) || rec.source_url !== oneLine(rec.source_url) ||
    transcript.kind !== rec.kind || transcript.source_url !== rec.source_url) return false
  if ((isVideo(rec) || rec.note_kind === 'mixed') && verified !== undefined && verified !== true) return false
  if (isVideo(rec) && source?.type === 'url') return source.url === rec.source_url
  if (isVideo(rec) || rec.note_kind === 'mixed') {
    if (source?.type !== 'direct' || (verified !== true && source.page_url !== rec.source_url)) return false
    if (isVideo(rec)) return true
  }
  // 短链可以和最终链接不同，采集结果仍须与解析出的页面一致。
  if (!oneLine(source?.page_url) || source.page_url !== note?.canonical_url) return false
  let submitted, page
  try {
    submitted = new URL(rec.source_url)
    page = new URL(note.canonical_url)
  } catch { return false }
  const platform = matchPlatform(page)?.key
  if (!platform || [rec.platform, source.platform, note.platform, matchPlatform(submitted)?.key]
    .some(key => key && key !== platform)) return false
  // 只比对原链接里能确定的编号。分享参数、账号改名和短链展开不改变来源。
  if (platform === 'x') {
    const status = url => url.pathname.match(/\/status\/(\d+)\/?$/)?.[1]
    return !status(submitted) || status(submitted) === status(page)
  }
  if (platform === 'wechat') {
    const slug = url => url.pathname.split('/')[2]
    if (slug(submitted) && slug(page) && slug(submitted) !== slug(page)) return false
    // 公众号短链接可展开为查询参数。旧版 Brew 的 sn 有截断问题，不用它判断文章。
    return ['__biz', 'mid', 'idx'].every(key => !submitted.searchParams.has(key) || !page.searchParams.has(key) ||
      submitted.searchParams.get(key) === page.searchParams.get(key))
  }
  const id = submitted.pathname.match(/^\/(?:explore|discovery\/item)\/([^/]+)\/?$/)?.[1]
  return platform === 'xiaohongshu' && !!oneLine(note.note_id) && (!id || id === note.note_id) &&
    page.pathname.split('/').filter(Boolean).at(-1) === note.note_id
}

/** 内容库/素材 里已有的条目：录音编号 → 条目路径。只认开头属性里的字段。 */
async function entriesByRecordingId(ctx) {
  const listing = await listFolder(ctx, MATERIALS_FOLDER)
  const known = new Map()
  if (!listing.exists) return known
  for (const item of listing.entries) {
    if (item.kind !== 'folder') continue
    const header = await recordingHeader(ctx, item.path)
    for (const id of header?.ids ?? []) known.set(id, known.has(id) ? null : item.path)
  }
  return known
}

function headerMismatch(header, rec) {
  if (header?.get('录音编号') !== rec.id) return '录音编号'
  if (hasSourceLink(rec) && !oneLine(rec.source_url)) return '来源'
  if (header.get('来源') !== (hasSourceLink(rec) ? rec.source_url : '录音')) return '来源'
  if (hasSourceLink(rec) && header.get('类型') !== kindName(rec)) return '类型'
  if (!hasSourceLink(rec) && header.get('原件') !== (oneLine(rec.original_path ?? rec.original) || '未知')) return '原件'
}

// index.md 的摘要和用户注释允许修改。原件必须能够和 Home 返回的内容逐字节核对。
async function verifyEntry(ctx, folder, rec, files) {
  if (!(await lstat(await locate(ctx, folder))).isDirectory()) return 'folder'
  if (!(await lstat(await locate(ctx, folder + '/index.md'))).isFile()) return 'index.md'
  const header = await recordingHeader(ctx, folder)
  const mismatch = headerMismatch(header, rec)
  if (mismatch) return mismatch
  const repairs = []
  for (const [name, value] of Object.entries(files)) {
    if (name === 'index.md' || (name === 'transcript.srt' && !value)) continue
    const path = await locate(ctx, folder + '/' + name)
    const info = await lstat(path).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (!info && Buffer.isBuffer(value)) repairs.push({ name, value })
    else if (!info?.isFile() || !(await readFile(path)).equals(Buffer.from(value))) return name
  }
  for (const { name, value } of repairs) {
    ctx.checkActive()
    if (!await restoreMissingFile(ctx, folder, name, value)) return name
  }
}

async function confirmStored(ctx, id) {
  const receipt = await homeJson(ctx, 'POST', `/recordings/${encodeURIComponent(id)}/stored`)
  if (receipt?.id !== id || receipt.status !== 'stored') {
    throw new HttpError(502, 'stored_unconfirmed', '本地文件已保留，Home 未确认这条记录已入库，请稍后重试')
  }
}

/**
 * 重新总结成功后同步已入库的素材条目：开头属性的 `类型:` 换成新的 summary_type，
 * frontmatter 之后的正文换成新摘要；transcript.md / transcript.srt 一个字节都不动。
 * 没入库的录音只返回 null，不新建条目。
 */
async function syncSummaryEntry(ctx, rawId, view) {
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  if (!id) return null
  const folder = (await entriesByRecordingId(ctx)).get(id)
  if (!folder) return null
  const path = `${folder}/index.md`
  const note = await readNote(ctx, path)
  if (view?.id !== id || headerMismatch(identity(note.content), view)) return null
  const content = withNewSummary(note.content, view)
  if (content === note.content) return path
  const saved = await saveNote(ctx, path, content, note.version)
  if (saved.conflict) {
    throw new HttpError(409, 'edit_conflict', '录音摘要已经更新，但素材条目刚被别处改过，没有同步；刷新后再试')
  }
  return path
}

/**
 * 只改素材条目的 `类型:` 行和 frontmatter 之后的正文；其他属性逐字保留。
 * 新摘要为空时只改类型、保留原正文，不写占位覆盖用户写的东西。
 */
function withNewSummary(content, view) {
  const raw = String(content)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.split(/\r?\n/)
  if (lines[0] !== '---') return raw
  let end = lines.indexOf('---', 1)
  if (end < 0) return raw

  // 视频、图文条目的素材类型固定（「视频」「图文」），摘要类型记在 `摘要类型:`；录音条目的 `类型:` 就是摘要类型。
  const key = hasSourceLink(view) ? '摘要类型' : '类型'
  const type = oneLine(view?.summary_type) || oneLine(view?.type)
  if (type) {
    let found = false
    const pattern = new RegExp(`^${key}\\s*:`)
    for (let i = 1; i < end; i++) {
      if (pattern.test(lines[i])) {
        lines[i] = `${key}: ${type}`
        found = true
        break
      }
    }
    if (!found) {
      lines.splice(end, 0, `${key}: ${type}`)
      end += 1
    }
  }

  const summary = typeof view?.summary === 'string' ? view.summary.trim() : ''
  if (!summary) return lines.join(eol)
  const body = summary.replace(/\r\n?/g, '\n').split('\n')
  return [...lines.slice(0, end + 1), '', ...body, ''].join(eol)
}

/** 素材条目：开头是工单要求的属性，正文是摘要（没有时先占位）。 */
function indexNote(rec, transcript, date) {
  const type = oneLine(rec?.summary_type) || oneLine(rec?.type) || '未知'
  const original = oneLine(rec?.original_path ?? rec?.original) || '未知'
  const summary = typeof transcript?.summary === 'string' && transcript.summary.trim()
    ? transcript.summary.trim()
    : '摘要待生成'
  const title = oneLine(fileStem(rec?.filename)) || '录音'
  return [
    '---',
    `标题: ${title}`,
    `类型: ${type}`,
    '状态: 待整理',
    '来源: 录音',
    `原件: ${original}`,
    `录音编号: ${oneLine(rec?.id)}`,
    `日期: ${date}`,
    '---',
    '',
    summary,
    '',
  ].join('\n')
}

const TEXT_SOURCES = { platform_manual: '平台字幕', platform_auto: '平台自动字幕', asr: '本地转录' }

/**
 * 视频文字来源的叫法（#67），素材条目和录音列表共用。textSource 是实际来源，prefer 是当初的选择；
 * 选了平台字幕却走了本地转录（视频没有字幕）时写明原因。旧记录 prefer 为 null，只看实际来源。
 * 没有实际来源时返回空串；不认识的值原样返回。
 */
export function textSourceLabel(textSource, prefer) {
  if (!textSource) return ''
  if (textSource === 'asr' && prefer === 'platform') return '本地转录（没有平台字幕）'
  return TEXT_SOURCES[textSource] ?? textSource
}

function videoTitle(rec, transcript) {
  return oneLine(transcript?.title) || oneLine(transcript?.source?.title) || oneLine(rec?.title) || '视频'
}

/**
 * 视频条目（#34）：类型固定「视频」，来源是原链接；摘要类型单独一行，重新总结只改它。
 * 和录音一样带 `录音编号:`，取回去重、重新总结同步都靠它。
 */
function videoIndexNote(rec, transcript, date) {
  const source = transcript?.source && typeof transcript.source === 'object' ? transcript.source : {}
  const url = oneLine(transcript?.source_url) || oneLine(rec?.source_url) || oneLine(source.url) || '未知'
  const textSource = oneLine(source.text_source ?? rec?.text_source)
  const duration = formatDuration(source.duration_ms ?? rec?.duration_ms)
  const summary = typeof transcript?.summary === 'string' && transcript.summary.trim()
    ? transcript.summary.trim()
    : '摘要待生成'
  const author = oneLine(source.author ?? rec?.author)
  return [
    '---',
    `标题: ${videoTitle(rec, transcript)}`,
    '类型: 视频',
    `摘要类型: ${oneLine(transcript?.summary_type) || oneLine(rec?.summary_type) || '视频'}`,
    '状态: 待整理',
    `来源: ${url}`,
    ...(oneLine(rec?.platform_name) ? [`来源平台: ${oneLine(rec.platform_name)}`] : []),
    ...(author ? [`作者: ${author}`] : []),
    ...(duration ? [`时长: ${duration}`] : []),
    ...(textSource ? [`文字来源: ${textSourceLabel(textSource, rec?.prefer)}`] : []),
    `录音编号: ${oneLine(rec?.id)}`,
    `日期: ${date}`,
    '---',
    '',
    summary,
    '',
  ].join('\n')
}

/**
 * 图文条目（#65、#97）的全部文件：index.md、原文.md、原图；混合的另有 transcript.md / .srt。
 * 原图经家里下载（家里转发 Brew）；缺图时返回文件名，家里连不上或出错（5xx）
 * 整条先不写，下次取回再来。
 */
async function noteFiles(ctx, rec, transcript, date) {
  const note = transcript?.note
  if (!['image', 'article', 'post', 'mixed'].includes(rec.note_kind) || note?.kind !== rec.note_kind) return 'note.kind'
  const markdown = note.kind === 'article' || note.kind === 'post' || note.platform === 'x'
  if (typeof (markdown ? note.text : note.desc) !== 'string') return '原文.md'
  // 旧版没有 manifest_incomplete。仍逐项核对原图，公众号、X 还需覆盖正文配图地址。
  const images = note.files
  if (note.manifest_incomplete !== undefined && note.manifest_incomplete !== false) return 'manifest'
  if (!Array.isArray(images) || (!images.length && ['image', 'mixed'].includes(note.kind))) return 'manifest'
  // 公众号和 X 没有配图时，家里跳过读图，image_text 保持 null。
  if (typeof transcript.image_text !== 'string' && (images.length || transcript.image_text !== null)) return '原文.md'
  const remotes = remoteImagesOf(note)
  if (markdown) {
    if (!Array.isArray(note.images) || note.images.length !== remotes.length || remotes.length !== images.length) return 'manifest'
    // 正文里的每张图都要能从清单取回。X 普通帖的配图可以只在清单中。
    const listed = new Set(remotes.map(url => URL.canParse(url) ? new URL(url).href : null))
    if (listed.has(null) || findRemoteImages(note.text).some(image => !listed.has(image.url))) return 'manifest'
    if (!note.text.trim() && !images.length) return '原文.md'
  }
  const files = { 'index.md': noteIndexNote(rec, transcript, note, date) }
  if (note.kind === 'mixed' || (typeof transcript?.markdown === 'string' && transcript.markdown.trim())) {
    files['transcript.md'] = transcriptText(transcript?.markdown)
    files['transcript.srt'] = transcriptText(transcript?.srt)
  }
  const local = new Map() // 配图原地址 → 下载下来的本地文件名
  const seen = new Set()
  for (const [i, image] of images.entries()) {
    if (typeof image?.id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(image.id) || seen.has(image.id) ||
      !Object.hasOwn(IMAGE_EXTENSIONS, image.content_type)) return 'manifest'
    seen.add(image.id)
    const filename = imageFilename(image, i)
    if (Object.keys(files).some(key => key.toLowerCase() === filename.toLowerCase()) ||
      ![...Object.values(IMAGE_EXTENSIONS), '.jpeg'].includes(extname(filename).toLowerCase())) return 'manifest'
    const res = await homeFetch(ctx, 'GET',
      `/recordings/${encodeURIComponent(rec.id)}/files/${encodeURIComponent(image.id)}`, { timeout: IMAGE_TIMEOUT_MS })
    if (res.status >= 400 && res.status < 500) return filename
    if (!res.ok) throw homeError(res.status, await readHomeBody(res))
    const bytes = Buffer.from(await res.arrayBuffer())
    const type = res.headers.get('content-type')?.split(';')[0].trim()
    if (type !== image.content_type || !bytes.length || bytes.length !== image.size_bytes) return filename
    if (image.sha256 != null && createHash('sha256').update(bytes).digest('hex') !== image.sha256) return filename
    files[filename] = bytes
    const remote = remoteImageOf(image, i, remotes, images.length)
    if (remote && !local.has(remote)) local.set(remote, filename)
  }
  if (remotes.some(url => !local.has(url))) return 'manifest'
  files['原文.md'] = originalText(rec, transcript, note, local)
  return files
}

/** 公众号、X 的配图原地址（按正文顺序）；小红书没有这个字段，是空数组。 */
function remoteImagesOf(note) {
  return (Array.isArray(note.images) ? note.images : []).filter(url => typeof url === 'string' && url)
}

/**
 * 这张下载的图对应哪个原地址：Brew 的文件名 `01.jpg` 的序号是它在 images 里的位置（从 1 起）；
 * 文件名看不出序号时，文件和地址一样多才按顺序对应；都对应不上返回 null（正文保留原地址）。
 */
function remoteImageOf(image, index, remotes, fileCount) {
  const m = /^(\d+)\.[A-Za-z0-9]+$/.exec(typeof image?.filename === 'string' ? image.filename.trim() : '')
  if (m) return remotes[Number(m[1]) - 1] ?? null
  return fileCount === remotes.length ? remotes[index] ?? null : null
}

const IMAGE_TIMEOUT_MS = 60_000
const IMAGE_EXTENSIONS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/heic': '.heic', 'image/avif': '.avif' }

/** Brew 给的文件名（01.jpg）能用就用；不能用（含路径、保留名）就按顺序编号。 */
function imageFilename(image, index) {
  const name = typeof image?.filename === 'string' ? image.filename.trim() : ''
  if (/^[\w.-]+$/.test(name) && !name.startsWith('.') && !['index.md', '原文.md'].includes(name)) return name
  return `${String(index + 1).padStart(2, '0')}${IMAGE_EXTENSIONS[image?.content_type] ?? '.jpg'}`
}

// 家里的视图没给平台中文名时（老版本家里），按 Brew 的 platform 补上
const NOTE_PLATFORM_NAMES = { wechat: '公众号', x: 'X', xiaohongshu: '小红书' }

/**
 * 图文条目（#65、#97）：类型固定「图文」，摘要类型单独一行（重新总结只改它）。话题存为属性，不进标签表；
 * 互动数是抓取时的值。和视频一样带 `录音编号:`，取回去重、重新总结同步都靠它。
 * 来源平台按家里给的平台名写（小红书、公众号、X）；公众号另写 `公众号:`（公众号名称），X 另写 `用户名: @…`。
 */
function noteIndexNote(rec, transcript, note, date) {
  const url = oneLine(transcript?.source_url) || oneLine(rec?.source_url) || oneLine(note.canonical_url) || '未知'
  const summary = typeof transcript?.summary === 'string' && transcript.summary.trim()
    ? transcript.summary.trim()
    : '摘要待生成'
  const platform = oneLine(rec?.platform_name) || NOTE_PLATFORM_NAMES[oneLine(note.platform)] || ''
  const account = oneLine(note.account)
  const username = oneLine(note.username).replace(/^@/, '')
  const author = oneLine(note.author) || oneLine(transcript?.source?.author) || oneLine(rec?.author) || account
  const published = publishedAt(note.published_at)
  const topics = (Array.isArray(note.tags) ? note.tags : []).map(oneLine).filter(Boolean)
    .map(t => t.replace(/[[\],]/g, ' ').trim()).filter(Boolean)
  const counts = note.counts && typeof note.counts === 'object' ? note.counts : {}
  const countLines = [['点赞', 'liked'], ['收藏', 'collected'], ['评论', 'commented'], ['分享', 'shared']]
    .filter(([, key]) => Number.isFinite(Number(counts[key])) && counts[key] !== null && counts[key] !== '')
    .map(([label, key]) => `${label}: ${Number(counts[key])}`)
  return [
    '---',
    `标题: ${videoTitle(rec, transcript)}`,
    '类型: 图文',
    `摘要类型: ${oneLine(transcript?.summary_type) || oneLine(rec?.summary_type) || '图文'}`,
    '状态: 待整理',
    `来源: ${url}`,
    ...(platform ? [`来源平台: ${platform}`] : []),
    ...(account ? [`公众号: ${account}`] : []),
    ...(author ? [`作者: ${author}`] : []),
    ...(username ? [`用户名: @${username}`] : []),
    ...(published ? [`发布时间: ${published}`] : []),
    ...(topics.length ? [`话题: [${topics.join(', ')}]`] : []),
    ...countLines,
    `录音编号: ${oneLine(rec?.id)}`,
    `日期: ${date}`,
    '---',
    '',
    summary,
    '',
  ].join('\n')
}

/** 发布时间按本机时区写成 `2025-11-25 00:00`；看不懂就原样写。 */
function publishedAt(value) {
  const text = oneLine(value)
  if (!text) return ''
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? text : localDateTime(date)
}

/**
 * 原文.md：正文，加上读出来的图上文字。
 * 小红书的正文是纯文字 desc；公众号、X（#97）是 Markdown 的 text，里面的配图地址换成本地原图（`./01.jpg`），
 * 没下载到的保留原地址。正文里没出现的配图（X 普通帖的图不在正文里）接在「配图」一节；X 引用的帖子单独一节。
 */
function originalText(rec, transcript, note, local = new Map()) {
  const imageText = typeof transcript?.image_text === 'string' ? transcript.image_text.trim() : ''
  const lines = [`# ${videoTitle(rec, transcript)}`, '', '## 正文', '']
  if (typeof note.text === 'string') {
    let body = note.text.trim()
    const inBody = new Set()
    for (const remote of remoteImagesOf(note)) {
      if (!body.includes(`](${remote})`)) continue
      inBody.add(remote)
      if (local.has(remote)) body = body.split(`](${remote})`).join(`](./${local.get(remote)})`)
    }
    lines.push(body || '（没有正文）', '')
    const extra = remoteImagesOf(note).filter(remote => !inBody.has(remote))
    if (extra.length) {
      lines.push('## 配图', '', ...extra.map(remote => `![](${local.has(remote) ? `./${local.get(remote)}` : remote})`), '')
    }
    const quote = note.quote && typeof note.quote === 'object' ? note.quote : null
    if (quote && typeof quote.text === 'string' && quote.text.trim()) {
      const who = [oneLine(quote.author), oneLine(quote.username) ? `@${oneLine(quote.username).replace(/^@/, '')}` : '']
        .filter(Boolean).join(' ')
      lines.push('## 引用的帖子', '', ...(who ? [`> ${who}`, '>'] : []),
        ...quote.text.trim().split(/\r?\n/).map(line => `> ${line}`.trimEnd()), '')
    }
  } else {
    const desc = typeof note.desc === 'string' ? note.desc.trim() : ''
    lines.push(desc || '（笔记没有正文）', '')
  }
  lines.push('## 图上文字', '', imageText || '（没有读出图上的文字）', '')
  return lines.join('\n')
}

/** 毫秒 → `M:SS` 或 `H:MM:SS`；没有或不合法时返回空串。 */
function formatDuration(ms) {
  const total = Math.round(Number(ms) / 1000)
  if (!Number.isFinite(total) || total <= 0) return ''
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = String(total % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function fileStem(filename) {
  const name = typeof filename === 'string' ? filename : ''
  const base = name.split(/[\\/]/).pop() ?? ''
  return base.replace(/\.[^.]*$/, '').trim()
}

function transcriptText(value) {
  return typeof value === 'string' ? value : ''
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s*\r?\n\s*/g, ' ').trim() : ''
}

function recordingPath(req) {
  return '/recordings/' + encodeURIComponent(req.params.id)
}

// ---- 对话里的 AI 工具（#22） ----

/**
 * beer_transcribe_submit 的执行逻辑：读本机音频文件，按家里的上传格式（multipart 字段 file）
 * 转发给家里 POST /recordings，返回录音编号和五步状态摘要。
 * 本机文件问题抛 400 中文错误；家里连不上抛带「家里暂时连不上」的中文错误。
 */
export async function submitFromPath(ctx, { filePath, filename } = {}) {
  const file = await localAudioFile(filePath, filename)
  let res
  try {
    res = await postRecordingFile(ctx, file)
  } catch (e) {
    throw toolError(e, '提交录音')
  }
  const body = await readHomeBody(res)
  if (!res.ok) throw toolError(homeError(res.status, body), '提交录音')
  if (!body || typeof body !== 'object' || typeof body.id !== 'string' || !body.id) {
    throw new Error('家里返回的内容看不懂：没有录音编号，提交可能没成功，请再试一次')
  }
  return submittedView(body, file.name)
}

export async function toolStatus(ctx, id) {
  const recordingId = requireRecordingId(id)
  let view
  try {
    view = await homeJson(ctx, 'GET', '/recordings/' + encodeURIComponent(recordingId))
  } catch (e) {
    throw toolError(e, `查询录音 ${recordingId}`)
  }
  return statusView(view, recordingId)
}

export async function toolResult(ctx, id) {
  const recordingId = requireRecordingId(id)
  let transcript
  try {
    transcript = await homeJson(ctx, 'GET', `/recordings/${encodeURIComponent(recordingId)}/transcript`)
  } catch (e) {
    // 还没转写完是正常状态（家里 409 NOT_READY），告诉 AI 稍后再取，不算工具失败。
    if (e instanceof HttpError && e.code === 'NOT_READY') {
      return {
        ready: false,
        id: recordingId,
        text: `录音 ${recordingId} 还没转写完，稍后再用 beer_transcribe_result 取一次；也可以用 beer_transcribe_status 查看五步进度`,
      }
    }
    throw toolError(e, `取回录音 ${recordingId} 的转录结果`)
  }
  return transcriptView(transcript, recordingId)
}

/** 校验本机文件：绝对路径、存在、是文件、扩展名支持；返回上传用的文件名和类型。 */
async function localAudioFile(filePath, filename) {
  const path = typeof filePath === 'string' ? filePath.trim() : ''
  if (!path) throw new HttpError(400, 'file_path_missing', '缺少 filePath：请给本机音频文件的绝对路径')
  if (!isAbsolute(path)) throw new HttpError(400, 'file_path_not_absolute', `filePath 必须是绝对路径：${path}`)

  let info
  try {
    info = await stat(path)
  } catch (e) {
    if (e?.code === 'ENOENT') throw new HttpError(400, 'file_not_found', `文件不存在：${path}`)
    throw new HttpError(400, 'file_unreadable', `读不了这个文件：${path}（${e?.code ?? e?.message ?? e}）`)
  }
  if (!info.isFile()) throw new HttpError(400, 'file_not_file', `不是文件：${path}`)

  const ext = extname(path).toLowerCase()
  const contentType = AUDIO_TYPES.get(ext)
  if (!contentType) {
    throw new HttpError(400, 'file_unsupported', `不支持这种文件（${ext || '没有扩展名'}）：只支持常见音频和视频，例如 .m4a、.mp3、.wav、.mp4、.mov`)
  }
  const name = safeFilename(filename) || baseFilename(path)
  if (name === '.' || name === '..') {
    throw new HttpError(400, 'file_name_invalid', `filename 不能是「${name}」：要给一个正常的文件名`)
  }
  return { path, name, contentType, size: info.size }
}

/** 用流拼 multipart，不把整个录音读进内存；文件名用 RFC 5987 的 filename* 带中文。 */
async function postRecordingFile(ctx, file) {
  const boundary = '----beer-' + randomUUID()
  const head = Buffer.from(
    `--${boundary}\r\n` +
    `Content-Disposition: ${contentDisposition(file.name)}\r\n` +
    `Content-Type: ${file.contentType}\r\n\r\n`,
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  const body = Readable.from((async function* () {
    yield head
    for await (const chunk of createReadStream(file.path)) yield chunk
    yield tail
  })())
  return homeUpload(ctx, 'POST', '/recordings', {
    body,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(head.length + file.size + tail.length),
    },
    timeout: UPLOAD_TIMEOUT_MS,
  })
}

/** 文件名只留最后一段，去掉换行（不能进 HTTP 头）。 */
function safeFilename(value) {
  if (typeof value !== 'string') return ''
  const name = value.trim().split(/[\\/]/).pop() ?? ''
  return name.replace(/[\r\n]/g, '_').trim()
}

function baseFilename(path) {
  return path.split(/[\\/]/).pop() ?? ''
}

/**
 * 文件名直接以 UTF-8 字节写进 filename（浏览器上传也是这么发的）。
 * 家里用 python-multipart + Starlette，它们按 UTF-8 解码 filename 的原始字节，
 * 但**不认** RFC 5987 的 filename*，所以这里不能用那套编码。
 */
function contentDisposition(filename) {
  const safe = filename.replace(/[\u0000-\u001f\u007f"\\]/g, '_')
  return `form-data; name="file"; filename="${safe}"`
}

/** 提交成功后的工具值：编号、文件名和五步状态摘要文本。 */
function submittedView(view, requestedName) {
  const id = typeof view.id === 'string' ? view.id : ''
  const filename = typeof view.filename === 'string' && view.filename ? view.filename : requestedName
  const progress = typeof view.progress === 'number' ? view.progress : 0
  return {
    id,
    filename,
    status: typeof view.status === 'string' ? view.status : '',
    progress,
    steps: normalizedSteps(view.steps),
    text: [
      `已提交转录：${filename}（录音编号 ${id}）`,
      `家里状态：${recordingStatusName(view.status)}，进度 ${progress}%`,
      ...stepLines(view.steps),
    ].join('\n'),
  }
}

/** 状态工具值：五步进度、整体状态和失败原因。 */
function statusView(view, fallbackId) {
  const id = typeof view?.id === 'string' && view.id ? view.id : fallbackId
  const filename = displayName(view)
  const status = typeof view?.status === 'string' ? view.status : ''
  const progress = typeof view?.progress === 'number' ? view.progress : 0
  const error = typeof view?.error === 'string' && view.error ? view.error : null
  const errorCode = typeof view?.error_code === 'string' && view.error_code ? view.error_code : null
  const lines = [
    `${kindName(view)} ${id}${filename ? `（${filename}）` : ''}`,
    `家里状态：${recordingStatusName(status)}，进度 ${progress}%`,
    ...stepLines(view?.steps),
  ]
  if (error || errorCode) {
    lines.push(`错误：${error ?? errorCode}${error && errorCode ? `（${errorCode}）` : ''}`)
  }
  return { id, filename, status, progress, steps: normalizedSteps(view?.steps), error, errorCode, text: lines.join('\n') }
}

/** 结果工具值：文字稿 markdown 全文和摘要；没有摘要时明确说明。 */
function transcriptView(transcript, fallbackId) {
  const id = typeof transcript?.id === 'string' && transcript.id ? transcript.id : fallbackId
  const filename = displayName(transcript)
  const markdown = typeof transcript?.markdown === 'string' ? transcript.markdown : ''
  const summary = typeof transcript?.summary === 'string' && transcript.summary.trim() ? transcript.summary.trim() : null
  const text = [
    `${kindName(transcript)} ${id}${filename ? `（${filename}）` : ''}的${isNote(transcript) ? '整理' : '转录'}结果：`,
    `摘要：${summary ?? '暂无摘要（家里还没有生成摘要）'}`,
    '',
    markdown || '（家里没有返回文字稿）',
  ].join('\n')
  return { ready: true, id, filename, markdown, summary, text }
}

function requireRecordingId(value) {
  const id = typeof value === 'string' ? value.trim() : ''
  if (!id) throw new HttpError(400, 'id_missing', '缺少录音编号 id：用 beer_transcribe_submit 返回的 id')
  return id
}

/**
 * 五步固定按 上传 → 排队 → 转写 → 摘要 → 入库 输出，家里缺字段也给出「待处理」。
 * 要先解析的链接（小红书 #64，公众号、X #97）在「上传」后面多一步「解析」，只在家里给了这一步时出现。
 */
function normalizedSteps(steps) {
  const byKey = new Map()
  if (Array.isArray(steps)) {
    for (const step of steps) {
      if (step && typeof step.key === 'string') byKey.set(step.key, step)
    }
  }
  const keys = byKey.has('resolve') ? [STEP_KEYS[0], 'resolve', ...STEP_KEYS.slice(1)] : STEP_KEYS
  return keys.map(key => {
    const status = typeof byKey.get(key)?.status === 'string' && byKey.get(key).status
      ? byKey.get(key).status
      : STEP_STATUS_NAMES.pending
    return { key, name: STEP_NAMES[key], status, statusName: STEP_STATUS_NAMES[status] ?? status }
  })
}

function stepLines(steps) {
  return normalizedSteps(steps).map(step => `${step.name}：${step.statusName}`)
}

function recordingStatusName(value) {
  return RECORDING_STATUS_NAMES[value] ?? (typeof value === 'string' && value ? value : '未知')
}

/** 家里调用失败 → 对话 AI 看得懂的中文错误；连不上必须带「家里暂时连不上」。 */
function toolError(e, action) {
  if (e instanceof HttpError) {
    if (e.code === 'home_unreachable') {
      return new Error(`家里暂时连不上，${action}失败。确认 Mac mini 和家里服务在线后再试`)
    }
    if (e.status === 401 || e.status === 403) {
      return new Error(`家里服务拒绝了访问（${e.code}），检查钥匙串里的 home-api-key 是否正确`)
    }
    if (e.code === 'NOT_FOUND') return new Error(`家里没有这条录音：${e.message}`)
    return new Error(`家里服务出错（${e.code}）：${e.message}`)
  }
  return new Error(`${action}失败：${e?.message ?? e}`)
}
