import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { withProfileLock } from '../directory-lock.js'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as equal } from 'node:util'
import { stageBeforeSend, validRunControl, wantSummary } from '../managed-submission.js'
import { BusinessResponseError } from '../managed-home.js'
import { mixedProgress } from '../managed-mixed.js'
import { articlePage, linksOf, matchPlatform, videoPage } from '../link-platforms.js'
import { isVideo } from '../managed-video.js'
import { summaryTypes } from '../managed-summary.js'
import { HttpError } from '../http/router.js'
import { summaryOffer } from './managed-summaries.js'
import { resolveVault } from './vault.js'

const root = '/managed/links'
const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
function changed() {
  throw new HttpError(409, 'link_changed', '链接、资料库或 Home 连接已变化，请刷新后重试')
}

const offerNames = { 'link.organize': 'mixed', 'article.save': 'article', 'video.transcribe': 'video' }
function linkOffer(ctx, operation) {
  if (!Object.hasOwn(offerNames, operation)) changed()
  return ctx.services.catalog.get(offerNames[operation])
}

const pageOf = url => articlePage(url) ?? videoPage(url)
const videoOnly = operation => operation === 'video.transcribe'

/** 按网址选操作。用户不必区分图文和视频，不能处理的写明原因。 */
function route(ctx, url, { target, readImages, preferSubtitles }) {
  const site = matchPlatform(url)
  const item = { url, name: site?.name }
  if (!site) return { ...item, reason: '暂不支持这个网站' }
  const page = pageOf(url)
  if (!page) return { ...item, reason: '请换成单篇内容的链接' }
  const { catalog } = ctx.services
  const names = videoPage(url) ? ['video'] : readImages && catalog.get('article')?.model ? ['article'] : ['mixed', 'article']
  const offer = names.map(name => catalog.get(name)).find(o => o?.platforms.includes(page.platform))
  if (!offer) return { ...item, reason: '托管 Home 尚未开通' + site.name }
  if (target !== undefined && !offer.delivery_targets.includes(target)) return { ...item, reason: '未获准交付到「' + target + '」' }
  const blocked = offer.unavailable?.[page.platform]
  if (blocked === 'subtitles_only' && !preferSubtitles) {
    return { ...item, reason: '目前只能取平台字幕，请勾选「优先用平台字幕」' }
  }
  if (blocked && blocked !== 'subtitles_only') return { ...item, reason: 'Home 暂时处理不了' + site.name }
  const images = readImages && offer.id === 'article.save'
  const options = videoOnly(offer.id) ? { prefer_subtitles: preferSubtitles } : images ? { read_images: true } : {}
  const intent = { operation: offer.id, major: 1, offer_revision: offer.offer_revision, delivery_target: target,
    input: { kind: 'link.url', url }, options }
  if (Buffer.byteLength(JSON.stringify({ ...intent, plan_id: '0'.repeat(32), request_id: randomUUID() })) > 4096) {
    return { ...item, reason: '链接太长' }
  }
  const disclosures = offer.disclosures.filter(d => d.material !== 'images' || images)
  return { ...item, operation: offer.id, offer, intent, disclosures }
}

const maxLinks = 64
function options(input) {
  const { text, target, readImages = false, preferSubtitles = false, summary = false } = input ?? {}
  if (typeof text !== 'string' || typeof readImages !== 'boolean' || typeof preferSubtitles !== 'boolean' ||
      !(summary === false || summary === 'auto' || summaryTypes.includes(summary))) changed()
  const { urls, duplicates } = linksOf(text)
  if (urls.length > maxLinks) throw new HttpError(400, 'link_limit', '一次最多提交 ' + maxLinks + ' 条链接')
  return { urls, duplicates, target, readImages, preferSubtitles, summary }
}

/** 边输入边识别，不访问 Home。 */
function inspect(ctx, input) {
  const { urls, duplicates, ...rest } = options(input)
  return { duplicates, items: urls.map(url => {
    const { name, operation, reason, disclosures } = route(ctx, url, rest)
    return { url, name, operation, reason, uses: disclosures?.map(d => d.destination) }
  }) }
}

