// 搜索缓存（#118）：走 GET /api/beer/search，与直接扫库（scanSearch）逐字节对照。
// context.searchFs 可替换缓存用的文件操作，用来数读取次数、卡住核对、模拟出错。
import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { writeFile, mkdir, rename, rm, stat, utimes, symlink, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { startBeer, makeTempDir } from './helpers/beer.js'
import { scanSearch } from '../src/modules/search.js'

const q = (query, more = '') => '?q=' + encodeURIComponent(query) + more
const links = process.platform === 'win32' ? '建符号链接需要额外权限' : false

/** 走接口搜一次，并和当场直接扫库的结果逐字节对照。 */
async function checked(beer, query, more = '') {
  const res = await beer.api('GET', '/search' + q(query, more))
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const scanned = await scanSearch(beer.context, new URLSearchParams(q(query, more).slice(1)))
  assert.equal(JSON.stringify(res.body), JSON.stringify(scanned), `「${query}${more}」应和原扫描一致`)
  return res.body
}

const pathsOf = body => body.groups.flatMap(group => group.hits.map(hit => hit.path)).sort()

/** 记录缓存打开过哪些文件；hooks 可在某个操作前插一脚。 */
function watchFs(beer, hooks = {}) {
  const opened = []
  const wrap = name => async (...args) => {
    await hooks[name]?.(...args)
    return fs[name](...args)
  }
  beer.context.searchFs = {
    readdir: wrap('readdir'), lstat: wrap('lstat'), stat: wrap('stat'), realpath: wrap('realpath'),
    open: async (...args) => { opened.push(args[0]); await hooks.open?.(...args); return fs.open(...args) },
  }
  return opened
}

async function put(beer, path, content) {
  const file = join(beer.vault, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, content)
  return file
}

/** 刚写的文件不会立刻信任缓存（时间戳可能分不清先后），等过这段时间。 */
const settle = () => new Promise(resolve => setTimeout(resolve, 150))

const VAULT = {
  '内容库/素材/2026-11-04-同步/index.md': '---\n标签: [同步, Obsidian]\n状态: 成稿\n类型: 链接\n---\n# 多台电脑怎么同步\n\n用 Syncthing 同步，白鹭飞过。\n',
  '内容库/素材/2026-11-04-周会/transcript.md': '# 周会文字稿\n\n[00:12] 说话人 1：先过排期。\n续行讲白鹭。\n01:02:07 说话人 2：结束。\n',
  '内容库/素材/2026-11-05-换行/index.md': '\ufeff---\r\n标签: 写作, 同步\r\n---\r\n# 换行\r\n\r\n白鹭 SYNCTHING\r\n',
  '内容库/文章/2026-11-01-a/index.md': '# 笔记 10\n\n白鹭 #AI工具 和 İstanbul。\n',
  '内容库/文章/2026-11-01-b/index.md': '# 笔记 9\n\n白鹭 #AI工具集。\n',
  '内容库/规则/大写.MD': '# 大写扩展名\n\n白鹭\n',
  '根目录.md': '白鹭在根目录',
  '附件.txt': '白鹭',
  '.obsidian/hidden.md': '白鹭',
  '内容库/.草稿/hidden.md': '白鹭',
  '.trash/内容库/文章/2026-10-01-删掉/index.md': '# 删掉的\n\n白鹭\n',
}
const QUERIES = [
  ['白鹭'], ['鹭'], ['syncthing'], ['SyncThing 白鹭'], ['白鹭 不存在'], ['#同步'], ['#ai工具'], ['#AI工具 白鹭'],
  ['状态:成稿'], ['状态：成稿 白鹭'], ['类型:链接'], ['类型:链接 #同步 电脑'], ['续行'], ['排期'], ['结束'], ['i̇stanbul'], ['成稿'],
  ['白鹭', '&includeTrash=1'], ['白鹭', '&scope=articles'], ['白鹭', '&scope=recordings'], ['白鹭', '&scope=trash'],
  ['白鹭', '&scope=topics'], ['白鹭', '&scope=home'], ['.md'], ['(['],
]

test('缓存结果和直接扫库逐字节一致：首查、复查和重启后都一样', async t => {
  const deep = Array.from({ length: 24 }, (_, i) => 'd' + i).join('/')
  const beer = await startBeer(t, { vault: { ...VAULT, [deep + '/够得到.md']: '白鹭', [deep + '/more/太深.md']: '白鹭' } })
  for (let round = 0; round < 2; round++) for (const [query, more] of QUERIES) await checked(beer, query, more)

  const all = await checked(beer, '白鹭')
  assert.equal(all.total, 8)
  assert.ok(pathsOf(all).includes(deep + '/够得到.md'))
  assert.ok(pathsOf(all).includes('内容库/规则/大写.MD'))
  const spoken = (await checked(beer, '续行')).groups[0].hits[0]
  assert.equal(spoken.playAt, 12)

  const again = await beer.restart()
  for (const [query, more] of QUERIES) await checked(again, query, more)
})

test('没变的文件不重读，只重读改过的那一篇', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  await settle()
  const opened = watchFs(beer)

  await checked(beer, '白鹭')
  assert.equal(opened.length, 7)
  opened.length = 0
  await checked(beer, '同步')
  await checked(beer, '白鹭', '&scope=articles')
  assert.deepEqual(opened, [])

  await put(beer, '内容库/文章/2026-11-01-a/index.md', '# 改过\n\n苍鹭\n')
  assert.equal((await checked(beer, '苍鹭')).total, 1)
  assert.equal(opened.length, 1)
  assert.match(opened[0], /2026-11-01-a/)
})

