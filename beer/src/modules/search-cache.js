// 搜索用的 Markdown 读取，两种方式给出的文件和顺序完全一样：
//   scanNotes    直接扫库，每次重读全部正文。缓存核对失败时回退到它，也用来做对照测试。
//   createCache  正文留在内存。每次搜索先核对全库文件的时间戳、大小和编号，只重读变过的。
// 缓存只属于一个资料库，不监听文件，不写磁盘，重启后第一次搜索时重建。
// 访问限制和 library.js 一致：真实文件夹里的普通文件走缓存；符号链接每次都经 locate 校验、不缓存。
import { constants } from 'node:fs'
import * as nodeFs from 'node:fs/promises'
import { join, sep } from 'node:path'
import { HttpError } from '../http/router.js'
import { listFolder, readNote } from './library.js'
import { runInVault } from './vault.js'

const MAX_DEPTH = 24
const MAX_IO = 32 // 同时进行的文件操作上限，避免打开的文件太多
const isMarkdown = name => /\.md$/i.test(name)
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)

// 单个文件或文件夹自身的问题，和原扫描一样跳过。其余错误（比如打开的文件太多）说明这次核对不可信。
const SKIP_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EISDIR', 'ENAMETOOLONG', 'ERR_FS_FILE_TOO_LARGE', 'ERR_STRING_TOO_LONG'])
export const isVaultError = e => e instanceof HttpError && e.code.startsWith('vault_')
const skippable = e => (e instanceof HttpError ? !isVaultError(e) : SKIP_CODES.has(e?.code))

/** 直接扫库，返回按路径排好序的 [{ path, note }]。parse(path, content) 得到 note。 */
export async function scanNotes(ctx, roots, parse) {
  const notes = []
  for (const path of await collectMarkdown(ctx, roots.map(dir => ({ dir, depth: 0 })))) {
    let content
    try {
      content = (await readNote(ctx, path)).content
    } catch (e) {
      if (isVaultError(e)) throw e
      continue // 扫描期间被删掉 / 读不了的文件跳过，不让一次搜索整个失败
    }
    notes.push({ path, note: parse(path, content) })
  }
  return notes
}

/** 递归收集库里的 Markdown 相对路径（listFolder 已跳过 `.` 开头的隐藏项）。 */
async function collectMarkdown(ctx, stack, canSkip = e => !isVaultError(e)) {
  const files = []
  while (stack.length) {
    const { dir, depth } = stack.pop()
    if (depth > MAX_DEPTH) continue
    let listing
    try {
      listing = await listFolder(ctx, dir)
    } catch (e) {
      if (!canSkip(e)) throw e
      continue
    }
    if (!listing.exists) continue
    for (const entry of listing.entries) {
      if (entry.kind === 'folder') stack.push({ dir: entry.path, depth: depth + 1 })
      else if (isMarkdown(entry.name)) files.push(entry.path)
    }
  }
  return files.sort()
}

/** 限制同时进行的文件操作。只包最里层的操作，不能嵌套，否则会互相等待。 */
function createLimiter(max) {
  let active = 0
  const waiting = []
  return async action => {
    if (active >= max) await new Promise(resolve => waiting.push(resolve))
    else active++
    try {
      return await action()
    } finally {
      const next = waiting.shift()
      if (next) next() // 名额直接交给下一个
      else active--
    }
  }
}

// Windows 上按路径和按句柄取到的 dev 可能不同，不参与比较。
const deviceOf = info => (process.platform === 'win32' ? '' : info.dev)

/** 判断文件变没变的标记。ctime 不能随意设置，能认出保留修改时间的替换。 */
const stampOf = info => [deviceOf(info), info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':')

/**
 * 读之前刚改过的文件，再改一次时间戳可能不变，这种标记不能信，下次重读。
 * 时间戳是整 10 毫秒的，按粒度粗的文件系统（FAT 是 2 秒）处理。
 */
function settled(info, readAt) {
  const latest = info.ctimeNs > info.mtimeNs ? info.ctimeNs : info.mtimeNs
  const margin = latest % 10_000_000n === 0n ? 2100 : 100
  return readAt - Number(latest / 1_000_000n) > margin
}

