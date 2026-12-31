// 录音转写和会议纪要。研究短文、摘要复用这里的查询、重试和保存。提交后直接上传，断线时按原请求号自动查询或重发。
import { createHash, randomUUID } from 'node:crypto'
import { constants, open, readdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { withProfileLock } from '../directory-lock.js'
import { HttpError } from '../http/router.js'
import { stageBeforeSend, validRunControl, wantSummary } from '../managed-submission.js'
import { summaryOperation, summaryTypes } from '../managed-summary.js'
import { BusinessResponseError } from '../managed-home.js'
import { essayOperation } from '../managed-essay.js'
import { openOriginal } from './managed-originals.js'
import { locate } from './library.js'
import { summaryOffer } from './managed-summaries.js'
import { resolveVault } from './vault.js'

const root = '/managed/transcriptions'
const resourceId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
function changed() {
  throw new HttpError(409, 'plan_changed', 'Home 连接、资料库或文件已变化，请重新提交')
}
function invalidFile() {
  throw new HttpError(400, 'invalid_audio', '请选一个支持的录音或视频文件，注意文件大小')
}

// 正在接收和上传的文件，只在内存里，供面板显示进度。
const uploads = new WeakMap()
function track(ctx, id, name, total) {
  if (!uploads.has(ctx)) uploads.set(ctx, new Map())
  const all = uploads.get(ctx)
  const entry = { id, name, phase: 'reading', sent: 0, total }
  all.set(id, entry)
  return { entry, stop: () => { if (all.get(id) === entry) all.delete(id) } }
}
async function* counted(stream, entry) {
  for await (const chunk of stream) {
    if (entry) entry.sent += chunk.length
    yield chunk
  }
}

// 面板把 File 流交给本机 Beer。打开后立即移除目录项，直到关闭前只有本进程持有的句柄可读。
async function snapshot(stream, limit) {
  const path = join(tmpdir(), 'beer-' + randomUUID())
  const file = await open(path, 'wx+', 0o600)
  try {
    await unlink(path)
    let bytes = 0
    const hash = createHash('sha256')
    for await (const chunk of stream) {
      bytes += chunk.length
      if (bytes > limit) invalidFile()
      hash.update(chunk)
      await file.writeFile(chunk)
    }
    if (!bytes) invalidFile()
    return { file, bytes, sha256: hash.digest('hex') }
  } catch (error) {
    await file.close()
    if (error instanceof HttpError) throw error
    throw new HttpError(503, 'audio_read', '无法暂存音频，请检查文件和本机可用空间')
  }
}

function audioOffer(catalog, operation) {
  if (operation === 'meeting.minutes') return catalog.minutes
  if (operation === summaryOperation) return catalog.get('summary')
  if (operation === 'audio.transcribe') return catalog.transcription
  changed()
}

async function checkPlan(ctx, { guard, selectionId, vault, offer, view }) {
  await guard?.()
  if (selectionId !== (await ctx.state.get('vault'))?.selectionId ||
      vault !== await resolveVault(ctx) || offer !== audioOffer(ctx.services.catalog, offer.id) ||
      (view && ctx.now().getTime() >= view.expires)) changed()
}

// 试算只发元数据。
async function requestPlan(ctx, { binding, intent, outputs, guard }) {
  const { status, body, code } = await ctx.services.managed.request(binding, '/v1/plans', { method: 'POST', json: intent, guard })
  if (status === 400 && code) invalidFile()
  const seconds = body?.upload_seconds
  if (status !== 200 || !resourceId(body?.plan_id) ||
      typeof body.plan_digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.plan_digest) ||
      (seconds !== undefined && (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 7 * 86400)) ||
      !isDeepStrictEqual(body, { ...intent, plan_id: body.plan_id, plan_digest: body.plan_digest, disclosures: body.disclosures, outputs,
        retention: 'until_manual_removal', expires_in_seconds: 300, ...(seconds ? { upload_seconds: seconds } : {}) })) changed()
  return body
}

