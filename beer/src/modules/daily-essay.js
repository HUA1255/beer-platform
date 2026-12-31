// 未知之境的生成。本页一步提交，成稿写回提交当天的 `内容库/未知之境/<日期>.md`。
// 「每天自动写一篇」默认关闭。打开后每天首次打开面板时提交一次，关闭后不再提交。
import { join } from 'node:path'
import { withProfileLock } from '../directory-lock.js'
import { HttpError } from '../http/router.js'
import { localDate } from '../dates.js'
import { essayBody, plainLine } from '../managed-notes.js'
import { essayOperation, readReferences, checkCitations } from '../managed-essay.js'
import { createNote, parseFrontmatter, readNote, saveNote } from './library.js'
import { publicRun, queryTranscription, saveRecord, transcriptionRecords } from './managed-transcriptions.js'
import { resolveVault, runInVault } from './vault.js'

export const UNKNOWN_DIR = '内容库/未知之境'
export const pathOf = date => UNKNOWN_DIR + '/' + date + '.md'
const setting = 'unknown-daily'
const maxEssay = 1024 * 1024
const ended = ['failed', 'cancelled', 'rejected', 'unsent']
const active = row => !row.received && !ended.includes(row.status) && !(row.status === 'waiting' && row.cancelRequestedAt)

export async function readIfExists(ctx, path) {
  try {
    return await readNote(ctx, path)
  } catch (error) {
    if (error.code === 'not_found') return null
    throw error
  }
}

const essays = async ctx => (await transcriptionRecords(ctx, true)).filter(row => row.operation === essayOperation && row.essay)

/** 这一天最近一次从未知之境提交的任务。 */
export async function runOf(ctx, date) {
  if (!ctx.state.getSync('vault')?.path) return null
  const row = (await essays(ctx)).find(item => item.essay.date === date)
  return row ? { ...publicRun(row), prompt: row.prompt, auto: row.essay.auto, received: row.received, active: active(row) } : null
}

/** 开关只对当时的资料库和 Home 连接有效。 */
async function grantOf(ctx) {
  const saved = await ctx.state.get(setting)
  const link = await ctx.state.get('managed')
  return saved?.enabled && link && saved.vault === await resolveVault(ctx) && saved.selectionId === (await ctx.state.get('vault')).selectionId &&
    saved.generation === link.generation && saved.homeId === link.homeId ? saved : undefined
}

export async function dailyState(ctx) {
  if (!ctx.state.getSync('vault')?.path) return { enabled: false }
  return { enabled: !!await grantOf(ctx) }
}

export function registerDailyEssay(router, ctx, { submitEssay, snapshot }) {
  const locked = action => withProfileLock(join(ctx.config.root, 'unknown-write-lock'), action, () => {
    throw new HttpError(409, 'unknown_busy', '正在提交今天的文章，请稍后查看')
  })
  const requireOffer = target => {
    const offer = ctx.services.catalog.get('essay')
    if (!offer?.delivery_targets.includes(target)) {
      throw new HttpError(409, 'essay_unavailable', '托管 Home 未开通研究短文，请到设置里检查内容服务')
    }
  }

  async function write({ prompt, target, replace, auto, guard }) {
    const date = localDate(ctx.now())
    const today = await readIfExists(ctx, pathOf(date))
    const rows = (await essays(ctx)).filter(row => row.essay.date === date)
    if (rows.some(active)) throw new HttpError(409, 'unknown_busy', '今天的文章正在生成')
    if (auto && (today || rows.some(row => row.status !== 'unsent'))) return
    if (today && !replace) throw new HttpError(409, 'unknown_exists', '今天已经有一篇，确认后才能重写')
    requireOffer(target)
    return submitEssay({ prompt, target, guard, record: { prompt, essay: { date, version: today?.version ?? null, auto: !!auto } } })
  }

  router.post('/unknown/write', async req => {
    const { prompt = '', target, replace } = await req.json() ?? {}
    await ctx.services.catalog.refresh()
    await locked(() => write({ prompt, target, replace: replace === true }))
    return snapshot()
  })
  router.put('/unknown/daily', async req => {
    const { enabled, target } = await req.json() ?? {}
    if (enabled === false) {
      await ctx.state.set(setting, { enabled: false }, { flush: true })
      return snapshot()
    }
    if (enabled !== true) throw new HttpError(400, 'unknown_daily', '请选择打开或关闭每日自动写')
    await ctx.services.catalog.refresh()
    requireOffer(target)
    const { generation, homeId } = await ctx.services.managed.binding()
    const vault = await resolveVault(ctx)
    const { selectionId } = await ctx.state.get('vault')
    await ctx.state.set(setting, { enabled: true, target, vault, selectionId, generation, homeId }, { flush: true })
    return snapshot()
  })
  // 面板打开或跨天后重新聚焦时调用。没有打开开关时不访问 Home。
  router.post('/unknown/daily/run', async () => {
    const grant = await grantOf(ctx)
    if (!grant) return { submitted: false }
    const date = localDate(ctx.now())
    const today = await runOf(ctx, date)
    if ((today && today.status !== 'unsent') || await readIfExists(ctx, pathOf(date))) return { submitted: false }
    return locked(async () => {
      await ctx.services.catalog.refresh()
      const offer = ctx.services.catalog.get('essay')
      if (!offer?.delivery_targets.includes(grant.target)) return { submitted: false }
      // 真正发出前再看一次开关，刚关闭的不提交。
      const guard = async () => {
        if (!await grantOf(ctx)) throw new HttpError(409, 'unknown_stopped', '每日自动写已关闭')
      }
      const run = await write({ prompt: '', target: grant.target, auto: true, guard })
      return { submitted: !!run }
    })
  })
  router.post('/unknown/refresh', async () => {
    await runEssays(ctx)
    return snapshot()
  })
}