/** 一个资料库的正文缓存。root 是库的绝对路径，parse 同 scanNotes。 */
export function createCache(ctx, root, parse) {
  const cached = new Map() // 库内路径 → { stamp, note }
  const limit = createLimiter(MAX_IO)
  let running = null
  let pending = null

  /**
   * 核对 roots 下的文件并返回 [{ path, note }]。
   * 同时来的查询共用一次核对；已经开始的那次可能漏掉刚发生的改动，所以后到的一起等下一次。
   */
  function load(roots) {
    pending ??= { roots: new Set(), promise: null }
    const batch = pending
    for (const dir of roots) batch.roots.add(dir)
    batch.promise ??= (running ?? Promise.resolve()).then(() => {
      pending = null
      const work = runInVault(root, () => refresh([...batch.roots]))
      running = work.then(() => {}, () => {})
      return work
    })
    return batch.promise.then(found => roots.flatMap(dir => found.get(dir)).sort(byPath))
  }

  async function refresh(roots) {
    const fs = ctx.searchFs ?? nodeFs
    const rootReal = await fs.realpath(root)
    const found = new Map()
    for (const dir of roots) found.set(dir, await walkRoot(fs, rootReal, dir))
    return found
  }

  async function walkRoot(fs, rootReal, dir) {
    const notes = []
    if (await isRealFolder(fs, rootReal, dir)) await walk(fs, rootReal, dir, 0, notes)
    else await walkLinked(dir, 0, notes)
    const seen = new Set(notes.map(item => item.path))
    const covers = path => (dir ? path.startsWith(dir + '/') : !path.startsWith('.'))
    for (const path of cached.keys()) if (covers(path) && !seen.has(path)) cached.delete(path)
    return notes
  }

  /** 分页文件夹的每一级都是真实文件夹才走缓存；不存在的交给 listFolder 判断。 */
  async function isRealFolder(fs, rootReal, dir) {
    let current = rootReal
    for (const segment of dir ? dir.split('/') : []) {
      current = join(current, segment)
      try {
        if (!(await limit(() => fs.lstat(current))).isDirectory()) return false
      } catch (e) {
        if (!skippable(e)) throw e
        return false
      }
    }
    return true
  }

  async function walk(fs, rootReal, dir, depth, notes) {
    if (depth > MAX_DEPTH) return
    let entries
    try {
      entries = await limit(() => fs.readdir(join(rootReal, dir), { withFileTypes: true }))
    } catch (e) {
      if (!skippable(e)) throw e
      return
    }
    await Promise.all(entries.map(async entry => {
      if (entry.name.startsWith('.')) return
      const path = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) return walk(fs, rootReal, path, depth + 1, notes)
      if (entry.isSymbolicLink()) return walkLink(fs, rootReal, path, depth, notes)
      if (!entry.isFile() || !isMarkdown(entry.name)) return
      const note = await loadFile(fs, rootReal, path)
      if (note) notes.push({ path, note })
    }))
  }

  async function walkLink(fs, rootReal, path, depth, notes) {
    let info
    try {
      info = await limit(() => fs.stat(join(rootReal, path)))
    } catch (e) {
      if (!skippable(e)) throw e
      return // 失效的链接
    }
    if (info.isDirectory()) return walkLinked(path, depth + 1, notes)
    if (!info.isFile() || !isMarkdown(path)) return
    const note = await readLinked(path)
    if (note) notes.push({ path, note })
  }

  /** 链接到的文件夹：整棵子树走 library 的逐级校验。 */
  async function walkLinked(dir, depth, notes) {
    const paths = await limit(() => collectMarkdown(ctx, [{ dir, depth }], skippable))
    await Promise.all(paths.map(async path => {
      const note = await readLinked(path)
      if (note) notes.push({ path, note })
    }))
  }

  async function readLinked(path) {
    try {
      return parse(path, (await limit(() => readNote(ctx, path))).content)
    } catch (e) {
      if (!skippable(e)) throw e
      return null
    }
  }

  async function loadFile(fs, rootReal, path) {
    const file = join(rootReal, path)
    let result
    try {
      const info = await limit(() => fs.lstat(file, { bigint: true }))
      const known = cached.get(path)
      if (known && known.stamp === stampOf(info)) return known.note
      result = info.isFile() ? await limit(() => readInside(fs, rootReal, file)) : null
    } catch (e) {
      if (!skippable(e)) throw e
      if (e.code !== 'ELOOP') return null
    }
    // 核对途中被换成了链接：按链接处理，由 locate 决定能不能读。
    if (!result) return readLinked(path)
    const note = parse(path, result.content)
    if (result.stamp) cached.set(path, { stamp: result.stamp, note })
    else cached.delete(path)
    return note
  }

  /** 读一个普通文件，确认打开的就是库内这一个；上级被换成链接等情况返回 null。 */
  async function readInside(fs, rootReal, file) {
    const readAt = Date.now()
    const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      const real = await fs.realpath(file)
      if (!before.isFile() || !real.startsWith(rootReal.endsWith(sep) ? rootReal : rootReal + sep)) return null
      const actual = await fs.lstat(real, { bigint: true })
      if (deviceOf(actual) !== deviceOf(before) || actual.ino !== before.ino) return null
      const content = (await handle.readFile()).toString('utf8')
      const stamp = stampOf(before)
      const stable = stamp === stampOf(await handle.stat({ bigint: true })) && settled(before, readAt)
      return { content, stamp: stable ? stamp : null }
    } finally {
      await handle.close()
    }
  }

  return { root, load }
}
