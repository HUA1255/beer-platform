// 未知之境（#92）：每天一篇 AI 联网检索后写的文章，讲一件我可能不知道的事，文末附真实可查的参考文献。
// 文章由 Brew 写（home 的 /essays 转交），Beer 负责去重、落库和展示；不退回本地模型（没有检索就没有可信的文献）。
//
//   GET  /api/beer/unknown[?ensure=1]       → { date, path, exists, essay, job, entries }
//        ensure=1（每天第一次打开）：当天文件不存在、也没有在跑或已失败的任务时，向 home 提交一篇；
//        有在跑的任务就问一次 home 进度，写好了就落文件。客户端在 job.status 为 running 时每隔几秒再调一次。
//   POST /api/beer/unknown/regenerate { prompt? } → 同上；重新提交一篇，写好后仅覆盖提交时读到的版本
//        （失败后的「重试」也走这里，带上原来的提示词）。
//   GET  /api/beer/unknown/entry?path=...   → { path, date, essay }（往期的一篇）
//
// - 文件：`内容库/未知之境/<YYYY-MM-DD>.md`，frontmatter 有 日期、类型、标题、提示词、生成时间；
//   正文是 `# 标题` + Brew 的 markdown，最后一节 `## 参考文献` 按 references 生成。
// - 任务状态记在 Beer 数据目录（按库和 Home 地址分开的 unknown-job-*），不进内容库：{ id?, date, prompt, startedAt, baseVersion,
//   status: running | failed, error?, code? }。关掉 Beer 再打开会接着问同一个 home 任务。
// - 去重：avoid_titles 取最近 60 天文件的标题（最多 100 条，home / Brew 的上限）。
import { createHash } from 'node:crypto'
import { resolveVault, runInVault } from './vault.js'
import { HttpError } from '../http/router.js'
import { homeFetch, homeJson } from '../home-client.js'
import { createNote, listFolder, parseFrontmatter, readNote, saveNote } from './library.js'
import { localDate } from '../dates.js'

export const UNKNOWN_DIR = '内容库/未知之境'
export const UNKNOWN_TYPE = '未知之境'
const AVOID_DAYS = 60
const AVOID_MAX = 100
const PROMPT_MAX = 200
const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/

export function register(router, ctx) {
  router.get('/unknown', async req => todayUnknown(ctx, { entries: true, ensure: req.query.get('ensure') === '1' }))
  router.post('/unknown/regenerate', async req => {
    const settings = ctx.capabilities
    const body = (await req.json()) ?? {}
    checkActive(ctx, settings)
    return regenerate(ctx, body.prompt)
  })
  router.get('/unknown/entry', async req => readEntry(ctx, req.query.get('path')))
}

// ---- 对外 ----

/** 首页复用：当天的文章和任务状态；ensure 时当天没有就开始写（不等它写完）。 */
export function todayUnknown(ctx, { ensure = false, entries = false } = {}) {
  return serialized(ctx, async scope => {
    if (scope.capabilities.home) {
      await advance(scope)
      if (ensure) await ensureToday(scope)
    }
    return snapshot(scope, entries)
  })
}

/** 首页首屏用：只读本地的文章和任务记录，不问 home，也不排在正在等 home 的请求后面。 */
export async function peekUnknown(ctx) {
  const vault = await resolveVault(ctx)
  return snapshot({ ...ctx, jobKey: jobKeyOf(vault, ctx.config.homeApiBase) })
}

/** 旧版全局 unknown-job 没记来源，原样保留，不能猜测它属于当前库或当前 Home。 */
function jobKeyOf(vault, home) {
  return 'unknown-job-' + createHash('sha256').update(JSON.stringify([vault, home])).digest('hex')
}

function checkActive(ctx, settings) {
  if (ctx.capabilities !== settings) {
    throw new HttpError(409, 'unknown_interrupted', '资料库或连接设置已变更，请核对后重新打开未知之境')
  }
}

/** 同一个 ctx 的提交 / 轮询排成一队：面板同时发两次请求也只提交一次。 */
const locks = new WeakMap()
function serialized(ctx, fn) {
  const previous = locks.get(ctx) ?? Promise.resolve()
  const settings = ctx.capabilities
  const home = ctx.config.homeApiBase
  const run = previous.then(async () => {
    const vault = await resolveVault(ctx)
    checkActive(ctx, settings)
    const jobKey = jobKeyOf(vault, home)
    const scope = {
      ...ctx, jobKey,
      checkActive: () => checkActive(ctx, settings),
      fetch(url, options) {
        checkActive(ctx, settings)
        return ctx.fetch(url, options)
      },
    }
    const result = await runInVault(vault, () => fn(scope))
    scope.checkActive()
    return result
  })
  locks.set(ctx, run.then(() => {}, () => {}))
  return run
}

async function ensureToday(ctx) {
  const date = localDate(ctx.now())
  const job = await ctx.state.get(ctx.jobKey)
  const today = await readToday(ctx, date)
  // 当天已经有文章、或者当天已经有任务（在跑或失败了等用户点重试）就不再提交
  if (today.exists || job?.date === date) return
  // 昨天的任务还没写完（跨了零点）：放弃它，今天写今天的
  if (job?.id && job.status === 'running') await dropHomeJob(ctx, job.id)
  await submit(ctx, date, '')
  await advance(ctx)
}