test('Beer 里新建、保存、改标题、归档、删除、恢复和清空回收站后，马上搜到新结果', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  await checked(beer, '白鹭', '&includeTrash=1')

  const created = await beer.api('POST', '/articles', { title: '夜鹭笔记' })
  assert.ok(created.status < 300, JSON.stringify(created.body))
  assert.equal((await checked(beer, '夜鹭')).total, 1)

  const path = '内容库/文章/2026-11-01-a/index.md'
  const note = (await beer.api('GET', '/library/file?path=' + encodeURIComponent(path))).body
  const saved = await beer.api('PUT', '/library/file', { path, content: '# 笔记 10\n\n苍鹭\n', baseVersion: note.version })
  assert.equal(saved.status, 200)
  assert.deepEqual(pathsOf(await checked(beer, '苍鹭')), [path])
  assert.ok(!pathsOf(await checked(beer, '白鹭')).includes(path))

  const renamed = await beer.api('POST', '/articles/title', { path, title: '池鹭新名', baseVersion: saved.body.version })
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
  assert.equal((await checked(beer, '池鹭新名')).total, 1)

  const folder = '内容库/文章/2026-11-01-b'
  const trashed = await beer.api('POST', '/library/trash', { path: folder })
  assert.equal(trashed.status, 200)
  assert.equal((await checked(beer, 'AI工具集')).total, 0)
  assert.equal((await checked(beer, 'AI工具集', '&includeTrash=1')).total, 1)

  const restored = await beer.api('POST', '/trash/restore', { id: trashed.body.id })
  assert.equal(restored.status, 200)
  assert.deepEqual(pathsOf(await checked(beer, 'AI工具集', '&includeTrash=1')), [folder + '/index.md'])

  await beer.api('POST', '/library/trash', { path: folder })
  assert.equal((await checked(beer, 'AI工具集', '&scope=trash')).total, 1)
  assert.equal((await beer.api('DELETE', '/trash')).status, 200)
  assert.equal((await checked(beer, 'AI工具集', '&includeTrash=1')).total, 0)
})

test('外部编辑：新建、改写、改名、移动文件夹、删除都能反映', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  await checked(beer, '白鹭')

  await put(beer, '工作/新.md', '# 新\n\n苍鹭\n')
  assert.deepEqual(pathsOf(await checked(beer, '苍鹭')), ['工作/新.md'])
  await rename(join(beer.vault, '工作/新.md'), join(beer.vault, '工作/旧.md'))
  assert.deepEqual(pathsOf(await checked(beer, '苍鹭')), ['工作/旧.md'])
  await rename(join(beer.vault, '工作'), join(beer.vault, '内容库/文章/搬来的'))
  assert.deepEqual(pathsOf(await checked(beer, '苍鹭')), ['内容库/文章/搬来的/旧.md'])
  await rm(join(beer.vault, '内容库/文章/搬来的'), { recursive: true })
  assert.equal((await checked(beer, '苍鹭')).total, 0)
})

