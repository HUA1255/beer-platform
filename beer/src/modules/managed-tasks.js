import { runEssays } from './daily-essay.js'
import { registerSummaries, runSummaries, summaryRows } from './managed-summaries.js'
import { linkRows, registerManagedLinks } from './managed-links.js'
import { checkWriter, chooseAutomatic, enableByDefault, enableWriter, stopWriter } from './managed-writer.js'
import { HttpError } from '../http/router.js'
import { publicRun, transcriptionRecords } from './managed-transcriptions.js'

const root = '/managed/tasks'
function changed() {
  throw new HttpError(409, 'delivery_changed', '交付、设备或资料库已变化，请刷新后重试')
}

// 没能自动存入的条目和原因，只在内存里。隔一段时间再试，不影响其他条目。
const problems = new WeakMap()
const retryAfter = 10 * 60_000

export async function listTasks(ctx) {
  const targets = []
  const generation = ctx.state.getSync('managed')?.generation
  const vault = ctx.state.getSync('vault')
  const rows = (await transcriptionRecords(ctx, true)).map(publicRun)
  rows.push(...await linkRows(ctx), ...await summaryRows(ctx))
  let warning, binding
  try {
    binding = await ctx.services.managed.binding()
    for (const target of binding.targets) {
      const { scope, deliveries } = await ctx.services.deliveries.list(target)
      targets.push({ target, scope })
      for (const item of deliveries) {
        const local = rows.find(r => r.target === target && r.runId === item.run_id && !r.deliveryId)
        // 交付只在封存成功后可见。管理员再交付按自己的目标、交付编号单列。
        const row = { target, runId: item.run_id, deliveryId: item.delivery_id,
          delivery: item.status, local: item.local, status: 'succeeded',
          problem: item.local?.status === 'acknowledged' ? undefined : problems.get(ctx)?.get(item.delivery_id)?.message }
        // 分支进度来自运行查询，不由待交付清单改写。
        if (['link.organize', 'video.transcribe'].includes(local?.operation)) row.status = local.status
        if (local) Object.assign(local, row)
        else rows.push(row)
      }
    }
  } catch (error) {
    warning = error instanceof HttpError ? error.message : '暂时读不到 Home 的任务，请稍后重试'
  }
  // 随任务一起要的摘要跟在原任务下面。
  for (const summary of rows.filter(r => r.origin)) {
    const parent = rows.find(r => r.id === summary.origin)
    if (!parent) continue
    parent.summary = summary
    rows.splice(rows.indexOf(summary), 1)
  }
  rows.sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || (a.index ?? 0) - (b.index ?? 0))
  const selectedVault = ctx.state.getSync('vault')
  if (generation !== ctx.state.getSync('managed')?.generation || vault?.path !== selectedVault?.path ||
      vault?.selectionId !== selectedVault?.selectionId) changed()
  const { grant: stopped, automatic: active, released } = ctx.services.receiving()
  const automatic = active?.target
  const releasePending = !automatic && !released && stopped?.generation === generation ? stopped?.target : undefined
  const grantId = automatic || releasePending ? stopped.id : undefined
  return { rows, targets, warning, grantId, base: binding?.base, deviceId: binding?.deviceId, automatic, releasePending }
}

async function selected(ctx, { target, scope }) {
  if (typeof target !== 'string' || typeof scope !== 'string') changed()
  const current = await ctx.services.deliveries.list(target)
  if (!scope || current.scope !== scope) changed()
  return current.deliveries
}

