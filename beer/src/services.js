// 服务开关属于本机 Profile。磁盘仅保存连接偏好，不保存任何凭据。
// 跨请求共用一个快照，让面板、工具和后台任务同时看到设置变更。
import { createHash } from 'node:crypto'
import { HttpError } from './http/router.js'

const endpoints = {
  home: 'homeApiBase',
  reminder: 'reminderApiBase',
  opencode: 'opencodeGoBase',
  rin: 'rinApiBase',
}
const serviceOf = {
  'home-api-key': 'home',
  'reminder-api-key': 'reminder',
  'opencode-go-api-key': 'opencode',
  'rin-admin-username': 'rin',
  'rin-admin-password': 'rin',
}

export function secretAccount(name, base) {
  return name + '@' + createHash('sha256').update(base).digest('hex')
}

function address(value) {
  if (typeof value === 'string' && /^https?:\/\//i.test(value.trim())) {
    try {
      const url = new URL(value)
      if (!url.username && !url.password && !/[?#]/.test(url.href)) return url.href.replace(/\/+$/, '')
    } catch {}
  }
  throw new HttpError(400, 'service_address', '请填写 http 或 https 服务地址，不含账号、密码、查询参数或片段')
}

export function createServices(config, store, state) {
  const listeners = new Set()
  const requests = new Map()
  let saved = state.getSync('services') ?? {}
  let vault = state.getSync('vault')?.path
  let capabilities
  let enabled
  function refresh() {
    const web = saved.web?.enabled ?? config.webCapture
    const active = { web, autoAdvanceSchedule: false, autoSyncRecordings: false }
    const requested = { web }
    for (const [name, key] of Object.entries(endpoints)) {
      const service = saved[name]
      const base = service?.base ?? config[key]
      config[key] = base ? address(base) : ''
      requested[name] = !!base && (service?.enabled ?? true)
      // 显式注入的地址沿用原接口。面板开通的服务需等本机凭据齐备再注册工具。
      active[name] = requested[name] && (service?.ready ?? true)
    }
    const local = saved.vaults?.[vault]
    active.autoAdvanceSchedule = local?.autoAdvanceSchedule === true
    // 即使库相同，换了 Home 也要重新交接入库权限。
    active.autoSyncRecordings = active.home && local?.autoSyncRecordings === config.homeApiBase
    capabilities = Object.freeze(active)
    enabled = Object.freeze(requested)
    for (const listener of listeners) listener(capabilities)
  }
  refresh()

  // 设置可能来自多个窗口。同一时刻只有一项变更能提交到本机状态。
  let tail = Promise.resolve()
  function serialize(fn) {
    const next = tail.then(fn)
    tail = next.catch(() => {})
    return next
  }
  async function commit(name, value) {
    const next = { ...saved, [name]: value }
    await state.set('services', next)
    saved = next
    requests.get(name)?.abort()
    requests.delete(name)
    refresh()
  }
  async function checkReady(name, base) {
    for (const [key, service] of Object.entries(serviceOf)) {
      if (service !== name) continue
      try {
        if (!await store.get(secretAccount(key, base))) return false
      } catch { return false }
    }
    return true
  }
  const account = key => secretAccount(key, config[endpoints[serviceOf[key]]])
  return {
    signal(name, timeout) {
      if (!capabilities[name]) throw new HttpError(503, 'service_disabled', '当前连接未启用')
      if (!requests.has(name)) requests.set(name, new AbortController())
      return AbortSignal.any([requests.get(name).signal, AbortSignal.timeout(timeout)])
    },
    get capabilities() { return capabilities },
    get enabled() { return enabled },
    onCapabilitiesChanged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    selectVault(path) {
      return serialize(async () => {
        await state.set('vault', { path })
        vault = path
        refresh()
      })
    },
    configure(name, { enabled, base, vaultPath }) {
      return serialize(async () => {
        if (typeof enabled !== 'boolean') throw new HttpError(400, 'service_enabled', '请选择启用或停用')
        if (name === 'autoAdvanceSchedule' || name === 'autoSyncRecordings') {
          if (!vault || (vaultPath !== undefined && vaultPath !== vault)) {
            throw new HttpError(409, 'vault_changed', '请核对当前资料库后重试')
          }
          if (name === 'autoSyncRecordings' && enabled && !capabilities.home) {
            throw new HttpError(409, 'home_disabled', '请先连接 Home')
          }
          const value = name === 'autoSyncRecordings' && enabled ? config.homeApiBase : enabled
          const local = { ...saved.vaults?.[vault], [name]: value }
          return commit('vaults', { ...saved.vaults, [vault]: local })
        }
        if (name === 'web') return commit(name, { enabled })
        if (!Object.hasOwn(endpoints, name)) throw new HttpError(404, 'service_unknown', '没有这个服务')
        const target = base === undefined ? config[endpoints[name]] : address(base)
        if (enabled && !target) throw new HttpError(400, 'service_address', '请先填写服务地址')
        const ready = enabled && await checkReady(name, target)
        await commit(name, { base: target, enabled, ready })
      })
    },
    async status(key) {
      if (!enabled[serviceOf[key]]) return 'missing'
      try {
        return (await store.get(account(key))) ? 'present' : 'missing'
      } catch {
        return 'error'
      }
    },
    secrets: {
      async get(key) {
        if (!capabilities[serviceOf[key]]) return undefined
        const snapshot = capabilities
        const value = await store.get(account(key))
        return snapshot === capabilities ? value : undefined
      },
      set(key, value, base) {
        return serialize(async () => {
          const service = serviceOf[key]
          const target = config[endpoints[service]]
          if (!enabled[service] || (base !== undefined && address(base) !== target)) {
            throw new HttpError(409, 'service_changed', '连接已停用或地址已变，请核对地址再保存凭据')
          }
          try {
            await store.set(account(key), value)
          } catch {
            throw new HttpError(500, 'keychain_write_failed', '写入钥匙串失败，请检查本机钥匙串后重试')
          }
          const ready = await checkReady(service, target)
          await commit(service, { base: target, enabled: true, ready })
        })
      },
    },
  }
}