test('同样长度、保留修改时间的改写和替换也能发现', async t => {
  const beer = await startBeer(t, { vault: { 'a.md': '白鹭白鹭', 'b.md': '白鹭白鹭' } })
  const time = new Date('2026-01-02T03:04:05Z')
  for (const name of ['a.md', 'b.md']) await utimes(join(beer.vault, name), time, time)
  await settle()
  assert.equal((await checked(beer, '白鹭')).total, 2)

  await writeFile(join(beer.vault, 'a.md'), '苍鹭苍鹭')
  await utimes(join(beer.vault, 'a.md'), time, time)
  await writeFile(join(beer.vault, '.tmp'), '夜鹭夜鹭')
  await utimes(join(beer.vault, '.tmp'), time, time)
  await rename(join(beer.vault, '.tmp'), join(beer.vault, 'b.md'))
  assert.equal((await stat(join(beer.vault, 'b.md'))).mtimeMs, time.getTime())

  assert.deepEqual(pathsOf(await checked(beer, '苍鹭')), ['a.md'])
  assert.deepEqual(pathsOf(await checked(beer, '夜鹭')), ['b.md'])
  assert.equal((await checked(beer, '白鹭')).total, 0)
})

test('连着快速改同一个文件，每次都搜到最新内容', async t => {
  const beer = await startBeer(t, { vault: { 'a.md': '第00版' } })
  for (let i = 10; i < 40; i++) {
    await writeFile(join(beer.vault, 'a.md'), `第${i}版`)
    assert.equal((await beer.api('GET', '/search' + q(`第${i}版`))).body.total, 1)
  }
})

test('退出期间改过、删过、加过文件，重启后结果是对的', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  await checked(beer, '白鹭')
  await beer.close()
  await put(beer, '根目录.md', '苍鹭在根目录')
  await rm(join(beer.vault, '内容库/规则'), { recursive: true })
  await put(beer, '新增.md', '白鹭')

  const again = await beer.restart()
  const found = pathsOf(await checked(again, '白鹭'))
  assert.ok(found.includes('新增.md'))
  assert.ok(!found.includes('根目录.md') && !found.includes('内容库/规则/大写.MD'))
  assert.equal((await checked(again, '苍鹭')).total, 1)
})

test('切换资料库：同名文件各搜各的，换回来也对', async t => {
  const beer = await startBeer(t, { vault: { 'a.md': '白鹭在甲库' } })
  const other = await makeTempDir(t, 'beer-vault-b-', { 'a.md': '苍鹭在乙库' })
  assert.equal((await checked(beer, '甲库')).total, 1)

  await beer.api('PUT', '/vault', { path: other })
  assert.equal((await checked(beer, '甲库')).total, 0)
  assert.equal((await checked(beer, '乙库')).total, 1)
  await beer.api('PUT', '/vault', { path: beer.vault })
  assert.equal((await checked(beer, '甲库')).total, 1)
  assert.equal((await checked(beer, '乙库')).total, 0)
})

/** 把第一次 open 卡住：等到 reached 说明核对已经开始，release 之后才放行。 */
function holdFirstOpen(beer) {
  let release, reach, held = false
  const gate = new Promise(resolve => { release = resolve })
  const reached = new Promise(resolve => { reach = resolve })
  const opened = watchFs(beer, { open: async () => { if (held) return; held = true; reach(); await gate } })
  return { opened, reached, release }
}

for (const route of ['搜索', '重建']) {
  test(`${route}进行中切库：旧请求回 vault_changed，新库不混入旧库内容`, async t => {
    const beer = await startBeer(t, { vault: { 'a.md': '白鹭在甲库', 'b.md': '白鹭在甲库' } })
    const other = await makeTempDir(t, 'beer-vault-b-', { 'a.md': '白鹭在乙库' })
    const hold = holdFirstOpen(beer)
    const old = route === '搜索' ? beer.api('GET', '/search' + q('白鹭')) : beer.api('POST', '/search/rebuild')
    await hold.reached
    await beer.api('PUT', '/vault', { path: other })
    const fresh = await beer.api('GET', '/search' + q('白鹭'))
    assert.deepEqual(pathsOf(fresh.body), ['a.md'])
    assert.match(fresh.body.groups[0].hits[0].snippet, /乙库/)
    hold.release()

    const late = await old
    assert.equal(late.status, 409)
    assert.equal(late.body.error.code, 'vault_changed')
    assert.equal((await checked(beer, '甲库')).total, 0)
    assert.equal((await checked(beer, '白鹭')).total, 1)
  })
}