async function check(ctx, batch, offer) {
  if (batch.vault !== await resolveVault(ctx) || batch.selectionId !== (await ctx.state.get('vault'))?.selectionId ||
      (offer && offer !== linkOffer(ctx, offer.id))) changed()
}

async function prepare(ctx, input) {
  const { urls, duplicates, ...rest } = options(input)
  const { managed, catalog } = ctx.services
  const vault = await resolveVault(ctx)
  const selectionId = (await ctx.state.get('vault'))?.selectionId
  await catalog.refresh()
  const items = urls.map(url => route(ctx, url, rest))
  const ready = items.filter(item => item.offer)
  const skipped = items.filter(item => !item.offer)
  if (!ready.length) {
    throw new HttpError(400, 'link_invalid', skipped.map(item => item.url + ' ' + item.reason).join('\n') || '没有找到可以处理的链接')
  }
  const summary = rest.summary === false ? undefined : { type: rest.summary === 'auto' ? null : rest.summary,
    destination: summaryOffer(ctx, rest.target).destination }
  const binding = await managed.binding()
  return { id: randomUUID(), binding, vault, selectionId, items: ready, skipped, duplicates, target: rest.target, summary }
}

/** 面板和对话都直接提交，之后在任务中心看进度。 */
export async function submitLinks(ctx, input) {
  const batch = await prepare(ctx, input)
  return withProfileLock(join(ctx.config.root, 'link-submit-lock'), () => submit(ctx, batch), () => {
    throw new HttpError(409, 'link_busy', '正在提交另一批链接，请稍后再试')
  })
}

const reasons = new Set(['submission_unknown', 'approval_required', 'node_unverified', 'remote_cancel_unavailable',
  'images_unread', 'unsupported_kind', 'collection_expired', 'read_interrupted', 'insufficient_storage',
  'storage_unavailable', 'checking_source', 'site_restricted', 'media_expired', 'no_article', 'no_video',
  'resolve_failed', 'transcription_failed', 'probe_interrupted', 'no_speech', 'resolve_interrupted', 'link_rejected',
  'video_unavailable', 'login_required', 'subtitles_unavailable', 'site_failed', 'download_failed', 'node_tool_missing',
  'no_audio', 'file_too_large', 'result_invalid', 'destination_changed'])
const reasonOf = reason => reasons.has(reason) ? reason : null

function progress(record, body) {
  function invalid() {
    throw new HttpError(502, 'managed_invalid', 'Home 返回的任务进度无法识别，稍后会自动再查')
  }
  const mixed = record.operation === 'link.organize'
  if (!validId(body?.run_id) || body.status_url !== '/v1/runs/' + body.run_id ||
      (record.runId && body.run_id !== record.runId) ||
      (videoOnly(record.operation) && body.step !== 'transcription') ||
      (record.operation === 'article.save' && (!['resolve', 'collect', 'images', 'read_images'].includes(body.step) ||
        (body.step === 'read_images' && !record.readImages) ||
        (body.status === 'succeeded' && !['images', 'read_images'].includes(body.step)))) ||
      !Number.isSafeInteger(body.attempt) || body.attempt < (record.attempt ?? 1) ||
      typeof body.retryable !== 'boolean' || !validRunControl(record, body) ||
      !['queued', 'running', 'waiting', 'failed', 'cancelled', 'succeeded'].includes(body.status)) invalid()
  const branches = mixed ? mixedProgress(body, record.branches, reasonOf, invalid) : undefined
  if (record.retryPending && body.attempt === record.attempt && body.status === 'failed') return record
  return { ...record, retryPending: false, runId: body.run_id, status: body.status, step: body.step, attempt: body.attempt,
    ...(body.cancel_requested_at !== undefined ? { cancelRequestedAt: body.cancel_requested_at } : {}),
    retryable: body.status === 'failed' && body.retryable, reason: reasonOf(body.reason), ...(mixed ? { branches } : {}),
    pollAfter: Number.isSafeInteger(body.poll_after_seconds) ? Math.max(3, body.poll_after_seconds) : 3 }
}