async function prepare(ctx, { name, target, subtitles, stream, guard, operation = 'audio.transcribe', summary = false,
  progress: entry }) {
  const { managed, catalog } = ctx.services
  const { selectionId } = await ctx.state.get('vault') ?? {}
  const vault = await resolveVault(ctx)
  await catalog.refresh()
  const offer = audioOffer(catalog, operation)
  if (!offer?.delivery_targets.includes(target)) changed()
  const format = extname(name).slice(1).toLowerCase()
  if (!(summary === false || summary === 'auto' || summaryTypes.includes(summary)) ||
      (summary && operation !== 'audio.transcribe')) changed()
  const wish = summary ? { type: summary === 'auto' ? null : summary, destination: summaryOffer(ctx, target).destination } : undefined
  if (!offer.input.formats.includes(format) || name.length > 255 ||
      /[\\/\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name) || typeof subtitles !== 'boolean') invalidFile()
  const binding = await managed.binding()
  const { file, bytes, sha256 } = await snapshot(counted(stream, entry), offer.input.max_bytes)
  try {
    const intent = { operation: offer.id, major: offer.major, offer_revision: offer.offer_revision,
      input: { kind: 'audio.file', format, bytes, sha256 }, options: { subtitles }, delivery_target: target }
    const current = () => checkPlan(ctx, { guard, selectionId, vault, offer })
    const started = ctx.now().getTime()
    const outputs = ['transcript.md', ...(operation === 'meeting.minutes' ? ['summary.md'] : []), ...(subtitles ? ['subtitles.srt'] : [])]
    const plan = await requestPlan(ctx, { binding, intent, outputs, guard: current })
    await current()
    const item = { guard, file, intent, binding, vault, selectionId, offer, plan, summary: wish, name,
      view: { expires: started + plan.expires_in_seconds * 1000 } }
    return { run: await submit(ctx, item, entry) }
  } finally {
    await file.close()
  }
}

const commonReasons = ['submission_unknown', 'approval_required', 'node_unverified', 'remote_cancel_unavailable']
const knownReasons = new Set([...commonReasons, 'essay_failed', 'summary_failed', 'transcription_failed', 'no_speech',
  'probe_interrupted', 'read_interrupted', 'insufficient_storage', 'storage_unavailable', 'upload_may_have_completed',
  'result_invalid', 'destination_changed'])
const stepped = operation => ['meeting.minutes', essayOperation, summaryOperation].includes(operation)

function progress(record, body) {
  const meeting = record.operation === 'meeting.minutes'
  const single = { [essayOperation]: 'essay', [summaryOperation]: 'summary' }[record.operation]
  const plain = !stepped(record.operation)
  if (!resourceId(body?.run_id) || !validRunControl(record, body) ||
      (plain && ((body.attempt !== undefined && (!Number.isSafeInteger(body.attempt) || body.attempt < (record.attempt ?? 1))) ||
        !['boolean', 'undefined'].includes(typeof body.retryable))) ||
      (single && (body.step !== single || body.missing !== undefined ||
        !Number.isSafeInteger(body.attempt) || body.attempt < (record.attempt ?? 1) ||
        typeof body.retryable !== 'boolean' ||
        (body.previous_reason !== undefined && (!body.cancel_requested_at || typeof body.previous_reason !== 'string')) ||
        (record.previousReason && record.previousReason !== body.previous_reason))) ||
      (meeting && (!['transcription', 'summary'].includes(body.step) ||
        !Number.isSafeInteger(body.attempt) || body.attempt < (record.attempt ?? 1) ||
        typeof body.retryable !== 'boolean' || (body.status === 'succeeded' && body.step !== 'summary') ||
        (record.step === 'summary' && body.step !== 'summary') || (body.step === 'summary' && body.attempt < 2))) ||
      (record.runId && record.runId !== body.run_id) ||
      body.status_url !== '/v1/runs/' + body.run_id ||
      (body.missing !== undefined && !Array.isArray(body.missing)) ||
      !['queued', 'running', 'waiting', 'succeeded', 'cancelled', 'failed'].includes(body.status)) {
    throw new HttpError(502, 'managed_invalid', 'Home 返回的任务进度无法识别，稍后会自动再查')
  }
  // 丢失重试回执后，旧尝试的失败不能证明重试未受理。
  if (record.retryPending && body.attempt === record.attempt && body.status === 'failed') return record
  return { ...record, runId: body.run_id, status: body.status,
    ...(plain ? {} : { step: body.step }), attempt: body.attempt, retryPending: false,
    retryable: body.status === 'failed' && body.retryable === true,
    pollAfter: Number.isSafeInteger(body.poll_after_seconds) ? Math.max(3, body.poll_after_seconds) : 3,
    ...(body.cancel_requested_at ? { cancelRequestedAt: body.cancel_requested_at,
      ...(knownReasons.has(body.previous_reason) ? { previousReason: body.previous_reason } : {}) } : {}),
    reason: knownReasons.has(body.reason) ? body.reason : undefined,
    missingSubtitles: body.missing?.includes('subtitles.srt') === true }
}