test('没选库时搜索和重建都回 409', async t => {
  const beer = await startBeer(t, { vault: false })
  assert.equal((await beer.api('GET', '/search' + q('白鹭'))).body.error?.code, 'vault_unset')
  assert.equal((await beer.api('POST', '/search/rebuild')).body.error?.code, 'vault_unset')
})

test('并发查询共用读取；核对开始之后的改动，后到的查询一定看得到', async t => {
  const beer = await startBeer(t, { vault: { 'a.md': '白鹭', 'b.md': '白鹭', 'c.md': '白鹭' } })
  await settle()
  const hold = holdFirstOpen(beer)
  const first = beer.api('GET', '/search' + q('白鹭'))
  await hold.reached
  // 这时三个文件都核对过了，只差读完
  await put(beer, '新增.md', '苍鹭')
  const later = Array.from({ length: 8 }, () => beer.api('GET', '/search' + q('苍鹭')))
  await new Promise(resolve => setTimeout(resolve, 50))
  hold.release()

  assert.equal((await first).body.total, 3)
  for (const res of await Promise.all(later)) assert.equal(res.body.total, 1)
  const old = hold.opened.filter(path => !path.endsWith('新增.md'))
  assert.equal(old.length, 3, '旧文件只读一次')
})

test('大量文件首次读取时限制同时打开的文件数', async t => {
  const beer = await startBeer(t, { vault: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`${i}/n.md`, '白鹭'])) })
  let active = 0
  let peak = 0
  watchFs(beer)
  beer.context.searchFs.open = async (...args) => {
    peak = Math.max(peak, ++active)
    const handle = await fs.open(...args)
    const close = handle.close.bind(handle)
    handle.close = async () => { active--; return close() }
    return handle
  }
  assert.equal((await checked(beer, '白鹭')).total, 200)
  assert.ok(peak > 1 && peak <= 32, `同时打开 ${peak} 个`)
  assert.equal(active, 0)
})

test('库外符号链接搜不到；库内链接和原扫描一致', { skip: links }, async t => {
  const outside = await makeTempDir(t, 'beer-outside-', { 'secret.md': '白鹭机密', 'dir/secret.md': '白鹭机密' })
  const beer = await startBeer(t, { vault: { '真/a.md': '白鹭', '真/sub/b.md': '白鹭' } })
  await symlink(join(outside, 'secret.md'), join(beer.vault, '外.md'))
  await symlink(join(outside, 'dir'), join(beer.vault, '外目录'))
  await symlink(join(beer.vault, '真/a.md'), join(beer.vault, '内.md'))
  await symlink(join(beer.vault, '真'), join(beer.vault, '内目录'))
  await symlink(join(beer.vault, '没有'), join(beer.vault, '断.md'))
  const tab = await beer.api('POST', '/panel/tabs', { title: '链接', folder: '内目录', style: 'note' })

  for (let i = 0; i < 2; i++) {
    assert.deepEqual(pathsOf(await checked(beer, '白鹭')), ['内.md', '内目录/a.md', '内目录/sub/b.md', '真/a.md', '真/sub/b.md'])
    assert.equal((await checked(beer, '白鹭', '&scope=' + tab.body.id)).total, 2)
    assert.equal((await checked(beer, '机密')).total, 0)
  }
  await writeFile(join(beer.vault, '真/a.md'), '苍鹭')
  assert.equal((await checked(beer, '苍鹭')).total, 3)
})

