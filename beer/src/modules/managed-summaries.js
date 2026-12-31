// 独立摘要。提交时勾选的摘要等原素材入库后自动开始，也可以对已有素材重新生成。
// 摘要写回原素材，手改过的内容不覆盖。任何一步失败都不影响已入库的正文和文字稿。
import { randomBytes, randomUUID } from 'node:crypto'
import { constants, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { HttpError } from '../http/router.js'
import { summaryKey, wantSummary } from '../managed-submission.js'
import { maxMaterial, summaryOperation, summaryTypes, withSummary } from '../managed-summary.js'
import { locate, parseFrontmatter, readNote, saveNote } from './library.js'
import { receivedEntry } from './managed-deliveries.js'
import { publicRun, queryTranscription, retryManagedRun, saveRecord, submitSummary } from './managed-transcriptions.js'
import { MATERIALS_FOLDER } from './materials.js'
import { resolveVault, runInVault } from './vault.js'

const root = '/managed/summaries'
const baseline = '.beer-summary-v2.txt'

export function summaryOffer(ctx, target) {
  const offer = ctx.services.catalog.get('summary')
  if (!offer?.delivery_targets.includes(target)) {
    throw new HttpError(409, 'summary_unavailable', '托管 Home 未开通摘要，请取消勾选，或到设置里检查内容服务')
  }
  return offer
}

async function records(ctx) {
  const binding = await ctx.state.get('managed')
  if (!binding || !(await ctx.state.get('vault'))?.path) return []
  const vault = await resolveVault(ctx)
  const rows = []
  for (const file of await readdir(ctx.config.root)) {
    if (!/^summary-[a-f0-9-]{36}\.json$/.test(file)) continue
    const row = await ctx.state.get(file.slice(0, -5))
    if (row?.vault === vault && ['base', 'homeId', 'deviceId', 'generation'].every(k => row.binding?.[k] === binding[k])) rows.push(row)
  }
  return rows.sort((a, b) => b.created - a.created)
}

export async function summaryRows(ctx) {
  return (await records(ctx)).map(row => {
    const { origin, path, type, title, held, received } = row
    return { ...publicRun(row), origin, path, type, title, held, received }
  })
}

export async function readFileIn(ctx, folder, name, limit = maxMaterial) {
  let file
  try {
    file = await open(await locate(ctx, folder + '/' + name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > limit) throw new HttpError(413, 'summary_too_large', '内容太长，无法生成摘要')
    return await file.readFile('utf8')
  } finally {
    await file.close()
  }
}

/** 用库里的当前内容，手改过的文字稿也算数。 */
async function materialOf(ctx, folder) {
  const { content } = await readNote(ctx, folder + '/index.md')
  const { attributes, body } = parseFrontmatter(content)
  const materials = []
  for (const [name, kind] of [['article.md', 'text'], ['transcript.md', 'transcript'], ['ocr.txt', 'ocr']]) {
    const text = (await readFileIn(ctx, folder, name))?.replace(/!\[\]\(image-[^)]*\)/g, '')
    if (text?.trim()) materials.push({ kind, content: text })
  }
  if (!materials.length) {
    const text = body.replace(/<!-- beer-summary -->[\s\S]*?<!-- \/beer-summary -->/, '').trim()
    if (!text.replace(/^#.*$/gm, '').trim()) throw new HttpError(400, 'summary_empty', '这条素材没有可以总结的文字')
    materials.push({ kind: 'text', content: text })
  }
  const word = value => typeof value === 'string' ? value.slice(0, 500) : ''
  const json = JSON.stringify({ materials, background: { title: word(attributes['标题']), author: word(attributes['作者']) } })
  if (Buffer.byteLength(json) > maxMaterial) throw new HttpError(413, 'summary_too_large', '内容太长，无法生成摘要')
  return Buffer.from(json)
}

async function originEntry(ctx, { origin, binding }) {
  for (const key of ['link-run-', 'transcription-']) {
    const row = await ctx.state.get(key + origin)
    if (row?.runId) return receivedEntry(ctx, binding, row.runId)
  }
}

async function begin(ctx, row) {
  const offer = ctx.services.catalog.get('summary')
  if (!offer?.delivery_targets.includes(row.target)) return
  const folder = row.path ?? await originEntry(ctx, row)
  if (!folder) return
  const hold = held => saveRecord(ctx, row, { ...row, path: folder, status: 'held', held })
  let bytes
  try {
    bytes = await materialOf(ctx, folder)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    return hold(error.code)
  }
  await submitSummary(ctx, offer, { ...row, path: folder, destination: offer.destination }, row, bytes)
}

async function advance(ctx, row) {
  if (row.received || ['held', 'rejected', 'cancelled'].includes(row.status)) return
  // 建单前中断时没有产生任务，从头再来。
  if (['upload_unknown', 'archive_unavailable', 'uploaded', 'expired', 'unsent'].includes(row.status)) {
    const { fileId, receiving, ...rest } = row
    row = await saveRecord(ctx, row, { ...rest, id: row.id, uploadId: randomUUID(), status: 'wanted' })
  }
  if (row.status === 'wanted') return begin(ctx, row)
  if (row.status === 'failed' && !['read_interrupted', 'node_unverified'].includes(row.reason)) return
  if (row.status !== 'succeeded') await queryTranscription(ctx, row.id, summaryOperation)
  row = await ctx.state.get(summaryKey(row.id))
  if (row.status !== 'succeeded') return
  // 用户已要求把摘要写进这条素材，不另等领取。
  const { deliveries } = ctx.services
  const { scope, deliveries: items } = await deliveries.list(row.target)
  const item = items.find(i => i.run_id === row.runId)
  if (!item) return
  if (item.local?.status !== 'acknowledged') {
    const local = await deliveries.receive(scope, item)
    if (local.status !== 'acknowledged') return
  }
  await saveRecord(ctx, row, { ...row, received: true })
}

const running = new WeakMap()
/** 推进所有未完成的摘要。同一时刻只跑一轮，期间新增的在下一轮处理。 */
export function runSummaries(ctx) {
  const next = (running.get(ctx) ?? Promise.resolve()).then(async () => {
    const rows = (await records(ctx)).filter(r => !r.received && !['held', 'rejected', 'cancelled'].includes(r.status))
    if (!rows.length) return
    await ctx.services.catalog.refresh()
    for (const row of rows) {
      await runInVault(row.vault, () => advance(ctx, row)).catch(error => {
        if (!(error instanceof HttpError)) console.error('[beer] 摘要未完成，稍后重试')
      })
    }
  }).catch(() => {})
  running.set(ctx, next)
  return next
}

async function writeFileIn(ctx, folder, name, text) {
  const path = await locate(ctx, folder + '/' + name)
  const temp = path + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await writeFile(temp, text, { flag: 'wx', flush: true })
    await rename(temp, path)
  } finally {
    await rm(temp, { force: true })
  }
}

/** 把摘要写进原素材。原素材已不在时返回 undefined，由调用方另建一条。 */
export async function mergeSummary(ctx, runId, readText, beforePublish) {
  const row = (await records(ctx)).find(r => r.runId === runId)
  if (!row?.path) return
  let note
  try {
    note = await readNote(ctx, row.path + '/index.md')
  } catch (error) {
    if (error.code === 'not_found') return
    throw error
  }
  const text = await readText()
  const previous = await readFileIn(ctx, row.path, baseline)
  const current = await readFileIn(ctx, row.path, 'summary.md')
  const local = { path: row.path + '/index.md', missing: [], operation: summaryOperation }
  await beforePublish()
  if (current !== undefined && current !== previous && current !== text) {
    const kept = 'summary-' + runId.slice(0, 8) + '.md'
    await writeFileIn(ctx, row.path, kept, text)
    return { ...local, kept }
  }
  await writeFileIn(ctx, row.path, 'summary.md', text)
  const next = withSummary(note.content, text, previous)
  if (next !== undefined) await saveNote(ctx, note.path ?? row.path + '/index.md', next, note.version)
  await writeFileIn(ctx, row.path, baseline, text)
  return local
}

/** 对已有素材生成或重做摘要。 */
export async function summarize(ctx, { path, type = null, target }) {
  const folder = typeof path === 'string' ? path.replace(/\/index\.md$/, '') : ''
  const name = folder.slice(MATERIALS_FOLDER.length + 1)
  if (!folder.startsWith(MATERIALS_FOLDER + '/') || !name || name.includes('/') || (type !== null && !summaryTypes.includes(type))) {
    throw new HttpError(400, 'summary_invalid', '请选择一条素材和摘要类型')
  }
  const vault = await resolveVault(ctx)
  await ctx.services.catalog.refresh()
  const offers = ctx.services.catalog.get('summary')?.delivery_targets
  const offer = summaryOffer(ctx, target ?? offers?.[0])
  await materialOf(ctx, folder)
  const active = (await records(ctx)).find(r => r.path === folder && !r.received &&
    !['held', 'rejected', 'cancelled', 'failed', 'waiting'].includes(r.status))
  if (active) throw new HttpError(409, 'summary_busy', '这条素材正在生成摘要')
  const { attributes } = parseFrontmatter((await readNote(ctx, folder + '/index.md')).content)
  const { id } = await wantSummary(ctx, { path: folder, target: target ?? offers[0], type, destination: offer.destination,
    binding: await ctx.services.managed.binding(), vault, title: attributes['标题'] || name })
  await runSummaries(ctx)
  return (await summaryRows(ctx)).find(r => r.id === id)
}

export function registerSummaries(router, ctx) {
  router.post(root, async req => summarize(ctx, await req.json() ?? {}))
  router.post(root + '/:id/retry', async req =>
    retryManagedRun(ctx, req.params.id, (await req.json())?.attempt, summaryOperation))
  router.post(root + '/:id/recheck', req => queryTranscription(ctx, req.params.id, summaryOperation, { recheck: true }))
  router.get(root + '/:id', req => queryTranscription(ctx, req.params.id, summaryOperation))
}