export function publicRun({ id, target, runId, status, pollAfter, reason, missingSubtitles, operation, step, attempt, retryable,
  cancelRequestedAt, previousReason, created, name, refusal, essay }) {
  return { id, created, name, refusal, target, runId, status, pollAfter, reason, missingSubtitles, operation, step, attempt, retryable,
    cancelRequestedAt, previousReason, date: essay?.date }
}

const key = (id, operation) => ({ [essayOperation]: 'essay-', [summaryOperation]: 'summary-' }[operation] ?? 'transcription-') + id

// 只在落盘时锁住同一请求。晚到的上传核对不能把已建单状态退回到“已上传”。
export { save as saveRecord }
function save(ctx, previous, next) {
  const name = key((next ?? previous).id, (next ?? previous).operation)
  return withProfileLock(join(ctx.config.root, name + '-lock'), async () => {
    const stored = await ctx.state.get(name)
    if (!isDeepStrictEqual(previous, stored)) return stored ?? changed()
    if (!next) await unlink(join(ctx.config.root, name + '.json'))
    else if (!isDeepStrictEqual(previous, next)) await ctx.state.set(name, next, { flush: true })
    return next
  }, () => { throw new HttpError(409, 'transcription_busy', '其他窗口正在更新此任务，请稍后再试') })
}

const givenUp = 10 * 60_000
// 本进程正在提交的请求号。不在这里的，说明提交流程已经结束或 Beer 重启过。
const sending = new Set()

// 按原请求号查询。replay 时，Home 明确没有收到就返回 null，由调用方重发。
async function lookup(ctx, record, { replay = false } = {}) {
  const upload = record.operation !== essayOperation && (['upload_unknown', 'archive_unavailable', 'uploaded', 'expired'].includes(record.status) ||
    (record.status === 'rejected' && !record.fileId))
  const kind = upload ? 'files' : 'runs'
  const id = upload ? record.uploadId : record.id
  const path = record.runId ? '/v1/runs/' + record.runId : '/v1/' + kind + '?request_id=' + id
  const result = await ctx.services.managed.request(record.binding, path, {
    guard: async () => {
      if (record.vault !== await resolveVault(ctx) || !record.binding.targets.includes(record.target)) changed()
    },
  })
  if (replay && result.status >= 500) return record
  if (result.status !== 200) changed()
  if (record.runId) return progress(record, result.body)
  const items = result.body?.[kind]
  if (Array.isArray(items) && !items.length) {
    if (replay) return null
    // 提交流程早已结束，Home 仍没有这条任务，说明没有提交成功。
    if (!upload && ctx.now().getTime() - record.created > givenUp) return { ...record, status: 'unsent' }
  }
  // 上传在 Beer 退出时中断，不会再继续，让用户重新选文件。
  if (upload && !replay && ['upload_unknown', 'uploaded'].includes(record.status) && !sending.has(record.id) &&
      ctx.now().getTime() - record.created > givenUp) return { ...record, status: 'unsent' }
  if (!Array.isArray(items) || items.length !== 1) return record
  if (!upload) return progress(record, items[0])
  if (items[0]?.status === undefined && resourceId(items[0]?.file_id)) {
    return { ...record, status: 'uploaded', fileId: items[0].file_id }
  }
  if (items[0]?.status === 'uploading') return { ...record, status: 'upload_unknown', receiving: true }
  return items[0]?.status === 'expired' ? { ...record, status: 'expired' } : record
}

/** recheck 时请 Home 立即接着做，不等下一轮。 */
export async function queryTranscription(ctx, id, operation, { recheck = false } = {}) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) changed()
  const record = await ctx.state.get(key(id, operation))
  if (!record || record.vault !== await resolveVault(ctx) ||
      (operation && (record.operation !== operation || record.major !== 1))) changed()
  let result = await lookup(ctx, record)
  if (recheck && result.runId && (result.status === 'waiting' || result.reason === 'read_interrupted')) {
    const response = await ctx.services.managed.request(record.binding, '/v1/runs/' + result.runId + '/recheck', { method: 'POST' })
    if (response.status !== 202) changed()
    result = progress(result, response.body)
  }
  return publicRun(await save(ctx, record, result))
}