function view({ id, created, operation, batchId, index, url, refusal, target, runId, status, reason, step, attempt, retryable, branches, pollAfter, cancelRequestedAt, readImages, preferSubtitles }) {
  return { id, created, operation, batchId, index, url, name: matchPlatform(url)?.name, refusal, target, runId, status, reason, step, attempt, retryable, branches, pollAfter, cancelRequestedAt,
    readImages, preferSubtitles }
}

async function records(ctx, binding) {
  const rows = []
  if (!binding) return rows
  for (const file of await readdir(ctx.config.root)) {
    if (!/^link-run-[a-f0-9-]{36}\.json$/.test(file)) continue
    const row = await ctx.state.get(file.slice(0, -5))
    if (row?.vault && ['base', 'homeId', 'deviceId', 'generation'].every(k => row.binding?.[k] === binding[k])) rows.push(row)
  }
  return rows
}

export async function linkRows(ctx) {
  const vault = (await ctx.state.get('vault'))?.path && await resolveVault(ctx)
  if (!vault) return []
  const all = await records(ctx, await ctx.state.get('managed'))
  return all.filter(row => row.vault === vault).sort((a, b) => b.created - a.created || a.index - b.index).map(view)
}

// 同一请求只从自己读到的旧状态更新，迟到的建单回执不得覆盖并发核对结果。
function save(ctx, previous, next) {
  const key = 'link-run-' + next.id
  return withProfileLock(join(ctx.config.root, key + '-lock'), async () => {
    const stored = await ctx.state.get(key)
    if (!equal(stored, previous)) return stored ?? changed()
    if (!equal(previous, next)) await ctx.state.set(key, next, { flush: true })
    return next
  }, changed)
}

async function currentBinding(ctx, row) {
  const binding = await ctx.services.managed.binding()
  if (!binding.targets.includes(row.target) ||
      !['base', 'homeId', 'deviceId', 'generation'].every(k => binding[k] === row.binding[k])) changed()
  return binding
}

const resendAfter = 30_000

/** Home 没有收到时，用原请求号重新提交。resend 为 false 时只查询。 */
async function lookup(ctx, row, binding, { recheck = false, resend = true } = {}) {
  binding ??= await currentBinding(ctx, row)
  if (!row.runId && row.status !== 'submission_unknown') return row
  const path = row.runId ? '/v1/runs/' + row.runId : '/v1/runs?request_id=' + row.id
  const result = await ctx.services.managed.request(binding, path)
  if (result.status !== 200) changed()
  const runs = row.runId ? [result.body] : result.body?.runs
  if (!Array.isArray(runs) || runs.length > 1) return row
  if (!runs.length) {
    return resend && ctx.now().getTime() - (row.sentAt ?? row.created) >= resendAfter ? sendAgain(ctx, row, binding) : row
  }
  let next = progress(row, runs[0])
  if (recheck && (next.status === 'waiting' || next.reason === 'read_interrupted')) {
    const response = await ctx.services.managed.request(binding, '/v1/runs/' + next.runId + '/recheck', { method: 'POST' })
    if (response.status !== 202) changed()
    next = progress(next, response.body)
  }
  return save(ctx, row, next)
}

async function sendAgain(ctx, row, binding) {
  return withProfileLock(join(ctx.config.root, 'link-submit-lock'), async () => {
    await ctx.services.catalog.refresh()
    const item = route(ctx, row.url, { target: row.target, readImages: row.readImages, preferSubtitles: !!row.preferSubtitles })
    if (item.operation !== row.operation) return save(ctx, row, { ...row, status: 'unsent' })
    const selectionId = (await ctx.state.get('vault'))?.selectionId
    return send(ctx, row, item, binding, () => check(ctx, { vault: row.vault, selectionId }, item.offer))
  }, () => row)
}

