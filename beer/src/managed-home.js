import { withProfileLock } from './directory-lock.js'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createManagedCatalog } from './managed-catalog.js'
import { HttpError } from './http/router.js'

function origin(value) {
  if (typeof value === 'string' && /^https:\/\/[a-z0-9.\-:[\]]+\/?$/i.test(value)) {
    try { return new URL(value).origin } catch {}
  }
  throw new HttpError(400, 'managed_address', '请填写托管 Home 的 HTTPS 地址，只含主机和可选端口')
}

const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value)
const token = value => typeof value === 'string' && /^[a-zA-Z0-9._~+/-]{1,256}=*$/.test(value)
const seconds = (n, max) => Number.isSafeInteger(n) && n > 0 && n <= max

// 仅标记身份已通过后，业务请求自身的网络或正文解析失败。
export class BusinessResponseError extends HttpError {}

function invalid(ErrorType = HttpError) {
  throw new ErrorType(502, 'managed_invalid', '托管 Home 的身份或响应不匹配，请核对地址和管理台')
}

async function errorCode(res) {
  try {
    if (Number(res.headers.get('content-length') ?? 0) <= 4096) {
      const { code } = await res.json()
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code
    }
  } catch {}
  await res.body?.cancel().catch(() => {})
}

// 托管入口独立于旧 Home。只允许设置面板发起配对，凭据留在服务端。
export function createManagedHome({ fetch = globalThis.fetch, now = () => new Date(), root, state, secrets, account, onIdentity }) {
  async function request(base, path, { body, credential, method = 'POST', etag, upload, stream, range, signal, business } = {}) {
    const url = origin(base) + path
    try {
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw new Error()
      const timeout = AbortSignal.timeout(upload?.timeout ?? (range ? 6 * 3600_000 : upload || stream ? 300_000 : 10_000))
      const headers = {}
      if (credential) headers.authorization = 'Bearer ' + credential
      if (etag) headers['if-none-match'] = etag
      if (range) headers.range = range
      if (body) headers['content-type'] = 'application/json'
      if (upload) {
        headers['content-type'] = 'application/octet-stream'
        headers['x-plan-id'] = upload.plan
        headers['x-request-id'] = upload.id
      }
      const res = await fetch(url, {
        method, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers, ...(upload ? { body: upload.bytes, duplex: 'half' } : { body: body && JSON.stringify(body) }),
      })
      if (business) {
        if (upload && res.status === 503) {
          const error = await res.json()
          return { status: 503, archiveUnavailable: error?.code === 'ARCHIVE_UNAVAILABLE' && error.retryable === true }
        }
        if (!res.ok) {
          // 只取稳定的错误码，不把网关原文带进界面。
          const code = await errorCode(res)
          return code ? { status: res.status, code } : { status: res.status }
        }
        if (stream) return { status: res.status, body: res.body, media: res.headers.get('content-type'),
          size: res.headers.get('content-length'), checksum: res.headers.get('x-content-sha256'), range: res.headers.get('content-range') }
        return { status: res.status, body: await res.json() }
      }
      const empty = method === 'GET' && [304, 401, 403].includes(res.status)
      return { status: res.status, body: empty ? undefined : await res.json(),
        retry: Number(res.headers.get('retry-after')), etag: res.headers.get('etag'),
        cacheControl: res.headers.get('cache-control') }
    } catch (error) {
      const ErrorType = business ? BusinessResponseError : HttpError
      if (error instanceof SyntaxError) invalid(ErrorType)
      throw new ErrorType(502, 'managed_unavailable', '无法核验托管 Home，请检查网络、地址和证书')
    }
  }

  const clock = () => now().getTime()
  let pending
  function changed() {
    throw new HttpError(409, 'managed_changed', '配对已变更或中断，请重新打开设置并核对管理台')
  }
  async function read(link) {
    try { return await secrets.get(account(link)) } catch {
      throw new HttpError(503, 'managed_keychain', '无法访问钥匙串，请检查本机设置')
    }
  }

  async function start(input) {
    const base = origin(input?.base)
    if (await state.get('managed')) changed()
    pending = undefined
    const generation = randomUUID()
    await read({ base, generation })
    const sent = clock()
    const { status, body } = await request(base, '/v1/pairings', { body: { app: 'beer', device: 'Beer' } })
    if (status !== 201 || !id(body?.home_id) || !id(body.pairing_id) || !token(body.proof) ||
        [body.home_id, body.pairing_id, body.check_code].includes(body.proof) ||
        !seconds(body.expires_in_seconds, 300) || !seconds(body.interval_seconds, 300) ||
        typeof body.check_code !== 'string' || !/^\d{3}-\d{3}$/.test(body.check_code)) invalid()
    const view = { state: 'pending', base, homeId: body.home_id, checkCode: body.check_code, pairingId: body.pairing_id }
    pending = { view, generation, proof: body.proof, expires: sent + body.expires_in_seconds * 1000, interval: body.interval_seconds }
    return wait(pending)
  }

  function wait(attempt) {
    pending = attempt
    pending.next = clock() + pending.interval * 1000
    return { ...pending.view, retryAfter: pending.interval }
  }

  async function poll(input) {
    if (await state.get('managed')) changed()
    const attempt = pending
    if (!attempt || input?.base !== attempt.view.base || input.homeId !== attempt.view.homeId ||
        input.pairingId !== attempt.view.pairingId) changed()
    const { view, proof, expires, next } = attempt
    pending = undefined // 只有明确未领取时才允许再试，断线也不能重放
    if (clock() >= expires) return { state: 'expired' }
    if (clock() < next) {
      pending = attempt
      return { ...view, retryAfter: Math.ceil((next - clock()) / 1000) }
    }
    await read({ base: view.base, generation: attempt.generation })
    const { status, body, retry } = await request(view.base, '/v1/pairings/' + view.pairingId + '/exchange', { credential: proof })
    const slow = status === 429 && body?.code === 'SLOW_DOWN'
    if ((slow || (status === 409 && body?.code === 'PENDING')) && body.retryable === true) {
      attempt.interval = Math.max(attempt.interval + (slow ? 5 : 0), retry || 0)
      if (seconds(attempt.interval, 300)) return wait(attempt)
    }
    if (status === 403 && body?.code === 'DENIED') return { state: 'denied' }
    if (status === 410 && body?.code === 'EXPIRED') return { state: 'expired' }
    if (status !== 200 || !id(body?.device_id) || body.device_id === proof) invalid()
    const link = { base: view.base, homeId: view.homeId, deviceId: body.device_id, generation: attempt.generation }
    const record = issued(link, body)
    const result = await verify(link, record)
    await write(link, record)
    await state.set('managed', link)
    catalog.identify(link, result.targets)
    return result
  }

  function issued(link, body) {
    if (body?.home_id !== link.homeId || body.device_id !== link.deviceId || body.app !== 'beer' ||
        !token(body.session) || [link.homeId, link.deviceId].includes(body.session)) invalid()
    return { ...link, session: body.session }
  }

  async function verify(link, record) {
    const { status, body } = await request(link.base, '/v1/identity', { method: 'GET', credential: record.session })
    if (status === 401 || status === 403) return invalidate(link)
    if (status !== 200) invalid()
    if (body?.role !== 'device' || body.app !== 'beer' || body.home_id !== link.homeId ||
        body.device_id !== link.deviceId || !Array.isArray(body.targets) || !body.targets.every(id) ||
        body.targets.includes(record.session) ||
        body.targets.length > 16 || new Set(body.targets).size !== body.targets.length) {
      return invalidate(link, invalid)
    }
    await onIdentity?.(link, body.targets.toSorted())
    return { ...view(link), state: 'paired', targets: body.targets }
  }

  async function invalidate(link, fail = unauthorized) {
    await write(link, { state: 'invalid' })
    fail()
  }

  function unauthorized() {
    throw new HttpError(401, 'managed_unauthorized', '设备授权已失效，请核对管理台后断开并重新配对')
  }

  async function write(link, record) {
    // 托管连接锁内先撤回写库授权。钥匙串失败时，仍可读的旧会话不能恢复自动领取。
    if (record.state === 'invalid' || record.state === 'disconnected') await onIdentity?.(link, null)
    try {
      const value = JSON.stringify(record)
      await secrets.set(account(link), value)
      if (await secrets.get(account(link)) === value) return
    } catch {}
    throw new HttpError(503, 'managed_write', '钥匙串保存失败，请在管理台核对并撤销本次授权')
  }

  function view(link) {
    if (!link) return { state: 'unset' }
    const { base, homeId, deviceId } = link
    if (origin(base) !== base || !id(homeId) || !id(deviceId) || !id(link.generation)) invalid()
    return { state: 'saved', base, homeId, deviceId }
  }

  async function check(input) {
    const link = await state.get('managed')
    if (!link || !input || !matches(link, input)) changed()
    try {
      const identity = await verify(link, await credentials(link))
      catalog.identify(link, identity.targets)
      return identity
    } catch (error) {
      catalog.failed(error)
      throw error
    }
  }

  async function credentials(link) {
    let record
    const raw = await read(link)
    try { record = JSON.parse(raw) } catch {}
    if (record?.state) unauthorized()
    if (!record || !matches(link, record) || record.generation !== link.generation || !token(record.session)) {
      throw new HttpError(503, 'managed_keychain', '无法读取已配对设备，请核对钥匙串和管理台')
    }
    return record
  }

  async function forget(input) {
    const link = await state.get('managed')
    if (link) {
      if (!input || !matches(link, input)) changed()
      catalog.reset('unset')
      await write(link, { state: 'disconnected' })
      await state.set('managed', null)
    } else if (!pending || pending.view.base !== input?.base || input.homeId !== pending.view.homeId ||
        pending.view.pairingId !== input.pairingId) changed()
    pending = undefined
    return { state: 'unset' }
  }

  function matches(link, input) {
    return link.base === input.base && link.homeId === input.homeId && link.deviceId === input.deviceId
  }
  async function status() {
    const link = await state.get('managed')
    if (pending && !link && pending.expires > clock()) {
      return { ...pending.view, retryAfter: Math.max(0, Math.ceil((pending.next - clock()) / 1000)) }
    }
    return view(link)
  }

  // 锁内才读取并核对当前绑定，直至身份核验及钥匙串、状态写入全部结束。
  const run = action => input => withProfileLock(join(root, 'managed-lock'), () => action(input), () => {
    throw new HttpError(409, 'managed_busy', '其他窗口正在处理托管连接，请稍后重新核对')
  })
  const readCatalog = run(async consume => {
    const link = await state.get('managed')
    if (!link) return consume()
    view(link)
    const record = await credentials(link)
    const identity = await verify(link, record)
    return consume(link, identity.targets, async etag => {
      const result = await request(link.base, '/v1/capabilities', { method: 'GET', credential: record.session, etag })
      if (result.status === 401) await onIdentity?.(link, null)
      return result
    })
  })
  // 空白安装只读本地状态，避免为轮询建锁。存在绑定时仍在锁内重读。
  const catalog = createManagedCatalog(async consume =>
    await state.get('managed') ? readCatalog(consume) : consume())
  // 所有业务请求和配对共用 Profile 锁。调用方只能传业务路径，不能提供地址、凭据或重定向策略。
  const authorized = run(async ({ expected, send }) => {
    const link = await state.get('managed')
    if (!link || (send && (!expected || !matches(link, expected) || expected.generation !== link.generation))) changed()
    view(link)
    let record, identity
    try {
      record = await credentials(link)
      identity = await verify(link, record)
      catalog.identify(link, identity.targets)
    } catch (error) {
      catalog.failed(error)
      throw error
    }
    const current = { base: link.base, homeId: link.homeId, deviceId: link.deviceId,
      generation: link.generation, targets: identity.targets.toSorted() }
    if (!send) return current
    if (JSON.stringify(current.targets) !== JSON.stringify(expected.targets)) changed()
    const result = await send(link.base, record.session)
    if (result.status === 401) {
      catalog.failed(result)
      await onIdentity?.(link, null)
    }
    return result
  })
  async function business(expected, path, { method = 'GET', json, stream, range, signal, upload, guard } = {}) {
    const history = method === 'GET' && typeof path === 'string' &&
      /^\/v1\/history(?:\?offset=\d{1,12}&limit=50|\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}(?:\/audio)?)$/.test(path)
    if (typeof path !== 'string' || (!history &&
        !/^\/v1\/(?:plans|files|runs|deliveries|artifacts)(?:\/[a-zA-Z0-9_-]+)*(?:\?(?:request_id|target)=[a-zA-Z0-9_.-]+)?$/.test(path))
        || !['GET', 'POST'].includes(method)) invalid()
    const result = await authorized({ expected, send: async (base, credential) => {
      await guard?.()
      const start = () => request(base, path, { method, body: json, credential, stream, range, signal, upload, business: true })
      // 大文件可能传几十分钟。凭据取出后就释放连接锁，不挡住其他查询。
      return upload ? { start } : start()
    } }).then(async result => {
      if (!result.start) return result
      const response = await result.start()
      if (response.status === 401) catalog.failed(response)
      return response
    })
    // 提交单项失权时仅刷新可用操作。读取某件交付被拒不代表设备断线。
    if (result.status === 403 && method === 'POST' && /^\/v1\/(plans|files|runs)\b/.test(path)) {
      await catalog.refresh()
    }
    return result
  }
  return { catalog, binding: () => authorized({}), request: business, start: run(start), poll: run(poll), check: run(check), forget: run(forget),
    status }
}