/** 把成稿写到提交那天的文件。期间文件被改过或另有文章时返回 undefined，由调用方存进素材。 */
export async function placeEssay(ctx, row, manifest, readPart, conflict, beforePublish) {
  const part = role => manifest.artifacts.find(a => a.role === role)
  if (part('essay.md').bytes > maxEssay) return
  const { title, references } = await readReferences(readPart(part('references.json')), conflict)
  const chunks = []
  for await (const chunk of checkCitations(readPart(part('essay.md')), references.length, conflict)) chunks.push(chunk)
  let text
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } catch { conflict() }
  const { date, version } = row.essay
  const path = pathOf(date)
  const local = { path, missing: [], operation: essayOperation }
  const essay = { title, date }
  const heading = plainLine(title)
  const content = ['---', '日期: ' + date, '类型: 未知之境', '标题: ' + JSON.stringify(heading), '提示词: ' + JSON.stringify(plainLine(row.prompt)),
    '生成时间: ' + ctx.now().toISOString(), '运行编号: ' + manifest.run_id, '---', '', '# ' + heading, '', essayBody(text, references), ''].join('\n')
  await beforePublish()
  const current = await readIfExists(ctx, path)
  // 写完还没登记就退出时，再来一次不重复写。
  if (current && String(parseFrontmatter(current.content).attributes['运行编号']) === manifest.run_id) return { local, essay }
  if ((current?.version ?? null) !== version) return
  try {
    if (current) await saveNote(ctx, path, content, version)
    else await createNote(ctx, path, content)
  } catch (error) {
    if (['file_exists', 'edit_conflict'].includes(error.code)) return
    throw error
  }
  return { local, essay }
}

async function advance(ctx, row) {
  if (row.status === 'failed' && !['read_interrupted', 'node_unverified'].includes(row.reason)) return
  if (row.status !== 'succeeded') {
    if ((await queryTranscription(ctx, row.id, essayOperation)).status !== 'succeeded') return
    row = await ctx.state.get('essay-' + row.id)
  }
  const { deliveries } = ctx.services
  const { scope, deliveries: items } = await deliveries.list(row.target)
  const item = items.find(i => i.run_id === row.runId)
  if (!item) return
  let { local } = item
  if (local?.status !== 'acknowledged') {
    local = await deliveries.receive(scope, item)
  }
  if (local.status === 'acknowledged') await saveRecord(ctx, row, { ...row, received: local.path })
}

const running = new WeakMap()
/** 推进所有未写回的文章。用户已要求写进未知之境，不另等领取。 */
export function runEssays(ctx) {
  const next = (running.get(ctx) ?? Promise.resolve()).then(async () => {
    if (!ctx.state.getSync('vault')?.path) return
    for (const row of await essays(ctx)) {
      if (row.received || ['cancelled', 'rejected', 'unsent'].includes(row.status)) continue
      await runInVault(row.vault, () => advance(ctx, row)).catch(error => {
        if (!(error instanceof HttpError)) console.error('[beer] 未知之境未完成，稍后重试')
      })
    }
  }).catch(() => {})
  running.set(ctx, next)
  return next
}