async function stepRecord(ctx, id, operation = 'meeting.minutes') {
  if (!/^[a-f0-9-]{36}$/.test(id)) changed()
  const record = await ctx.state.get(key(id, operation))
  if (!record || (record.operation ?? 'audio.transcribe') !== operation ||
      (stepped(operation) && record.major !== 1) || !resourceId(record.runId) ||
      record.vault !== await resolveVault(ctx) || !record.binding.targets.includes(record.target)) changed()
  return record
}

async function readTranscript(ctx, id) {
  const record = await stepRecord(ctx, id)
  if (record.step !== 'summary') changed()
  const guard = async () => {
    if (record.vault !== await resolveVault(ctx)) changed()
  }
  const response = await ctx.services.managed.request(record.binding, '/v1/runs/' + record.runId + '/transcript',
    { stream: true, guard })
  const invalid = () => { throw new HttpError(502, 'transcript_invalid', '文字稿下载不完整，请重试') }
  const size = Number(response.size)
  if (response.status !== 200 || !/^text\/markdown(?:;\s*charset=utf-8)?$/i.test(response.media) ||
      !/^[1-9]\d*$/.test(response.size) || size > 524288000 || !/^[a-f0-9]{64}$/.test(response.checksum)) {
    await response.body?.cancel().catch(() => {})
    invalid()
  }
  const preview = await minutesPreview(response.body, invalid, { bytes: size, sha256: response.checksum })
  // 取到响应头即释放连接锁。流结束后重新核对安装代次、实例、设备和目标。
  if (!isDeepStrictEqual(record.binding, await ctx.services.managed.binding())) changed()
  await guard()
  return { transcript: preview.text, ...(preview.truncated ? { truncated: ['transcript'] } : {}) }
}

// 预览最多保留每份文本的前 64 KiB，但整份内容仍须核对字节、摘要和 UTF-8。
export async function minutesPreview(stream, invalid, expected) {
  const prefix = Buffer.alloc(64 * 1024)
  const hash = createHash('sha256')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0, readable = false
  try {
    for await (const chunk of stream) {
      if (bytes < prefix.length) prefix.set(chunk.subarray(0, prefix.length - bytes), bytes)
      bytes += chunk.length
      if (expected && bytes > expected.bytes) invalid()
      hash.update(chunk)
      if (decoder.decode(chunk, { stream: true }).trim()) readable = true
    }
    decoder.decode()
  } catch { invalid() }
  const sha256 = hash.digest('hex')
  if (expected && (bytes !== expected.bytes || sha256 !== expected.sha256 || !readable)) invalid()
  const truncated = bytes > prefix.length
  // 预览恰好截断多字节字符时，保留到上一个完整字符。
  const text = decoder.decode(prefix.subarray(0, bytes), { stream: truncated })
  return { text, truncated, sha256 }
}

export async function cancelRun(ctx, id, operation) {
  const record = await stepRecord(ctx, id, operation)
  if (!['queued', 'running', 'failed', 'waiting'].includes(record.status)) changed()
  const response = await ctx.services.managed.request(record.binding, '/v1/runs/' + record.runId + '/cancel', {
    method: 'POST', guard: async () => {
      if (record.vault !== await resolveVault(ctx) || !isDeepStrictEqual(record, await ctx.state.get(key(id, operation)))) changed()
    },
  })
  // 取消前刚好做完了，按实际结果显示。
  if (response.status === 409) return queryTranscription(ctx, id, record.operation)
  if (response.status !== 202 || !['waiting', 'cancelled'].includes(response.body?.status)) changed()
  return publicRun(await save(ctx, record, progress(record, response.body)))
}