/** 试算、确认、提交一条链接。同一请求号在 Home 只受理一次，重复发送不会多做。 */
async function send(ctx, row, { intent, offer }, binding, guard) {
  const { managed } = ctx.services
  const refuse = async ({ code }) => {
    if (code !== 'REQUEST_CONFLICT') row = await save(ctx, row, { ...row, status: 'rejected', refusal: code })
  }
  const outputs = { 'link.organize': ['source.json'], 'article.save': ['article.md'], 'video.transcribe': ['source.json', 'transcript.md'] }
  const { status, body, code } = await managed.request(binding, '/v1/plans', { method: 'POST', json: intent, guard })
  if (status !== 200) return refuse({ code }).then(() => row)
  if (!validId(body?.plan_id) || typeof body.plan_digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.plan_digest) ||
      !equal(body, { ...intent, plan_id: body.plan_id, plan_digest: body.plan_digest, disclosures: body.disclosures,
        retention: 'until_manual_removal', expires_in_seconds: 300, outputs: outputs[intent.operation] })) {
    return refuse({ code: 'PLAN_MISMATCH' }).then(() => row)
  }
  const { plan_id, plan_digest } = body
  const confirm = await managed.request(binding, '/v1/plans/' + plan_id + '/confirm', {
    method: 'POST', json: { approved: true, plan_digest }, guard,
  })
  if (confirm.status !== 200 || confirm.body?.state !== 'confirmed') return refuse(confirm).then(() => row)
  try {
    const response = await managed.request(binding, '/v1/runs', {
      method: 'POST', json: { ...intent, plan_id, request_id: row.id },
      guard: async () => {
        await guard()
        const sending = { ...row, status: 'submission_unknown', sentAt: ctx.now().getTime(),
          destination: offer.destination, model: row.readImages ? offer.model : null }
        row = await stageBeforeSend(ctx, save, row, sending, guard, changed)
      },
    })
    if (response.status === 202) return save(ctx, row, progress(row, response.body))
    if ([400, 401, 403, 404, 409, 413, 422, 429].includes(response.status)) await refuse(response)
  } catch (error) {
    // 已经发出但没有回执，之后查询时自动确认或重发。
    if (!(error instanceof HttpError)) throw error
  }
  return row
}

async function current(ctx, id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) changed()
  const row = await ctx.state.get('link-run-' + id)
  if (row?.id !== id || row.vault !== await resolveVault(ctx) || !row.binding.targets.includes(row.target)) changed()
  return row
}

async function submit(ctx, batch) {
  const { binding, vault, summary } = batch
  const { catalog } = ctx.services
  for (const { offer } of batch.items) await check(ctx, batch, offer)
  // 只拦确实还在排队或处理的同一链接，卡住的可以重新提交。
  const busy = new Set()
  for (const row of await records(ctx, binding)) {
    if (!['queued', 'running'].includes(row.status) || !batch.items.some(item => item.url === row.url)) continue
    const latest = await lookup(ctx, row, binding).catch(error => {
      if (!(error instanceof HttpError)) throw error
      return row
    })
    if (['queued', 'running'].includes(latest.status)) busy.add(row.url)
  }
  const created = ctx.now().getTime()
  const skipped = batch.skipped.map(({ url, name, reason }) => ({ url, name, reason }))
  const requests = []
  for (const item of batch.items) {
    if (busy.has(item.url)) {
      skipped.push({ url: item.url, name: item.name, reason: '相同链接正在处理' })
      continue
    }
    const { intent, offer } = item
    const row = { id: randomUUID(), created, vault, binding, batchId: batch.id, index: requests.length, status: 'unsent',
      operation: intent.operation, major: intent.major, destination: offer.destination, target: intent.delivery_target,
      url: item.url, readImages: !!intent.options.read_images, model: intent.options.read_images ? offer.model : null,
      ...(videoOnly(intent.operation) ? { preferSubtitles: intent.options.prefer_subtitles } : {}) }
    await save(ctx, undefined, row)
    requests.push([row, item])
  }
  const rows = []
  for (const [original, item] of requests) {
    let row = original
    try {
      row = await send(ctx, row, item, binding, () => check(ctx, batch, item.offer))
    } catch (error) {
      if (!(error instanceof HttpError)) throw error
      row = await ctx.state.get('link-run-' + row.id)
    }
    if (summary && !['unsent', 'rejected'].includes(row.status)) {
      await wantSummary(ctx, { ...summary, origin: row.id, target: row.target, binding, vault })
    }
    rows.push(view(row))
    await catalog.refresh()
  }
  return { rows, skipped, duplicates: batch.duplicates }
}

