import test from 'node:test'
import assert from 'node:assert/strict'
import { realpath, symlink, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { makeTempDir, startBeer } from './helpers/beer.js'

const FIXED_TABS = ['home', 'recordings', 'materials', 'topics', 'unknown', 'articles', 'publish', 'rules', 'trash']

test('面板状态：9 个固定分页按顺序给出，对话栏默认只有发布页收起', async t => {
  const beer = await startBeer(t, { vault: false })

  const res = await beer.api('GET', '/panel')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.tabs.map(tab => tab.id), FIXED_TABS)
  assert.deepEqual(res.body.tabs.map(tab => tab.title), ['首页', '任务中心', '素材', '选题', '未知之境', '文章', '发布', '规则', '回收站'])
  assert.deepEqual(res.body.chatCollapsed, {
    home: false, recordings: false, materials: false, topics: false, unknown: false,
    articles: false, publish: true, rules: false, trash: false,
  })
  assert.equal(res.body.sessionId, null)
})

test('每个分页绑定库里的一个文件夹，可直接用来列出内容', async t => {
  const beer = await startBeer(t, { vault: { '内容库/文章/2026-11-01-a/index.md': '# a\n' } })

  const { tabs } = (await beer.api('GET', '/panel')).body

  assert.deepEqual(Object.fromEntries(tabs.map(tab => [tab.id, tab.folder])), {
    home: '内容库', recordings: '内容库/素材', materials: '内容库/素材', topics: '内容库/选题简报',
    unknown: '内容库/未知之境', articles: '内容库/文章', publish: '内容库/文章', rules: '内容库/规则', trash: '.trash',
  })
  const articles = tabs.find(tab => tab.id === 'articles')
  const listed = await beer.api('GET', '/library/folder?path=' + encodeURIComponent(articles.folder))
  assert.deepEqual(listed.body.entries.map(e => e.name), ['2026-11-01-a'])
})

test('对话栏展开 / 收起按分页分别记住，重启后仍在', async t => {
  const beer = await startBeer(t)

  assert.equal((await beer.api('PUT', '/panel/chat/recordings', { collapsed: true })).status, 200)
  assert.equal((await beer.api('PUT', '/panel/chat/publish', { collapsed: false })).status, 200)

  const again = await beer.restart()
  const { chatCollapsed } = (await again.api('GET', '/panel')).body
  assert.equal(chatCollapsed.recordings, true)
  assert.equal(chatCollapsed.publish, false)
  assert.equal(chatCollapsed.home, false)
})

test('对话栏状态：collapsed 不是布尔值时拒绝', async t => {
  const beer = await startBeer(t)

  const res = await beer.api('PUT', '/panel/chat/home', { collapsed: 'yes' })

  assert.equal(res.status, 400)
  assert.equal((await beer.api('GET', '/panel')).body.chatCollapsed.home, false)
})

test('「开始对话」后记下本工作台的会话编号，下次用它恢复', async t => {
  const beer = await startBeer(t)

  assert.equal((await beer.api('PUT', '/panel/session', { sessionId: 'sess-123' })).status, 200)

  const again = await beer.restart()
  assert.equal((await again.api('GET', '/panel')).body.sessionId, 'sess-123')
})

test('换库后只恢复该库在官方工作区中保存的会话', async t => {
  const beer = await startBeer(t)
  const second = await makeTempDir(t, 'beer-other-')
  const firstChat = { path: beer.vault, workspaceId: 'A', sessionId: 'A1' }
  assert.equal((await beer.api('PUT', '/panel/session', firstChat)).status, 200)
  await beer.api('PUT', '/vault', { path: second })
  assert.equal((await beer.api('GET', '/panel')).body.sessionId, null)
  const secondChat = { path: second, workspaceId: 'B', sessionId: 'B1' }
  assert.equal((await beer.api('PUT', '/panel/session', secondChat)).status, 200)
  await beer.api('PUT', '/vault', { path: beer.vault })
  const again = await beer.restart()
  const panel = (await again.api('GET', '/panel')).body
  assert.equal(panel.workspaceId, 'A')
  assert.equal(panel.sessionId, 'A1')
})

test('拒绝保存已切走的库的会话和缺少归属的官方工作区', async t => {
  const beer = await startBeer(t)
  const stale = { path: '/previous', workspaceId: 'A', sessionId: 'A1' }
  assert.equal((await beer.api('PUT', '/panel/session', stale)).status, 409)
  assert.equal((await beer.api('PUT', '/panel/session', { ...stale, path: beer.vault, workspaceId: '' })).status, 400)
  assert.equal((await beer.api('GET', '/panel')).body.sessionId, null)
})

test('符号链接和物理路径属于同一工作区，面板返回用户选定的路径供窗口核对', async t => {
  const beer = await startBeer(t)
  const link = join(await makeTempDir(t, 'beer-link-'), '跳转')
  await symlink(beer.vault, link, 'junction')
  await beer.api('PUT', '/panel/session', { path: beer.vault, workspaceId: 'A', sessionId: 'A1' })
  await beer.api('PUT', '/vault', { path: link })
  const { body } = await beer.api('GET', '/panel')
  assert.equal(body.vaultPath, link)
  assert.equal(body.workspacePath, await realpath(beer.vault))
  assert.equal(body.sessionId, 'A1')
})

test('另一个窗口切库后，旧面板不能读新库、写入素材或删除分页', async t => {
  const beer = await startBeer(t)
  const panel = (await beer.api('GET', '/panel')).body
  const tab = await beer.api('POST', '/panel/tabs', { title: '读书', folder: '读书', style: 'note' })
  const scope = panel.vaultScope
  const base = beer.url + '/api/beer'
  const headers = { 'x-beer-vault': scope, 'content-type': 'application/json' }
  const save = () => fetch(base + '/materials/import/text', {
    method: 'POST', headers, body: JSON.stringify({ title: '旧窗口', content: '仅限甲库' }),
  })
  assert.equal((await save()).status, 201)
  const next = await makeTempDir(t, 'beer-vault-b-')
  assert.equal((await beer.api('PUT', '/vault', { path: next })).status, 200)
  for (const res of [
    await save(),
    await fetch(base + '/panel/tabs/' + tab.body.id, { method: 'DELETE', headers }),
    await fetch(base + '/search?q=旧窗口', { headers }),
    await fetch(base + '/library/asset?path=a.jpg&beerVault=' + scope),
  ]) {
    assert.equal(res.status, 409)
    assert.equal((await res.json()).error.code, 'vault_changed')
  }
  assert.deepEqual(await readdir(next), [])
  const current = (await beer.api('GET', '/panel')).body
  assert.ok(current.tabs.some(item => item.id === tab.body.id))
  assert.notEqual(scope, current.vaultScope)
})