export async function retryManagedRun(ctx, id, attempt, operation = 'meeting.minutes') {
  let record = await stepRecord(ctx, id, operation)
  if (record.status !== 'failed' || !record.retryable || !Number.isSafeInteger(attempt)) changed()
  const { managed, catalog } = ctx.services
  await catalog.refresh()
  const name = { [essayOperation]: 'essay', [summaryOperation]: 'summary', 'meeting.minutes': 'minutes' }[operation]
  const current = () => name ? catalog.get(name) : catalog.transcription
  const offer = current()
  if (!offer?.delivery_targets.includes(record.target)) changed()
  await save(ctx, record, await lookup(ctx, record))
  // 落盘会去掉空字段，后面按盘上的内容比对。
  record = await ctx.state.get(key(id, operation))
  if (record.status !== 'failed' || !record.retryable) return publicRun(record)
  const waiting = { ...record, status: 'waiting', reason: 'submission_unknown', retryable: false, retryPending: true }
  let response
  try {
    response = await managed.request(record.binding, '/v1/runs/' + record.runId + '/retry', {
      method: 'POST', json: { attempt: record.attempt }, guard: async () => {
        if (current() !== offer || record.vault !== await resolveVault(ctx) ||
            await save(ctx, record, waiting) !== waiting) changed()
      },
    })
  } catch (error) {
    if (!(error instanceof BusinessResponseError)) throw error
  }
  if (!response) return publicRun(waiting)
  if ([400, 403, 404, 409, 422, 429].includes(response.status)) {
    await save(ctx, waiting, record)
    if (response.status === 409) return queryTranscription(ctx, id, operation === 'audio.transcribe' ? undefined : operation)
    changed()
  }
  if (response.status !== 202) return publicRun(waiting)
  return publicRun(await save(ctx, waiting, progress(waiting, response.body)))
}

export async function sendOnce(ctx, record, send, previous) {
  let result
  let attempted = false
  try {
    const response = await send(async recheck => {
      await stageBeforeSend(ctx, save, previous, record, recheck, changed)
      attempted = true
    })
    if ([400, 401, 403, 404, 409, 413, 422, 429].includes(response.status)) {
      result = { ...record, status: 'rejected', refusal: response.code }
    } else if (record.status === 'upload_unknown' && response.archiveUnavailable) {
      result = { ...record, status: 'archive_unavailable' }
    } else if (record.status === 'upload_unknown' && response.status === 201 && resourceId(response.body?.file_id)) {
      result = { ...record, status: 'uploaded', fileId: response.body.file_id }
    } else if (record.status === 'submission_unknown' && response.status === 202) {
      result = progress(record, response.body)
    }
  } catch (error) {
    if (!attempted || !['managed_unavailable', 'managed_invalid'].includes(error.code)) throw error
  }
  result ??= await lookup(ctx, record).catch(() => record)
  return save(ctx, record, result)
}

const maxResend = 3

// 开始上传后按文件大小另计时限，收完再留出提交时间。
function extend(ctx, item, seconds) {
  item.view = { ...item.view, expires: ctx.now().getTime() + seconds * 1000 }
}

async function submit(ctx, item, entry) {
  item.record ??= { created: ctx.now().getTime(), id: randomUUID(), uploadId: randomUUID(), binding: item.binding, vault: item.vault,
    target: item.intent.delivery_target, ...(item.name ? { name: item.name, subtitles: item.intent.options.subtitles } : {}),
    ...(item.intent.operation === 'meeting.minutes' ? { operation: item.intent.operation, major: item.intent.major,
      revision: item.intent.offer_revision, destination: item.offer.destination } : {}) }
  sending.add(item.record.id)
  try { return await send(ctx, item, entry) } finally { sending.delete(item.record.id) }
}