export function register(router, ctx) {
  registerManagedLinks(router, ctx)
  registerSummaries(router, ctx)
  router.get(root, () => listTasks(ctx))
  router.put(root + '/automatic', async req => {
    const input = await req.json()
    if (input?.enabled === false) {
      const { grant } = ctx.services.receiving()
      if (input.grantId !== undefined && input.grantId !== grant?.id) changed()
      await chooseAutomatic(ctx, false)
      await stopWriter(ctx, grant)
      return { enabled: false }
    }
    if (input?.enabled !== true) throw new HttpError(400, 'delivery_automatic', '请选择打开或关闭自动存入')
    const binding = await ctx.services.managed.binding()
    const { selectionId } = await ctx.state.get('vault') ?? {}
    await selected(ctx, input)
    const { target, scope } = input
    await enableWriter(ctx, binding, { target, scope, selectionId })
    await chooseAutomatic(ctx, true)
    return { enabled: true, target }
  })
  router.post(root + '/essay', async req => {
    const input = await req.json()
    const item = (await selected(ctx, input)).find(row => row.delivery_id === input.deliveryId)
    if (!item) changed()
    return ctx.services.deliveries.essay(input.scope, item)
  })
  router.post(root + '/minutes', async req => {
    const input = await req.json()
    const item = (await selected(ctx, input)).find(row => row.delivery_id === input.deliveryId)
    if (!item) changed()
    return ctx.services.deliveries.minutes(input.scope, item)
  })
  router.post(root + '/receive', async req => {
    const input = await req.json()
    if (typeof input?.deliveryId !== 'string') changed()
    const item = (await selected(ctx, input)).find(row => row.delivery_id === input.deliveryId)
    if (!item) changed()
    const local = await ctx.services.deliveries.receive(input.scope, item)
    problems.get(ctx)?.delete(item.delivery_id)
    if (local.status === 'acknowledged') void runSummaries(ctx)
    return local
  })
}

// 只由宿主启动。面板刷新和目录轮询不触发领取。
// 写入资格、资料库或网络出问题时整轮停下，下一轮再来。其他问题只搁置这一条。
const wholeRound = ['delivery_stopped', 'delivery_writer', 'vault_changed', 'vault_unset', 'vault_missing', 'delivery_changed', 'delivery_busy',
  'delivery_target']
const stopsRound = ({ code }) => wholeRound.includes(code) || (code?.startsWith('managed_') && code !== 'managed_invalid')

export function startManagedReceiving(ctx) {
  let running, controller, current, tried
  const held = new Map()
  problems.set(ctx, held)
  async function check(grant, signal) {
    await checkWriter(ctx, await ctx.services.managed.binding(), grant, { signal })
    const rows = await selected(ctx, grant)
    if (grant.id !== ctx.services.automaticGrant()?.id) return
    const checked = new Map()
    for (const item of rows) {
      signal.throwIfAborted()
      if (item.local?.status === 'acknowledged' || held.get(item.delivery_id)?.until > ctx.now().getTime() ||
          (item.status === 'acknowledged' && item.local?.status !== 'pending_ack')) continue
      try {
        await ctx.services.deliveries.receive(grant.scope, item, { signal, grant, checked })
        held.delete(item.delivery_id)
      } catch (error) {
        if (signal.aborted || stopsRound(error)) throw error
        // 暂时查不到提交结果，或等用户切换资料库的，下一轮就再试。
        const wait = ['delivery_unresolved', 'delivery_elsewhere'].includes(error.code) ? 0 : retryAfter
        held.set(item.delivery_id, { until: ctx.now().getTime() + wait,
          message: error instanceof HttpError ? error.message : '读写素材库出错，稍后自动再试' })
      }
    }
  }
  function tick() {
    const received = automatic()
    return Promise.resolve(received).then(() => stopped ? undefined : Promise.all([runSummaries(ctx), runEssays(ctx)]))
  }
  let stopped = false
  function automatic() {
    const grant = ctx.services.automaticGrant()
    if (current !== grant?.id) {
      controller?.abort()
      current = grant?.id
    }
    if (running) return running
    if (!grant) {
      if (tried > ctx.now().getTime()) return
      running = enableByDefault(ctx).then(() => true, error => {
        // 其他设备占用时隔一段时间再看，没连上时下一轮就试。
        if (error.code === 'delivery_writer_denied') tried = ctx.now().getTime() + retryAfter
      }).finally(() => { running = undefined })
      return running.then(() => ctx.services.automaticGrant() && !stopped ? automatic() : undefined)
    }
    controller = new AbortController()
    const { signal } = controller
    running = check(grant, signal).catch(async error => {
      if (error.code === 'delivery_writer' && grant.id === ctx.services.automaticGrant()?.id) {
        await stopWriter(ctx, grant).catch(() => console.error('[beer] 自动存入停用失败'))
      }
      if (!signal.aborted && grant.id === ctx.services.automaticGrant()?.id) console.error('[beer] 自动存入未完成，稍后再试')
    }).finally(() => { running = undefined })
    return running
  }
  const unsubscribe = ctx.onCapabilitiesChanged(tick)
  const timer = setInterval(tick, 30_000).unref()
  return { ready: tick(), stop() {
    stopped = true
    unsubscribe()
    clearInterval(timer)
    controller?.abort()
    return running
  } }
}
