// 读取本地未知之境。生成和写回见 daily-essay.js。
import { HttpError } from '../http/router.js'
import { listFolder, parseFrontmatter } from './library.js'
import { registerEssays, submitEssay } from './managed-essays.js'
import { dailyState, pathOf, readIfExists, registerDailyEssay, runOf, UNKNOWN_DIR } from './daily-essay.js'
import { localDate } from '../dates.js'

export const UNKNOWN_TYPE = '未知之境'
const AVOID_DAYS = 60
const AVOID_MAX = 100
const DATE_FILE = /^(\d{4}-\d{2}-\d{2})\.md$/

export function register(router, ctx) {
  registerEssays(router, ctx)
  const page = async () => ({ ...await snapshot(ctx, true), daily: await dailyState(ctx) })
  router.get('/unknown', page)
  registerDailyEssay(router, ctx, { snapshot: page, submitEssay: options => submitEssay(ctx, recentTitles, options) })
  router.get('/unknown/entry', async req => readEntry(ctx, req.query.get('path')))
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

export async function snapshot(ctx, entries = false) {
  const date = localDate(ctx.now())
  const today = await readToday(ctx, date)
  return {
    date,
    path: pathOf(date),
    exists: today.exists,
    essay: today.essay,
    run: await runOf(ctx, date),
    ...(entries ? { entries: await listEntries(ctx) } : {}),
  }
}

// ---- 文件 ----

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
async function recentTitles(ctx, date, managed = []) {
  const since = new Date(`${date}T00:00:00`)
  since.setDate(since.getDate() - AVOID_DAYS)
  const cutoff = localDate(since)
  const titles = [...managed, ...await listEntries(ctx)]
    .sort((a, b) => b.date.localeCompare(a.date))
    .filter(entry => entry.date >= cutoff && entry.date <= date)
    .map(entry => entry.title)
    .filter(title => title && title !== '（无标题）')
  return [...new Set(titles)].slice(0, AVOID_MAX)
}
