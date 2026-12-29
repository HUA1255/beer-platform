// 库位置：用户在宿主目录选择器里选定的 Obsidian 库根目录。
//   GET /api/beer/vault → { status: 'unset' } | { status: 'ready', path } | { status: 'missing', path }
//   PUT /api/beer/vault { path } → { status: 'ready', path }
// 只记住用户确认过的已有文件夹；不建目录、不往库里写东西。用户取消选择时面板不调用 PUT，什么都不留下。
// 其他模块用 resolveVault(ctx) 拿到可用的库根目录。
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { HttpError } from '../http/router.js'

// 面板带上打开时的资料库标识，媒体 URL 无需暴露绝对路径。此标识只用于防串库，身份由宿主校验。
export function vaultScope(path) {
  return path ? createHash('sha256').update(path).digest('hex') : 'unset'
}

export async function inPanelVault(ctx, request, action) {
  const scope = request.headers['x-beer-vault'] ?? request.query.get('beerVault')
  // 原有本机接口调用无需传标识。面板在 GET /panel 后的每个请求都绑定到这一次选库。
  if (scope == null) return action()
  const saved = await ctx.state.get('vault')
  if (scope !== vaultScope(saved?.path)) {
    throw new HttpError(409, 'vault_changed', '其他窗口已切换资料库。请保留当前草稿，再重新打开 Beer。')
  }
  return runInVault(saved?.path ?? null, action)
}

export function register(router, ctx) {
  router.get('/vault', async () => {
    const saved = await ctx.state.get('vault')
    if (!saved?.path) return { status: 'unset' }
    return { status: (await isDirectory(saved.path)) ? 'ready' : 'missing', path: saved.path }
  })

  router.put('/vault', async req => {
    const { path } = await req.json()
    if (typeof path !== 'string' || !path || !isAbsolute(path)) {
      throw new HttpError(400, 'vault_invalid', '库位置必须是绝对路径')
    }
    const normalized = resolve(path)
    if (!(await isDirectory(normalized))) {
      throw new HttpError(400, 'vault_not_found', '这个位置不存在或不是文件夹，请重新选择')
    }
    await ctx.services.selectVault(normalized)
    return { status: 'ready', path: normalized }
  })
}

// 宿主任务可跨多个 await 重取库路径。绑定一次，切库后后续操作拒绝转到新库。
// 保留同一个业务上下文，面板与工具继续共享写入锁和回执。
const activeVault = new AsyncLocalStorage()
export function runInVault(path, action) {
  return activeVault.run(path, action)
}

/** 当前可用的库根目录；没选或已不存在时抛 409，提示面板重新选库。 */
export async function resolveVault(ctx) {
  const saved = await ctx.state.get('vault')
  if (!saved?.path) throw new HttpError(409, 'vault_unset', '还没有选择 Obsidian 库')
  const expected = activeVault.getStore()
  if (expected !== undefined && expected !== saved.path) throw new HttpError(409, 'vault_changed', '资料库已切换，请在当前工作区重新操作')
  if (!(await isDirectory(saved.path))) throw new HttpError(409, 'vault_missing', '之前选的 Obsidian 库找不到了，请重新选择')
  return saved.path
}

async function isDirectory(path) {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}