test('进了缓存的文件或文件夹被换成指向库外的链接后，不再返回内容', { skip: links }, async t => {
  const outside = await makeTempDir(t, 'beer-outside-', { 'a.md': '白鹭机密', 'dir/b.md': '白鹭机密' })
  const beer = await startBeer(t, { vault: { 'a.md': '白鹭', 'dir/b.md': '白鹭', '内容库/文章/c.md': '白鹭' } })
  await settle()
  assert.equal((await checked(beer, '白鹭')).total, 3)
  assert.equal((await checked(beer, '白鹭', '&scope=articles')).total, 1)

  await rm(join(beer.vault, 'a.md'))
  await symlink(join(outside, 'a.md'), join(beer.vault, 'a.md'))
  await rename(join(beer.vault, 'dir'), join(beer.vault, '.old'))
  await symlink(join(outside, 'dir'), join(beer.vault, 'dir'))
  assert.deepEqual(pathsOf(await checked(beer, '白鹭')), ['内容库/文章/c.md'])

  // 分页文件夹的上级被换掉也一样
  const moved = join(outside, '内容库')
  await rename(join(beer.vault, '内容库'), moved)
  await symlink(moved, join(beer.vault, '内容库'))
  assert.equal((await checked(beer, '白鹭')).total, 0)
  assert.equal((await checked(beer, '白鹭', '&scope=articles')).total, 0)
})

test('核对途中文件夹被换成库外链接，也读不到库外内容', { skip: links }, async t => {
  const outside = await makeTempDir(t, 'beer-outside-', { 'b.md': '白鹭机密' })
  const beer = await startBeer(t, { vault: { 'dir/b.md': '白鹭' } })
  let swapped = false
  watchFs(beer, {
    open: async () => {
      if (swapped) return
      swapped = true
      await rename(join(beer.vault, 'dir'), join(beer.vault, '.old'))
      await symlink(outside, join(beer.vault, 'dir'))
    },
  })
  const res = await beer.api('GET', '/search' + q('白鹭'))
  assert.equal(res.status, 200)
  assert.equal(res.body.total, 0)
  assert.equal((await checked(beer, '机密')).total, 0)
})

test('读不了的文件跳过，恢复权限后又能搜到', { skip: links || process.getuid?.() === 0 }, async t => {
  const beer = await startBeer(t, { vault: { 'a.md': '白鹭', 'b.md': '白鹭', '锁/c.md': '白鹭' } })
  await settle()
  assert.equal((await checked(beer, '白鹭')).total, 3)
  await chmod(join(beer.vault, 'a.md'), 0)
  await chmod(join(beer.vault, '锁'), 0)
  try {
    assert.deepEqual(pathsOf(await checked(beer, '白鹭')), ['b.md'])
  } finally {
    await chmod(join(beer.vault, 'a.md'), 0o644)
    await chmod(join(beer.vault, '锁'), 0o755)
  }
  assert.equal((await checked(beer, '白鹭')).total, 3)
})

for (const op of ['readdir', 'lstat', 'open', 'realpath']) {
  test(`核对时 ${op} 出意外错误：回退到直接扫库，结果仍完整`, async t => {
    const beer = await startBeer(t, { vault: VAULT })
    let failed = 0
    watchFs(beer, { [op]: async () => { failed++; throw Object.assign(new Error('打开的文件太多'), { code: 'EMFILE' }) } })
    assert.equal((await checked(beer, '白鹭')).total, 7)
    assert.ok(failed > 0)
    delete beer.context.searchFs
    assert.equal((await checked(beer, '白鹭')).total, 7)
  })
}

test('手动重建：清掉缓存全部重读，返回文件数和耗时，之后照常搜索', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  await settle()
  const opened = watchFs(beer)
  await checked(beer, '白鹭')
  opened.length = 0

  const res = await beer.api('POST', '/search/rebuild')
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(Object.keys(res.body), ['files', 'ms'])
  assert.equal(res.body.files, 7)
  assert.ok(Number.isInteger(res.body.ms) && res.body.ms >= 0)
  assert.equal(opened.length, 7)
  opened.length = 0
  await checked(beer, '白鹭')
  assert.deepEqual(opened, [])
})

test('重建读不完整时报错，不假装成功', async t => {
  const beer = await startBeer(t, { vault: VAULT })
  watchFs(beer, { readdir: async () => { throw Object.assign(new Error('x'), { code: 'EMFILE' }) } })
  const res = await beer.api('POST', '/search/rebuild')
  assert.equal(res.status, 500)
  assert.equal(res.body.error.code, 'search_rebuild_failed')
})
