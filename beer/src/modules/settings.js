// 本机连接设置。只返回地址、启停和凭据状态。
import { HttpError } from '../http/router.js'
import { PUBLIC_CONFIG_KEYS } from '../config.js'
import { SECRET_NAMES } from '../secrets.js'
import { RIN_SECRET_NAMES, forgetRinSession } from './publish.js'

export function register(router, ctx) {
  router.post('/settings/managed/start', async req => ctx.services.managed.start(await req.json()))
  router.post('/settings/managed/poll', async req => {
    const result = await ctx.services.managed.poll(await req.json())
    // 配对完马上打开自动存入，不等下一轮。
    if (result.state === 'paired') ctx.services.refresh()
    return result
  })
  router.post('/settings/managed/check', async req => ctx.services.managed.check(await req.json()))
  router.post('/settings/managed/forget', async req => ctx.services.managed.forget(await req.json()))
  router.post('/settings/managed/catalog', () => ctx.services.catalog.refresh())
  router.get('/capabilities', async () => ctx.capabilities)
  router.put('/settings/services/:name', async req => {
    await ctx.services.configure(req.params.name, await req.json() ?? {})
    if (req.params.name === 'rin') forgetRinSession(ctx)
    return { capabilities: ctx.capabilities }
  })

  router.get('/settings', async () => {
    const config = {}
    for (const key of PUBLIC_CONFIG_KEYS) config[key] = ctx.config[key]
    const pairs = await Promise.all(SECRET_NAMES.map(async key => [key, await ctx.services.status(key)]))
    return { config, managed: await ctx.services.managed.status(), capabilities: ctx.capabilities, enabled: ctx.services.enabled, secrets: Object.fromEntries(pairs) }
  })

  router.put('/settings/secrets/:name', async req => {
    const name = req.params.name
    if (!SECRET_NAMES.includes(name)) throw new HttpError(404, 'secret_unknown', `没有这个密钥：${name}`)
    const body = (await req.json()) ?? {}
    const value = validSecret(body.value)
    await ctx.secrets.set(name, value, body.base)
    if (RIN_SECRET_NAMES.includes(name)) forgetRinSession(ctx)
    return { name, status: 'present' }
  })
}

/** 密钥值：必须是字符串，去掉首尾空白后不能为空，不能含换行等控制字符。存去掉首尾空白后的值。 */
function validSecret(value) {
  if (typeof value !== 'string') throw new HttpError(400, 'secret_invalid', '密钥要填一段文字')
  const trimmed = value.trim()
  if (!trimmed) throw new HttpError(400, 'secret_invalid', '密钥不能为空')
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new HttpError(400, 'secret_invalid', '密钥不能含换行、制表符等控制字符')
  return trimmed
}
