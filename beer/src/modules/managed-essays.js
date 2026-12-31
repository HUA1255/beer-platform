import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { HttpError } from '../http/router.js'
import { localDate } from '../dates.js'
import { essayOperation, outputs } from '../managed-essay.js'
import { cancelRun, sendOnce, publicRun, queryTranscription, retryManagedRun } from './managed-transcriptions.js'
import { selection, essayHistory } from './managed-deliveries.js'
import { runInVault } from './vault.js'

const root = '/managed/essays'
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const line = value => typeof value === 'string' && value.isWellFormed() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
function changed() {
  throw new HttpError(409, 'essay_changed', '资料库或 Home 连接已变化，请重试')
}

async function form(ctx) {
  const { catalog, managed } = ctx.services
  await catalog.refresh()
  const offer = catalog.get('essay')
  if (!offer) changed()
  const binding = await managed.binding()
  const selected = await selection(ctx)
  if (!selected) changed()
  const scope = digest([binding, selected, offer])
  const guard = async () => {
    if (!isDeepStrictEqual(selected, await selection(ctx)) || offer !== catalog.get('essay')) changed()
  }
  await guard()
  return { offer, binding, scope, vault: selected.root, guard }
}

async function plan(ctx, input) {
  const { operation, major, prompt, target, avoid_titles, scope } = input ?? {}
  if (operation !== essayOperation || major !== 1 || !line(prompt) || [...prompt].length > 200 ||
      !Array.isArray(avoid_titles) || avoid_titles.length > 100 || !avoid_titles.every(t => line(t) && t.trim()) ||
      !isDeepStrictEqual(input, { operation, major, prompt, target, avoid_titles, scope })) {
    throw new HttpError(400, 'essay_input', '请输入单行写作方向（最多 200 字）和最多 100 个避重标题')
  }
  const state = await form(ctx)
  const { binding, offer, guard } = state
  if (state.scope !== scope || !offer.delivery_targets.includes(target)) changed()
  const intent = { operation, major, offer_revision: offer.offer_revision, delivery_target: target,
    input: { prompt }, options: { avoid_titles } }
  const requestId = randomUUID()
  if (Buffer.byteLength(JSON.stringify({ ...intent, plan_id: '0'.repeat(32), request_id: requestId })) > 4096) {
    throw new HttpError(400, 'essay_size', '短文请求超过 4096 字节，请减少标题或缩短方向')
  }
  const expires = ctx.now().getTime() + 300000
  const { status, body } = await ctx.services.managed.request(binding, '/v1/plans', { method: 'POST', json: intent, guard })
  if (status !== 200 || typeof body?.plan_id !== 'string' || !/^[a-f0-9]{32}$/.test(body.plan_id) ||
      typeof body.plan_digest !== 'string' || !/^[a-f0-9]{64}$/.test(body.plan_digest) ||
      !isDeepStrictEqual(body, { ...intent, plan_id: body.plan_id, plan_digest: body.plan_digest,
        disclosures: body.disclosures, outputs, retention: 'until_manual_removal', expires_in_seconds: 300 })) changed()
  await guard()
  return { ...state, requestId, intent, body, expires }
}

async function submit(ctx, card, extra) {
  const { catalog, managed } = ctx.services
  const { requestId, binding, intent, body, vault, offer, expires } = card
  async function current() {
    await card.guard()
    if (ctx.now().getTime() >= expires) changed()
  }
  async function post(path, json, beforeSend) {
    await catalog.refresh()
    return managed.request(binding, path, { method: 'POST', json, guard: async () => {
      await current()
      if (beforeSend) await beforeSend(current)
    } })
  }
  const confirmation = await post('/v1/plans/' + body.plan_id + '/confirm', { approved: true, plan_digest: body.plan_digest })
  if (confirmation.status !== 200 || confirmation.body?.state !== 'confirmed') changed()
  const record = { created: ctx.now().getTime(), id: requestId, binding, vault, target: intent.delivery_target,
    operation: essayOperation, major: 1, revision: offer.offer_revision, destination: offer.destination,
    prompt: intent.input.prompt, status: 'submission_unknown', ...extra }
  return publicRun(await sendOnce(ctx, record, before => post('/v1/runs',
    { ...intent, plan_id: body.plan_id, request_id: requestId }, before)))
}

export async function submitEssay(ctx, recentTitles, { prompt, target, record, guard: extra }) {
  const { scope, vault, guard, binding } = await form(ctx)
  const titles = (await runInVault(vault, async () => recentTitles(ctx, localDate(ctx.now()), await essayHistory(ctx, binding)))).filter(line)
  await guard()
  // 单次请求有大小上限，标题太多时先舍弃最早的。
  while (Buffer.byteLength(JSON.stringify(titles)) > 2800) titles.pop()
  const card = await plan(ctx, { operation: essayOperation, major: 1, prompt: typeof prompt === 'string' ? prompt.trim() : prompt, target,
    avoid_titles: titles, scope })
  return submit(ctx, { ...card, guard: async () => { await card.guard(); await extra?.() } }, record)
}

export function registerEssays(router, ctx) {
  router.get(root + '/:id', req => queryTranscription(ctx, req.params.id, essayOperation))
  router.post(root + '/:id/recheck', req => queryTranscription(ctx, req.params.id, essayOperation, { recheck: true }))
  router.post(root + '/:id/cancel', async req => {
    if (!isDeepStrictEqual(await req.json(), {})) changed()
    return cancelRun(ctx, req.params.id, essayOperation)
  })
  router.post(root + '/:id/retry', async req => {
    const input = await req.json()
    if (!Number.isSafeInteger(input?.attempt) || Object.keys(input).length !== 1) changed()
    return retryManagedRun(ctx, req.params.id, input.attempt, essayOperation)
  })
}
