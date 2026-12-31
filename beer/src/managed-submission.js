import { randomUUID } from 'node:crypto'

// 先记下正在提交，再发出。只有明确尚未发出时才按原状态回滚，避免覆盖并发更新。
export async function stageBeforeSend(ctx, save, previous, next, recheck, changed) {
  if (await save(ctx, previous, next) !== next) changed()
  try {
    await recheck()
  } catch (error) {
    await save(ctx, next, previous)
    throw error
  }
  return next
}

export function validRunControl(record, body) {
  const at = body.cancel_requested_at
  if (body.retryable && body.status !== 'failed') return false
  if (record.cancelRequestedAt !== undefined && record.cancelRequestedAt !== at) return false
  return at === undefined || (Number.isFinite(at) && at > 0 && ['waiting', 'cancelled'].includes(body.status))
}

export const summaryKey = id => 'summary-' + id

/** 记下“入库后生成摘要”。origin 是原提交的请求号，path 是已有素材的文件夹。type 为 null 时自动判断。 */
export async function wantSummary(ctx, { origin, path, target, type, destination, binding, vault, title }) {
  const record = { id: randomUUID(), uploadId: randomUUID(), created: ctx.now().getTime(), operation: 'text.summarize', major: 1,
    status: 'wanted', origin, path, target, type, destination, binding, vault, title }
  await ctx.state.set(summaryKey(record.id), record, { flush: true })
  return record
}