async function send(ctx, item, entry) {
  const { managed, catalog } = ctx.services
  const { vault, binding, plan, intent, file, record } = item
  async function post(path, options, beforeSend) {
    await catalog.refresh()
    const guard = async () => {
      await checkPlan(ctx, item)
      if (beforeSend) await beforeSend(() => checkPlan(ctx, item))
    }
    return managed.request(binding, path, { method: 'POST', ...options, guard })
  }
  const confirm = await post('/v1/plans/' + plan.plan_id + '/confirm',
    { json: { approved: true, plan_digest: plan.plan_digest } })
  if (confirm.status !== 200 || confirm.body?.state !== 'confirmed') changed()
  extend(ctx, item, plan.upload_seconds ?? 300)
  const poll = ctx.uploadPollMs ?? 5000
  // 查不到结果时返回原记录，Home 明确没有收到时返回 null。
  const ask = async asked => {
    const checked = await lookup(ctx, asked, { replay: true }).catch(error => {
      if (!(error instanceof BusinessResponseError)) throw error
      return asked
    })
    return checked && checked !== asked ? save(ctx, asked, checked) : checked
  }
  const upload = previous => {
    if (entry) Object.assign(entry, { phase: 'uploading', sent: 0, total: intent.input.bytes })
    return sendOnce(ctx, { ...record, status: 'upload_unknown' }, beforeSend => post('/v1/files', {
      upload: { id: record.uploadId, plan: plan.plan_id, timeout: (plan.upload_seconds ?? 300) * 1000,
        bytes: Readable.from(counted(file.createReadStream({ start: 0, autoClose: false }), entry)) },
    }, beforeSend), previous)
  }
  let uploaded = await upload(item.previous)
  // 归档失败、断线都自动处理。Home 还在接收就等，没有收到就用同一请求号重传。
  let resent = 0
  for (let left = Math.ceil((plan.upload_seconds ?? 300) / 5); left > 0 && ctx.now().getTime() < item.view.expires &&
      ['upload_unknown', 'archive_unavailable'].includes(uploaded.status); left--) {
    await delay(poll)
    const { receiving, ...asked } = uploaded
    if (receiving) uploaded = await save(ctx, uploaded, asked)
    const checked = await ask(uploaded)
    if (checked) uploaded = checked
    else if (resent++ < maxResend) uploaded = await upload(uploaded)
    else break
  }
  if (uploaded.status !== 'uploaded') return publicRun(uploaded)
  extend(ctx, item, 300)
  if (entry) entry.phase = 'submitting'
  const create = previous => sendOnce(ctx, { ...uploaded, status: 'submission_unknown' }, beforeSend => post('/v1/runs', {
    json: { ...intent, plan_id: plan.plan_id, input: { file_id: uploaded.fileId }, request_id: record.id },
  }, beforeSend), previous)
  let result = await create(uploaded)
  for (let n = 0; n < maxResend && result.status === 'submission_unknown'; n++) {
    await delay(poll)
    result = await ask(result) ?? await create(result)
  }
  if (item.summary && result.status !== 'rejected') {
    await wantSummary(ctx, { ...item.summary, origin: result.id, target: result.target, binding, vault, title: item.name })
  }
  return publicRun(result)
}

/** 材料先写成临时文件，与录音走同一条上传和建单流程。previous 是磁盘上的原记录。 */
export async function submitSummary(ctx, offer, record, previous, bytes) {
  const { file, sha256 } = await snapshot(Readable.from([bytes]), bytes.length)
  try {
    const { selectionId } = await ctx.state.get('vault') ?? {}
    const intent = { operation: summaryOperation, major: 1, offer_revision: offer.offer_revision, delivery_target: record.target,
      input: { kind: 'material.bundle', bytes: bytes.length, sha256 }, options: { type: record.type } }
    const item = { file, intent, binding: record.binding, vault: record.vault, selectionId, offer, record, previous,
      view: { expires: ctx.now().getTime() + 300_000 } }
    item.plan = await requestPlan(ctx, { binding: record.binding, intent, outputs: ['summary.md'],
      guard: () => checkPlan(ctx, item) })
    return await submit(ctx, item)
  } finally {
    await file.close()
  }
}

/** 不能重试或卡住的录音，从 Home 取回原件，用同一内容重新提交一次。 */
async function resubmit(ctx, id, { summary = false } = {}) {
  const record = await ctx.state.get(key(/^[a-f0-9-]{36}$/.test(id) ? id : changed()))
  const operation = record?.operation ?? 'audio.transcribe'
  if (!record?.runId || !record.name || record.vault !== await resolveVault(ctx) ||
      !['failed', 'cancelled', 'waiting'].includes(record.status)) changed()
  const { body } = await openOriginal(ctx, record.runId)
  const { entry, stop } = track(ctx, randomUUID(), record.name, 0)
  try {
    return await prepare(ctx, { name: record.name, stream: body, target: record.target, subtitles: record.subtitles ?? true,
      operation, summary, progress: entry })
  } finally { stop() }
}

