// 只用临时库和本机 HTTP 服务，测试自动取回与面板共享同一写入方。
import test from 'node:test'
import assert from 'node:assert/strict'
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { startRecordingAutomation } from '../src/recording-automation.js'
import { listFiles, makeTempDir, startBeer, startFake } from './helpers/beer.js'

const rec = { id: 'a', filename: '周会.m4a', kind: 'recording', status: 'ready' }

async function fixture(t, extra = {}) {
  const home = await startFake(t, {
    'GET /recordings': () => ({ recordings: [rec] }),
    'GET /recordings/a/transcript': () => ({ ...rec, markdown: '文字稿' }),
    'POST /recordings/a/stored': () => ({ ...rec, status: 'stored' }),
    ...extra,
  })
  const options = { config: { homeApiBase: home.url }, secrets: { 'home-api-key': 'test' } }
  const beer = await startBeer(t, options)
  const sync = () => beer.api('POST', '/recordings/sync')
  const stored = () => home.requests.filter(r => r.method === 'POST').length
  return { beer, sync, home, stored, options }
}

test('取回中途切换资料库，不写入新库、不向 Home 确认', async t => {
  const other = await makeTempDir(t, 'beer-other-')
  const { beer, sync, stored } = await fixture(t, {
    'GET /recordings/a/transcript': async () => {
      await beer.api('PUT', '/vault', { path: other })
      return { ...rec, markdown: '原库的文字稿' }
    },
  })
  const res = await sync()
  assert.equal(res.status, 409)
  assert.deepEqual(await listFiles(other), [])
  assert.equal(stored(), 0)
})

test('两个实例并发取回同一任务，只有一个写入和确认', async t => {
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { beer, sync, stored, options } = await fixture(t, {
    'GET /recordings/a/transcript': async () => {
      if (!entered.once) {
        entered.once = true
        entered.resolve()
        await resume.promise
      }
      return { ...rec, markdown: '测试' }
    },
  })
  const second = await startBeer(t, { ...options, vault: false })
  await second.api('PUT', '/vault', { path: beer.vault })
  const first = sync()
  await entered.promise
  const concurrent = await second.api('POST', '/recordings/sync')
  resume.resolve()
  const complete = await first
  assert.equal(complete.body.imported.length, 1)
  assert.equal(concurrent.body.skipped[0]?.missing, 'pending')
  assert.equal(stored(), 1)
  assert.equal((await listFiles(beer.vault)).filter(p => p.endsWith('index.md')).length, 1)
})

test('自动取回仅由宿主接管，启用即同步，停用后重启不会继续', { timeout: 3000 }, async t => {
  const acknowledged = Promise.withResolvers()
  const { beer, home, stored } = await fixture(t, {
    'POST /recordings/a/stored': () => {
      acknowledged.resolve()
      return { id: 'a', status: 'stored' }
    },
  })
  const toggle = enabled => beer.api('PUT', '/settings/services/autoSyncRecordings', { enabled })
  const dispose = startRecordingAutomation(beer.context)
  t.after(dispose)
  await beer.api('GET', '/capabilities')
  assert.equal(home.requests.length, 0)
  await toggle(true)
  await acknowledged.promise
  assert.equal(stored(), 1)
  assert.equal((await listFiles(beer.vault)).length, 3)
  await toggle(false)
  await dispose()
  const next = await beer.restart()
  const stop = startRecordingAutomation(next.context)
  await stop()
  assert.equal(stored(), 1)
})

for (const action of ['停用', '卸载']) {
  test(`取回期间${action}自动任务，尚未写入的结果不会入库`, { timeout: 3000 }, async t => {
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const { beer, stored } = await fixture(t, {
      'GET /recordings/a/transcript': async () => {
        entered.resolve()
        await resume.promise
        return { ...rec, markdown: '应中止' }
      },
    })
    const toggle = enabled => beer.api('PUT', '/settings/services/autoSyncRecordings', { enabled })
    await toggle(true)
    const dispose = startRecordingAutomation(beer.context)
    await entered.promise
    if (action === '停用') await toggle(false)
    const done = dispose()
    resume.resolve()
    await done
    assert.equal(stored(), 0)
    assert.deepEqual(await listFiles(beer.vault), [])
  })
}

test('保留旧资料库路径的面板不能将录音取回另一资料库', async t => {
  const { beer, home } = await fixture(t)
  const other = await makeTempDir(t, 'beer-other-')
  await beer.api('PUT', '/vault', { path: other })
  const res = await beer.api('POST', '/recordings/sync', { vaultPath: beer.vault })
  assert.equal(res.status, 409)
  assert.deepEqual(await listFiles(other), [])
  assert.equal(home.requests.length, 0)
})

test('取回：列表中的相同编号出现矛盾来源时拒绝两份', async t => {
  const { beer, sync, stored } = await fixture(t, {
    'GET /recordings': () => ({ recordings: [rec, { ...rec, original_path: 'another' }] }),
  })
  const res = await sync()
  assert.equal(res.body.skipped[0]?.missing, 'duplicate')
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.equal(stored(), 0)
})

for (const [action, method, path, response] of [
  ['删除', 'DELETE', '/recordings/a', { status: 204, body: undefined }],
  ['重新总结', 'POST', '/recordings/a/resummarize', { ...rec, summary: '旧库的摘要' }],
]) {
  test(`${action}时切库，不改动新库的同编号素材`, async t => {
    const entry = '内容库/素材/周会/index.md'
    const original = '---\n录音编号: a\n来源: 录音\n---\n新库内容'
    const other = await makeTempDir(t, 'beer-other-', { [entry]: original })
    const { beer } = await fixture(t, {
      [method + ' ' + path]: async () => {
        await beer.api('PUT', '/vault', { path: other })
        return response
      },
    })
    await beer.api(method, path.replace('/resummarize', '/summarize'))
    const file = await beer.api('GET', '/library/file?path=' + encodeURIComponent(entry))
    assert.equal(file.body.content, original)
  })
}

test('自动取回后可按编号找到改过名的条目，重启后查询也不再向 Home 提交', { timeout: 3000 }, async t => {
  const acknowledged = Promise.withResolvers()
  const { beer, home } = await fixture(t, {
    'POST /recordings/a/stored': () => {
      acknowledged.resolve()
      return { id: 'a', status: 'stored' }
    },
  })
  await beer.api('PUT', '/settings/services/autoSyncRecordings', { enabled: true })
  const stop = startRecordingAutomation(beer.context)
  await acknowledged.promise
  await stop()
  const requests = home.requests.length
  const lookup = beer => beer.api('GET', '/recordings/a/entry')
  const found = await lookup(beer)
  assert.equal(found.status, 200)
  assert.equal(found.body.vaultPath, beer.vault)
  assert.match(found.body.path, /^内容库\/素材\/.*周会$/)
  await rename(join(beer.vault, found.body.path), join(beer.vault, '内容库/素材/已改名'))
  const next = await beer.restart()
  assert.equal((await lookup(next)).body.path, '内容库/素材/已改名')
  const other = await makeTempDir(t, 'beer-other-')
  await next.api('PUT', '/vault', { path: other })
  assert.equal((await lookup(next)).status, 404)
  assert.equal(home.requests.length, requests)
})