async function regenerate(ctx, rawPrompt) {
  if (rawPrompt !== undefined && rawPrompt !== null && typeof rawPrompt !== 'string') {
    throw new HttpError(400, 'prompt_invalid', '提示词要是一句话')
  }
  if (!ctx.capabilities.home) throw new HttpError(503, 'home_disabled', '请先在设置里启用 Home')
  const prompt = oneLine(rawPrompt)
  if ([...prompt].length > PROMPT_MAX) throw new HttpError(400, 'prompt_invalid', `提示词最多 ${PROMPT_MAX} 个字`)
  return serialized(ctx, async scope => {
    const date = localDate(scope.now())
    const original = await readIfExists(scope, pathOf(date))
    const old = await scope.state.get(scope.jobKey)
    if (old?.id && old.status === 'running') await dropHomeJob(scope, old.id)
    await submit(scope, date, prompt, original?.version)
    await advance(scope)
    return snapshot(scope, true)
  })
}

async function readEntry(ctx, rawPath) {
  const path = typeof rawPath === 'string' ? rawPath.trim() : ''
  const name = path.startsWith(UNKNOWN_DIR + '/') ? path.slice(UNKNOWN_DIR.length + 1) : ''
  const m = DATE_FILE.exec(name)
  if (!m) throw new HttpError(400, 'path_invalid', '不是未知之境的文件')
  const note = await readIfExists(ctx, path)
  if (!note) throw new HttpError(404, 'not_found', '库里没有这一篇')
  return { path, date: m[1], essay: essayOf(note.content) }
}

// ---- 任务 ----

/** 向 home 提交一篇；home 连不上或拒绝时把失败记下来（页面显示原因和「重试」），不抛错。 */
async function submit(ctx, date, prompt, baseVersion = null) {
  const startedAt = ctx.now().toISOString()
  const base = { date, prompt, startedAt, baseVersion }
  try {
    const body = { avoid_titles: await recentTitles(ctx, date) }
    if (prompt) body.prompt = prompt
    ctx.checkActive()
    const created = await homeJson(ctx, 'POST', '/essays', { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } })
    await ctx.state.set(ctx.jobKey, { ...base, id: created.id, status: 'running' })
  } catch (e) {
    ctx.checkActive()
    await ctx.state.set(ctx.jobKey, { ...base, status: 'failed', ...failureOf(e) })
  }
}

/** 有在跑的任务就问一次 home；写好了落文件并删掉 home 上的记录，失败了记下原因。 */
async function advance(ctx) {
  const job = await ctx.state.get(ctx.jobKey)
  if (!job?.id || job.status !== 'running') return
  ctx.checkActive()
  let essay
  try {
    essay = await homeJson(ctx, 'GET', `/essays/${encodeURIComponent(job.id)}`)
  } catch (e) {
    ctx.checkActive()
    if (e.status === 404) {
      await ctx.state.set(ctx.jobKey, { ...job, status: 'failed', code: 'NOT_FOUND', error: '家里找不到这篇文章的任务了（可能被清理或家里的数据重置了），点重试重新写一篇' })
      return
    }
    // 家里暂时连不上、家里自己出错（5xx）、钥匙串一时读不出：任务还在家里跑，下次再问，不算失败
    if (e.code === 'home_unreachable' || e.status >= 500) return
    throw e
  }
  ctx.checkActive()
  if (essay.status === 'running') return
  if (essay.status === 'failed') {
    await ctx.state.set(ctx.jobKey, { ...job, status: 'failed', code: essay.error_code ?? 'ESSAY_FAILED', error: essay.error || '没写成' })
    await dropHomeJob(ctx, job.id)
    return
  }
  if (essay.status === 'succeeded' && essay.result) {
    await writeEssay(ctx, job, essay.result)
    await ctx.state.set(ctx.jobKey, null)
    await dropHomeJob(ctx, job.id)
  }
}

async function dropHomeJob(ctx, id) {
  ctx.checkActive()
  try {
    await homeFetch(ctx, 'DELETE', `/essays/${encodeURIComponent(id)}`)
  } catch {
    // 删不掉留给家里 7 天后清理
  }
}

function failureOf(e) {
  return { code: e?.code ?? 'error', error: e?.message ?? String(e) }
}

/** 当前状态：当天的文章和任务。 */
async function snapshot(ctx, entries) {
  const date = localDate(ctx.now())
  const today = await readToday(ctx, date)
  const job = ctx.capabilities.home && await ctx.state.get(ctx.jobKey)
  return {
    date,
    path: pathOf(date),
    exists: today.exists,
    essay: today.essay,
    ...(entries ? { entries: await listEntries(ctx) } : {}),
    job: job ? {
      status: job.status,
      date: job.date,
      prompt: job.prompt,
      startedAt: job.startedAt,
      ...(job.status === 'failed' ? { code: job.code, error: job.error } : {}),
    } : null,
  }
}

// ---- 文件 ----