async function control(ctx, id, action, input) {
  let record = await current(ctx, id)
  if (!validId(record.runId) || ['succeeded', 'cancelled'].includes(record.status)) changed()
  const { catalog, managed } = ctx.services
  const binding = await currentBinding(ctx, record)
  const selectionId = (await ctx.state.get('vault'))?.selectionId
  const retry = action === 'retry'
  let offer
  if (retry) {
    if (!record.retryable || record.status !== 'failed' || !Number.isSafeInteger(input?.attempt)) changed()
    await catalog.refresh()
    offer = linkOffer(ctx, record.operation)
    if (!offer?.delivery_targets.includes(record.target) || !offer.platforms.includes(pageOf(record.url)?.platform)) changed()
    record = await lookup(ctx, record, binding)
    if (record.status !== 'failed' || !record.retryable) return view(record)
  }
  const waiting = { ...record, status: 'waiting', reason: 'submission_unknown', retryPending: retry, retryable: false }
  let response
  const guard = async () => {
    if (selectionId !== (await ctx.state.get('vault'))?.selectionId ||
        record.vault !== await resolveVault(ctx) || (retry && linkOffer(ctx, record.operation) !== offer)) changed()
    if (await save(ctx, record, waiting) !== waiting) changed()
  }
  try {
    response = await managed.request(binding, '/v1/runs/' + record.runId + '/' + action, {
      method: 'POST', guard, json: retry ? { attempt: record.attempt } : undefined,
    })
  } catch (error) {
    if (!(error instanceof BusinessResponseError)) throw error
    return view(waiting)
  }
  if ([400, 401, 403, 404, 409, 422, 429].includes(response.status)) {
    await save(ctx, waiting, record)
    // 刚好已经做完或状态已变，按实际结果显示。
    if (response.status === 409) return view(await lookup(ctx, record, binding))
    changed()
  }
  if (response.status !== 202) return view(waiting)
  return view(await save(ctx, waiting, progress(waiting, response.body)))
}

export function registerManagedLinks(router, ctx) {
  router.post(root + '/inspect', async req => inspect(ctx, await req.json()))
  router.post(root + '/submit', async req => submitLinks(ctx, await req.json()))
  router.post(root + '/:id/retry', async req => control(ctx, req.params.id, 'retry', await req.json()))
  router.post(root + '/:id/cancel', req => control(ctx, req.params.id, 'cancel'))
  router.post(root + '/:id/recheck', async req => view(await lookup(ctx, await current(ctx, req.params.id), undefined, { recheck: true })))
  router.get(root + '/:id', async req => view(await lookup(ctx, await current(ctx, req.params.id))))
}

// 找到并返回本机提交这次运行时的记录，来源不是同一个链接时不入库。
export async function verifyArticleSource(ctx, binding, manifest, checked) {
  const all = await records(ctx, binding)
  let original = all.find(row => row.runId === manifest.run_id)
  let unresolved = false
  for (const row of all) {
    if (original) break
    if (row.status !== 'submission_unknown') continue
    const key = 'link:' + row.id
    if (!checked.has(key) && binding.targets.includes(row.target)) {
      try {
        checked.set(key, await lookup(ctx, row, binding, { resend: false }))
      } catch (error) {
        if (!(error instanceof HttpError)) throw error
        checked.set(key, undefined)
      }
    }
    const resolved = checked.get(key)
    if (resolved?.runId === manifest.run_id) original = resolved
    if (!resolved && row.target === manifest.target) unresolved = true
  }
  const { source } = manifest
  if (!original) {
    if (unresolved && source.kind === 'link.url') {
      throw new HttpError(409, 'delivery_unresolved', '暂时查不到这条链接的提交结果，稍后自动再试')
    }
    return
  }
  const video = isVideo(manifest)
  const matches = source.kind === 'link.url' && original.url === source.url && video === videoOnly(original.operation) &&
    (video || !!source.content_kind === (original.operation === 'link.organize'))
  if (!matches) throw new HttpError(409, 'delivery_conflict', '取回的内容和提交的链接不一致，没有入库')
  return original
}