/** 对话里指定的文件直接提交。文件大时先返回，上传在后台继续。 */
export async function submitFromConversation(ctx, args, writable, offer, wait = 20_000) {
  if (!await writable() || offer !== ctx.services.catalog.transcription) changed()
  if (typeof args.filePath !== 'string') invalidFile()
  const name = basename(args.filePath)
  const path = isAbsolute(args.filePath) ? args.filePath : await locate(ctx, args.filePath)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(invalidFile)
  let tracked
  const work = (async () => {
    try {
      const info = await file.stat()
      if (!info.isFile() || info.size > offer.input.max_bytes) invalidFile()
      tracked = track(ctx, randomUUID(), name, info.size)
      return await prepare(ctx, { name, stream: file.createReadStream({ autoClose: false }), target: args.target,
        subtitles: args.subtitles ?? true, summary: args.summary ?? false, progress: tracked.entry })
    } finally {
      tracked?.stop()
      await file.close()
    }
  })()
  const timer = new AbortController()
  const result = await Promise.race([work, delay(wait, undefined, { signal: timer.signal, ref: false }).catch(() => {})])
    .finally(() => timer.abort())
  if (!result) {
    work.catch(error => console.error('[beer] 录音提交失败：' + (error.code ?? '未知原因')))
    return { text: '「' + name + '」正在上传，完成后自动开始转写。请用户在任务中心看进度，不要重复提交。' }
  }
  const { run } = result
  if (['rejected', 'archive_unavailable', 'unsent'].includes(run.status)) {
    throw new Error('「' + name + '」没有提交成功：' + (run.refusal ?? (run.status === 'archive_unavailable' ? 'NAS 归档失败' : 'Home 没有收到')))
  }
  return { text: '「' + name + '」已提交转写，请求号 ' + run.id + '。请用户在任务中心看进度，完成后自动存进素材库，不要重复提交。' }
}

export async function conversationProgress(ctx, id) {
  const result = await queryTranscription(ctx, id)
  const label = { queued: '排队中', running: '转写中', succeeded: '已完成', waiting: '处理设备暂时连不上，恢复后自动继续',
    failed: '失败', cancelled: '已取消', submission_unknown: '正在确认提交', upload_unknown: '正在确认上传', uploaded: '正在提交',
    unsent: '没有提交成功，请重新提交', rejected: 'Home 没有接受', archive_unavailable: 'NAS 归档失败，请重新提交' }
  const minutes = result.operation === 'meeting.minutes'
  if (minutes && result.step === 'summary') label.running = '正在生成摘要'
  return { text: (minutes ? '会议纪要' : '录音转写') + ' · ' + (label[result.status] ?? '状态不明') }
}

// 展示与交互查询只限本库。
export async function transcriptionRecords(ctx, includeEssays = false) {
  const binding = await ctx.state.get('managed')
  if (!binding) return []
  const vault = await resolveVault(ctx)
  return (await installationRecords(ctx, binding)).filter(record => record.vault === vault && record.operation !== summaryOperation && (includeEssays || record.operation !== essayOperation))
}

async function installationRecords(ctx, binding) {
  const records = []
  for (const file of await readdir(ctx.config.root)) {
    if (!/^(?:transcription|essay|summary)-[a-f0-9-]{36}\.json$/.test(file)) continue
    const record = await ctx.state.get(file.slice(0, -5))
    if (record?.vault && ['base', 'homeId', 'deviceId', 'generation'].every(k => record.binding?.[k] === binding[k])) {
      records.push(record)
    }
  }
  return records.sort((a, b) => b.created - a.created)
}

/** 本安装提交这次运行时的记录。文件名只存在本机，不来自 Home。 */
export const submittedRun = async (ctx, binding, runId) =>
  (await installationRecords(ctx, binding)).find(record => record.runId === runId)

// 查不到返回 undefined，Home 明确没有这次提交返回 null。
async function resolveSubmission(ctx, binding, record) {
  const result = await ctx.services.managed.request(binding, '/v1/runs?request_id=' + record.id)
    .catch(error => {
      if (!(error instanceof BusinessResponseError)) throw error
    })
  if (result?.status === 401) changed()
  const runs = result?.body?.runs
  if (result?.status !== 200 || !Array.isArray(runs) || runs.length > 1) return
  if (!runs.length) return null
  let next
  try {
    next = progress(record, runs[0])
  } catch (error) {
    if (error.code !== 'managed_invalid') throw error
    return
  }
  return (await save(ctx, record, next)).runId
}