function pathOf(date) {
  return `${UNKNOWN_DIR}/${date}.md`
}

async function readToday(ctx, date) {
  const note = await readIfExists(ctx, pathOf(date))
  return note ? { exists: true, essay: essayOf(note.content) } : { exists: false, essay: null }
}

/** 从文件读回 { title, prompt, generatedAt, content }；content 是整个文件（面板去掉 frontmatter 再渲染）。 */
function essayOf(content) {
  const { attributes, body } = parseFrontmatter(content)
  const heading = /^#\s+(.+?)\s*#*\s*$/m.exec(body)
  return {
    title: heading?.[1].trim() || String(attributes['标题'] || '').trim() || '（无标题）',
    prompt: typeof attributes['提示词'] === 'string' ? attributes['提示词'] : '',
    generatedAt: attributes['生成时间'] || null,
    content,
  }
}

/** 只允许替换提交时的原稿。生成期间的修改、删除或新建都保留，冲突时继续保留 Home 任务。 */
async function writeEssay(ctx, job, result) {
  const path = pathOf(job.date)
  const content = essayMarkdown({ date: job.date, prompt: job.prompt, generatedAt: ctx.now().toISOString(), result })
  if (job.baseVersion) {
    const saved = await saveNote(ctx, path, content, job.baseVersion)
    if (!saved.conflict) return
  } else {
    try {
      await createNote(ctx, path, content)
      return
    } catch (e) {
      if (e.code !== 'file_exists') throw e
    }
  }
  throw new HttpError(409, 'unknown_conflict', '生成期间本地文章已变化，未覆盖原稿。Home 任务已保留')
}

/** 拼文件：frontmatter + `# 标题` + 正文（[n] 原样保留）+ `## 参考文献`。 */
export function essayMarkdown({ date, prompt, generatedAt, result }) {
  const title = oneLine(result.title) || '（无标题）'
  const lines = [
    '---',
    `日期: ${date}`,
    `类型: ${UNKNOWN_TYPE}`,
    `标题: ${yamlString(title)}`,
    prompt ? `提示词: ${yamlString(prompt)}` : '提示词:',
    `生成时间: ${generatedAt}`,
    '---',
    '',
    `# ${title}`,
    '',
    String(result.markdown ?? '').replace(/\r\n?/g, '\n').trim(),
    '',
    '## 参考文献',
    '',
  ]
  const refs = [...(result.references ?? [])].sort((a, b) => a.n - b.n)
  for (const ref of refs) lines.push(referenceLine(ref), '')
  return lines.join('\n')
}

/** `[n] 作者. 标题. 站点, 发布日期. <链接>（访问于 YYYY-MM-DD）`，没有的字段省略。 */
export function referenceLine(ref) {
  const parts = []
  const author = oneLine(ref.author)
  if (author) parts.push(`${author}.`)
  const title = oneLine(ref.title)
  if (title) parts.push(`${title}.`)
  const site = oneLine(ref.site)
  const published = dateOnly(ref.published_at)
  const where = [site, published].filter(Boolean).join(', ')
  if (where) parts.push(`${where}.`)
  parts.push(`<${String(ref.url ?? '').trim()}>`)
  const accessed = dateOnly(ref.accessed_at)
  return `[${ref.n}] ${parts.join(' ')}${accessed ? `（访问于 ${accessed}）` : ''}`
}

/** 往期列表：按日期倒序。 */
async function listEntries(ctx) {
  const listing = await listFolder(ctx, UNKNOWN_DIR)
  if (!listing.exists) return []
  const files = listing.entries.filter(entry => entry.kind === 'file' && DATE_FILE.test(entry.name))
  const out = []
  for (const file of files) {
    const note = await readIfExists(ctx, file.path)
    if (!note) continue
    out.push({ path: file.path, date: DATE_FILE.exec(file.name)[1], title: essayOf(note.content).title })
  }
  return out.sort((a, b) => b.date.localeCompare(a.date))
}

/** 最近 60 天（不含今天以后）的标题，交给 Brew 避开。 */
async function recentTitles(ctx, date) {
  const since = new Date(`${date}T00:00:00`)
  since.setDate(since.getDate() - AVOID_DAYS)
  const cutoff = localDate(since)
  const titles = (await listEntries(ctx))
    .filter(entry => entry.date >= cutoff && entry.date <= date)
    .map(entry => entry.title)
    .filter(title => title && title !== '（无标题）')
  return [...new Set(titles)].slice(0, AVOID_MAX)
}

// ---- 小工具 ----

async function readIfExists(ctx, path) {
  try {
    return await readNote(ctx, path)
  } catch (e) {
    if (e.code === 'not_found') return null
    throw e
  }
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

function dateOnly(value) {
  const text = oneLine(value)
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(text)
  return m ? m[1] : text
}

/** 有 YAML 特殊字符时加双引号（parseFrontmatter 只去掉外层引号，所以把内部的 " 换成中文引号）。 */
function yamlString(value) {
  const text = oneLine(value)
  if (!/[:#"'\[\]{},&*!|>%@`]/.test(text) && !/^[-?\s]/.test(text)) return text
  return `"${text.replace(/"/g, '”')}"`
}
