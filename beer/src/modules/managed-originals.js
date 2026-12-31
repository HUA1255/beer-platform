// 录音原件只按运行编号从 Home 读取，不在本机留副本。只有提交录音的设备能读。
import { isDeepStrictEqual } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { HttpError } from '../http/router.js'

const root = '/managed/originals'
const reasons = {
  ORIGINAL_MISSING: [404, 'Home 和归档里都没有这份原件了'],
  ARCHIVE_UNAVAILABLE: [503, '归档暂时连不上，请稍后再试'],
  FILE_CHANGED: [409, '原件和提交时的内容不一致，已停止播放'],
  FORBIDDEN: [403, '这份录音不是本机提交的，不能播放'],
}

export async function openOriginal(ctx, runId, { binding, range, signal } = {}) {
  if (typeof runId !== 'string' || !/^[a-f0-9]{32}$/.test(runId)) throw new HttpError(400, 'original_id', '录音编号无效')
  const { managed } = ctx.services
  const result = await managed.request(binding ?? await managed.binding(), '/v1/runs/' + runId + '/original', { stream: true, range, signal })
  if (![200, 206, 416].includes(result.status)) {
    const [status, message] = reasons[result.code] ?? [503, '暂时读不到原件，请稍后再试']
    throw new HttpError(status, 'original_unavailable', message)
  }
  return result
}

/** 分段转给播放器。每段都重新核验当前连接，传完最后一块前再核对一次。 */
export async function sendAudio(ctx, req, open, fallback) {
  const controller = new AbortController()
  // 拖动时浏览器会断开旧请求，Home 那边也要停下。
  req.res.once('close', () => controller.abort())
  const asked = /^bytes=\d*-\d*$/.test(req.headers.range ?? '')
  const binding = await ctx.services.managed.binding()
  const { status, body, media, size, range } = await open(binding, { range: asked ? req.headers.range : 'bytes=0-', signal: controller.signal })
  const headers = { 'cache-control': 'no-store', 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' }
  if (status === 416) return void req.res.writeHead(416, headers).end()
  const length = Number(size)
  const type = /^(?:audio|video)\/[a-z0-9.+-]+$/.test(media) ? media : 'application/octet-stream'
  if (!body || !/^[1-9]\d*$/.test(size) || !Number.isSafeInteger(length) || (fallback && media !== fallback) ||
      (status === 206 && !/^bytes \d+-\d+\/\d+$/.test(range))) {
    await body?.cancel().catch(() => {})
    throw new HttpError(502, 'original_invalid', '录音响应不完整，请稍后再试')
  }
  const part = asked && status === 206
  req.res.writeHead(part ? 206 : 200, { ...headers, 'content-length': size, 'content-type': type, ...(part ? { 'content-range': range } : {}) })
  try {
    await pipeline(body, async function* (source) {
      let sent = 0
      for await (const chunk of source) {
        sent += chunk.length
        if (sent > length || (sent === length && !isDeepStrictEqual(binding, await ctx.services.managed.binding()))) throw Error('changed')
        yield chunk
      }
      if (sent !== length) throw Error('truncated')
    }, req.res)
  } catch (error) {
    if (!controller.signal.aborted) throw error
  }
}

export function register(router, ctx) {
  router.get(root + '/:runId', req => sendAudio(ctx, req, (binding, options) => openOriginal(ctx, req.params.runId, { binding, ...options })))
}
