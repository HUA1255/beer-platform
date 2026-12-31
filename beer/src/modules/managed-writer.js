import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { withProfileLock } from '../directory-lock.js'
import { HttpError } from '../http/router.js'

async function writer(ctx, binding, grant, action, options) {
  const json = { target: grant.target, grant_id: grant.id, action }
  const { status, body } = await ctx.services.managed.request(binding, '/v1/deliveries/writer',
    { method: 'POST', json, ...options })
  if (status !== 200 || body?.grant_id !== grant.id || body.target !== grant.target ||
      body.state !== (action === 'release' ? 'released' : 'active')) {
    const denied = action === 'acquire' && [401, 403, 404, 409].includes(status)
    throw new HttpError(409, denied ? 'delivery_writer_denied' : 'delivery_writer', status === 404
      ? 'Home 版本太旧，请先升级'
      : '另一台设备正在自动存入这个目标，请先在那台设备上关闭')
  }
  if (action === 'release') await ctx.services.confirmRelease(grant)
}

// 同一 Profile 的第二个启用请求不能把正在申请的授权当作崩溃遗留。停用可随时抢先撤回本地许可。
export function enableWriter(ctx, binding, selection) {
  return withProfileLock(join(ctx.config.root, 'managed-writer-lock'), () => acquire(ctx, binding, selection), () => {
    throw new HttpError(409, 'delivery_busy', '其他窗口正在打开自动存入，请稍后重试')
  })
}

async function acquire(ctx, binding, { target, scope, selectionId }) {
  const { grant: previous, automatic, released } = ctx.services.receiving()
  if (automatic) throw new HttpError(409, 'delivery_active', '请先关闭当前的自动存入')
  const { generation, targets } = binding
  const grant = { target, scope, selectionId, generation, targets, id: randomBytes(16).toString('hex'), state: 'pending' }
  // 在申请发出前记录编号。即使丢响应或崩溃，也能用原安装释放该笔。
  if (previous?.generation === generation && !released) {
    if (!targets.includes(previous.target)) {
      throw new HttpError(409, 'delivery_writer', '原来的收件目标已不可用，请在 Home 管理台处理')
    }
    await writer(ctx, binding, previous, 'release')
  }
  await ctx.services.setReceiving(previous, grant)
  try {
    await writer(ctx, binding, grant, 'acquire')
    await ctx.services.setReceiving(grant, { ...grant, state: 'active' })
  } catch (error) {
    try {
      if (error.code !== 'delivery_writer_denied') await writer(ctx, binding, grant, 'release')
      await ctx.services.setReceiving(grant, null)
    } catch { /* 未确认释放时保留待核对编号，不能覆盖其他窗口的授权。 */ }
    throw error
  }
}

export async function checkWriter(ctx, binding, grant, options) {
  if (grant.generation !== binding.generation || grant.id !== ctx.services.automaticGrant()?.id) {
    throw new HttpError(409, 'delivery_stopped', '自动存入已停用')
  }
  await writer(ctx, binding, grant, 'check', options)
}

export async function stopWriter(ctx, grant) {
  if (!grant) return
  await ctx.services.stopReceiving(grant)
  const current = ctx.services.receiving()
  if (current.grant?.id !== grant.id || current.released) return
  // 先撤本地授权。离线时保留编号，下次打开时先释放。
  try {
    const binding = await ctx.services.managed.binding()
    if (binding.generation !== grant.generation || !binding.targets.includes(grant.target)) return
    await writer(ctx, binding, grant, 'release')
  } catch { /* 失联时可由管理员撤销设备后交接 */ }
}

const optedOut = 'managed-automatic-off'
/** 用户在设置里关掉后一直保持关闭，直到自己重新打开。 */
export const chooseAutomatic = (ctx, enabled) => ctx.state.set(optedOut, !enabled, { flush: true })

/** 配对并选好资料库后默认打开。有多个收件目标时由用户选，其他设备已占用写入资格时不抢。 */
export async function enableByDefault(ctx) {
  const { managed, deliveries, receiving } = ctx.services
  if (receiving().automatic || await ctx.state.get(optedOut) || !await ctx.state.get('managed')) return
  const { selectionId, path } = await ctx.state.get('vault') ?? {}
  if (!path) return
  const binding = await managed.binding()
  if (binding.targets.length !== 1) return
  const [target] = binding.targets
  const { scope } = await deliveries.list(target)
  if (scope) await enableWriter(ctx, binding, { target, scope, selectionId })
}
