// 只读历史每次重新核验当前安装，不沿用旧地址、旧授权或磁盘音频缓存。
import { HttpError } from '../http/router.js'
import { sendAudio } from './managed-originals.js'

const root = '/managed/history'
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)

function invalid() {
  throw new HttpError(502, 'history_invalid', '历史记录响应不完整，请稍后重试')
}

function itemOf(item) {
  if (!validId(item?.id) || !['recording', 'video', 'note'].includes(item.kind) ||
      typeof item.title !== 'string' || typeof item.created_at !== 'string' || typeof item.has_audio !== 'boolean') invalid()
  const { id, kind, title, created_at, has_audio } = item
  return { id, kind, title, created_at, has_audio }
}

export function register(router, ctx) {
  async function read(suffix, { binding, ...options } = {}) {
    const { managed } = ctx.services
    const result = await managed.request(binding ?? await managed.binding(), '/v1/history' + suffix, options)
    if (result.status === 403) throw new HttpError(403, 'history_forbidden', '本机未获历史记录读取权限，请联系 Home 管理员')
    if (result.status === 404) throw new HttpError(404, 'history_missing', '未找到这条历史记录或录音')
    if (![200, 206, 416].includes(result.status)) throw new HttpError(503, 'history_unavailable', '暂时无法读取历史记录，请核对托管连接后重试')
    return result
  }

  function path(req) {
    if (!validId(req.params.id)) throw new HttpError(400, 'history_id', '历史记录编号无效')
    return '/' + req.params.id
  }

  router.get(root, async req => {
    const offset = req.query.get('offset') ?? '0'
    if (!/^\d{1,12}$/.test(offset)) throw new HttpError(400, 'history_offset', '历史记录页码无效')
    const { body } = await read('?offset=' + offset + '&limit=50')
    const next = body?.next_offset
    if (!Array.isArray(body?.items) || body.items.length > 50 ||
        (next !== null && (!Number.isSafeInteger(next) || next <= Number(offset)))) invalid()
    return { items: body.items.map(itemOf), next_offset: next }
  })

  router.get(root + '/:id', async req => {
    const { body } = await read(path(req))
    const item = itemOf(body)
    if (item.id !== req.params.id) invalid()
    for (const key of ['markdown', 'srt', 'summary', 'image_text', 'note_text']) {
      if (body[key] !== null && typeof body[key] !== 'string') invalid()
      item[key] = body[key]
    }
    return item
  })

  router.get(root + '/:id/audio', req => {
    const suffix = path(req) + '/audio'
    return sendAudio(ctx, req, (binding, options) => read(suffix, { binding, stream: true, ...options }), 'application/octet-stream')
  })
}