// 找到并返回本机提交这次运行时的记录，来源不是同一个文件时不入库。
export async function verifyDeliverySource(ctx, binding, manifest, checked) {
  const records = await installationRecords(ctx, binding)
  const runId = manifest.run_id
  const fileId = manifest.source.file_id
  const upload = resourceId(fileId) ? records.find(r => r.fileId === fileId) : undefined
  let original = records.find(r => r.runId === runId)
  let unresolvedEssay = false
  for (const record of records) {
    if (original) break
    if (record.status !== 'submission_unknown') continue
    if (record.target !== manifest.target && record !== upload) continue
    if (!checked.has(record.id) && binding.targets.includes(record.target)) {
      checked.set(record.id, await resolveSubmission(ctx, binding, record))
    }
    const resolved = checked.get(record.id)
    if (resolved === runId) original = record
    if (resolved === undefined && record.operation === essayOperation && record.target === manifest.target) unresolvedEssay = true
  }
  if (!original && unresolvedEssay && manifest.source.kind === 'essay.prompt') {
    throw new HttpError(409, 'delivery_unresolved', '暂时查不到这篇短文的提交结果，稍后自动再试')
  }
  if (!original && !upload) return
  if (original?.operation === essayOperation) {
    if (original.major !== 1 || manifest.source.kind !== 'essay.prompt') {
      throw new HttpError(502, 'delivery_conflict', '取回的内容和提交的短文不一致，没有入库')
    }
    return original
  }
  if (!original && checked.has(upload.id) && checked.get(upload.id) == null) {
    throw new HttpError(409, 'delivery_unresolved', '暂时查不到这个录音的提交结果，稍后自动再试')
  }
  if (original?.operation === summaryOperation || manifest.source.kind === 'material.bundle') {
    if (original?.operation !== summaryOperation || original.fileId !== fileId || manifest.source.kind !== 'material.bundle') {
      throw new HttpError(502, 'delivery_conflict', '取回的摘要和提交的内容不一致，没有入库')
    }
    return original
  }
  const meeting = original?.operation === 'meeting.minutes'
  const summary = manifest.artifacts.some(a => a.role === 'summary.md')
  if (!original || original.fileId !== fileId || manifest.source.kind !== 'audio.file' || meeting !== summary) {
    throw new HttpError(502, 'delivery_conflict', '取回的内容和提交的录音不一致，没有入库')
  }
  return original
}

export function registerManagedTranscriptions(router, ctx) {
  router.get(root, async () => ({ uploads: [...uploads.get(ctx)?.values() ?? []],
    runs: (await transcriptionRecords(ctx)).map(publicRun) }))
  router.post(root + '/plan', async req => {
    const subtitles = req.query.get('subtitles')
    if (!['true', 'false'].includes(subtitles) || req.headers['content-type'] !== 'application/octet-stream') invalidFile()
    let name
    try { name = decodeURIComponent(req.headers['x-beer-filename'] ?? '') } catch { invalidFile() }
    const { query } = req
    const id = query.get('upload') ?? randomUUID()
    if (!/^[a-f0-9-]{36}$/.test(id)) invalidFile()
    const { entry, stop } = track(ctx, id, name, Number(req.headers['content-length']) || 0)
    try {
      return await prepare(ctx, { name, stream: req.req, operation: query.get('operation') ?? 'audio.transcribe',
        target: query.get('target'), subtitles: subtitles === 'true', summary: query.get('summary') ?? false, progress: entry })
    } finally { stop() }
  })
  router.get(root + '/:id/transcript', req => readTranscript(ctx, req.params.id))
  const operationOf = async id => (/^[a-f0-9-]{36}$/.test(id) && (await ctx.state.get(key(id)))?.operation) || 'audio.transcribe'
  router.post(root + '/:id/retry', async req =>
    retryManagedRun(ctx, req.params.id, (await req.json())?.attempt, await operationOf(req.params.id)))
  router.post(root + '/:id/cancel', async req => cancelRun(ctx, req.params.id, await operationOf(req.params.id)))
  router.post(root + '/:id/recheck', req => queryTranscription(ctx, req.params.id, undefined, { recheck: true }))
  router.post(root + '/:id/resubmit', async req => resubmit(ctx, req.params.id, await req.json() ?? {}))
  router.get(root + '/:id', req => queryTranscription(ctx, req.params.id))
}
