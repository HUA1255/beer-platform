// 未知之境（#92）的接口测试：家里（home 的 /essays）用 startFake 代替，只通过 /api/beer/ 验证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, deadUrl, listFiles, listen, makeTempDir } from './helpers/beer.js'
import { referenceLine } from '../src/modules/unknown.js'

const TODAY = '2026-11-06'
const PATH = `内容库/未知之境/${TODAY}.md`
const NOW = () => new Date('2026-11-06T10:00:00Z')

const RESULT = {
  kind: 'essay',
  title: '深海里的鲸落',
  markdown: '鲸死后沉到海底，能养活一整个生态群落几十年 [1]。其中的骨食蠕虫没有嘴 [2]。',
  references: [
    { n: 2, title: 'Osedax: bone-eating worms', url: 'https://www.mbari.org/osedax', site: 'MBARI',
      author: 'Robert Vrijenhoek', published_at: '2004-07-30T00:00:00Z', accessed_at: '2026-11-06T01:02:03Z' },
    { n: 1, title: 'Whale fall', url: 'https://en.wikipedia.org/wiki/Whale_fall', site: 'Wikipedia',
      author: null, published_at: null, accessed_at: '2026-11-06' },
  ],
}

const EXPECTED_FILE = `---
日期: ${TODAY}
类型: 未知之境
标题: 深海里的鲸落
提示词:
生成时间: 2026-11-06T10:00:00.000Z
---

# 深海里的鲸落

鲸死后沉到海底，能养活一整个生态群落几十年 [1]。其中的骨食蠕虫没有嘴 [2]。

## 参考文献

[1] Whale fall. Wikipedia. <https://en.wikipedia.org/wiki/Whale_fall>（访问于 2026-11-06）

[2] Robert Vrijenhoek. Osedax: bone-eating worms. MBARI, 2004-07-30. <https://www.mbari.org/osedax>（访问于 2026-11-06）
`

const unknownFile = (date, title) => `---\n日期: ${date}\n类型: 未知之境\n标题: ${title}\n提示词:\n生成时间: ${date}T01:00:00.000Z\n---\n\n# ${title}\n\n正文。\n`

/**
 * 假的家里（home 的 /essays）。startFake 只按「方法 路径」精确匹配，这里自己起一个带 /essays/{id} 的。
 * POST 每次发一个新 id（e1、e2…）；GET 返回 state.essays[id]（测试里直接改）；submitError / pollError 设了就让 POST / GET 返回它。
 */
async function homeWithEssays(t) {
  const state = { essays: {}, next: 1, submitError: null, pollError: null, deleted: [] }
  const requests = []
  const server = await listen(t, async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? JSON.parse(raw) : undefined
    const path = new URL(req.url, 'http://fake').pathname
    requests.push({ method: req.method, path, body, headers: req.headers })
    const send = (status, out) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(out === undefined ? '' : JSON.stringify(out))
    }
    if (req.method === 'POST' && path === '/essays') {
      if (state.submitError) return send(state.submitError.status, state.submitError.body)
      const id = `e${state.next++}`
      state.essays[id] = { id, status: 'running' }
      return send(201, state.essays[id])
    }
    const m = /^\/essays\/([^/]+)$/.exec(path)
    if (m && req.method === 'GET') {
      if (state.pollError) return send(state.pollError.status, state.pollError.body)
      const essay = state.essays[m[1]]
      return essay ? send(200, essay) : send(404, { detail: '没有这篇 essay', error_code: 'NOT_FOUND' })
    }
    if (m && req.method === 'DELETE') {
      if (!state.essays[m[1]]) return send(404, { detail: '没有这篇 essay', error_code: 'NOT_FOUND' })
      delete state.essays[m[1]]
      state.deleted.push(m[1])
      return send(204)
    }
    send(404, { error: 'not found' })
  })
  const posts = () => requests.filter(r => r.method === 'POST' && r.path === '/essays')
  return { url: server.url, state, requests, posts, close: server.close }
}

const newBeer = (t, home, more = {}) => startBeer(t, {
  vault: {},
  config: { homeApiBase: home.url },
  secrets: { 'home-api-key': 'home-key' },
  now: NOW,
  ...more,
})

const succeed = (home, id, result = RESULT) => { home.state.essays[id] = { id, status: 'succeeded', result } }

test('第一次打开自动提交；写好后落文件（格式、参考文献都对）并删掉家里的任务；同一天不再提交', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)

  const first = await beer.api('GET', '/unknown?ensure=1')

  assert.equal(first.status, 200)
  assert.equal(first.body.date, TODAY)
  assert.equal(first.body.path, PATH)
  assert.equal(first.body.exists, false)
  assert.equal(first.body.job.status, 'running')
  assert.equal(first.body.job.prompt, '')
  assert.deepEqual(home.posts().map(r => r.body), [{ avoid_titles: [] }])
  assert.equal(home.posts()[0].headers.authorization, 'Bearer home-key')
  assert.deepEqual(await listFiles(beer.vault), [])

  // 还在写：再问一次，不重复提交
  const again = await beer.api('GET', '/unknown?ensure=1')
  assert.equal(again.body.job.status, 'running')
  assert.equal(home.posts().length, 1)

  succeed(home, 'e1')
  const done = await beer.api('GET', '/unknown')

  assert.equal(done.body.exists, true)
  assert.equal(done.body.job, null)
  assert.equal(done.body.essay.title, '深海里的鲸落')
  assert.equal(await readFile(join(beer.vault, PATH), 'utf8'), EXPECTED_FILE)
  assert.deepEqual(home.state.deleted, ['e1'])
  assert.deepEqual(done.body.entries, [{ path: PATH, date: TODAY, title: '深海里的鲸落' }])

  const third = await beer.api('GET', '/unknown?ensure=1')
  assert.equal(third.body.exists, true)
  assert.equal(home.posts().length, 1, '当天已有文件，不再提交')
})

test('生成中关掉 Beer 再打开：接着等同一个任务，不重复提交', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')

  const reopened = await beer.restart()
  const waiting = await reopened.api('GET', '/unknown?ensure=1')
  assert.equal(waiting.body.job.status, 'running')
  assert.equal(home.posts().length, 1)

  succeed(home, 'e1')
  const done = await reopened.api('GET', '/unknown?ensure=1')
  assert.equal(done.body.exists, true)
  assert.equal(home.posts().length, 1)
  assert.deepEqual(home.state.deleted, ['e1'])
})

test('首页和分页同时打开：并发的 ensure 只提交一次', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)

  await Promise.all([beer.api('GET', '/unknown?ensure=1'), beer.api('GET', '/home?ensure=1'), beer.api('GET', '/unknown?ensure=1')])

  assert.equal(home.posts().length, 1)
})

test('不带 ensure 时只读，不提交', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)

  const res = await beer.api('GET', '/unknown')

  assert.equal(res.status, 200)
  assert.equal(res.body.exists, false)
  assert.equal(res.body.job, null)
  assert.equal(home.posts().length, 0)
})

test('填一句提示词重新生成：带着提示词提交，写好后覆盖当天文件，提示词记在属性里', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home, { vault: { [PATH]: unknownFile(TODAY, '原来那篇') } })

  const res = await beer.api('POST', '/unknown/regenerate', { prompt: '  海洋里的冷知识 ' })

  assert.equal(res.status, 200)
  assert.equal(res.body.job.status, 'running')
  assert.equal(res.body.job.prompt, '海洋里的冷知识')
  assert.equal(res.body.exists, true, '写好之前原来那篇还在')
  assert.deepEqual(home.posts()[0].body, { avoid_titles: ['原来那篇'], prompt: '海洋里的冷知识' })

  succeed(home, 'e1', { ...RESULT, title: '海里的另一件事' })
  const done = await beer.api('GET', '/unknown')

  const content = await readFile(join(beer.vault, PATH), 'utf8')
  assert.match(content, /^提示词: 海洋里的冷知识$/m)
  assert.match(content, /^标题: 海里的另一件事$/m)
  assert.match(content, /^# 海里的另一件事$/m)
  assert.doesNotMatch(content, /原来那篇/)
  assert.equal(done.body.essay.prompt, '海洋里的冷知识')
})

test('重新生成时还有在写的任务：先删掉家里旧的再提交新的', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')

  await beer.api('POST', '/unknown/regenerate', { prompt: '换个方向' })

  assert.deepEqual(home.state.deleted, ['e1'])
  assert.equal(home.posts().length, 2)
})

test('提示词太长或不是字符串时 400，不提交', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)

  assert.equal((await beer.api('POST', '/unknown/regenerate', { prompt: '长'.repeat(201) })).status, 400)
  assert.equal((await beer.api('POST', '/unknown/regenerate', { prompt: 3 })).status, 400)
  assert.equal(home.posts().length, 0)
})

test('avoid_titles 取最近 60 天文件的标题，更早的不算', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home, {
    vault: {
      '内容库/未知之境/2026-11-05.md': unknownFile('2026-11-05', '昨天那篇'),
      '内容库/未知之境/2026-09-07.md': unknownFile('2026-09-07', '第 60 天'),
      '内容库/未知之境/2026-09-06.md': unknownFile('2026-09-06', '第 61 天'),
      '内容库/未知之境/说明.md': '# 不是每日文件\n',
    },
  })

  await beer.api('GET', '/unknown?ensure=1')

  assert.deepEqual(home.posts()[0].body.avoid_titles, ['昨天那篇', '第 60 天'])
})

test('家里写失败：不写文件，显示原因；再打开不自动重交；点重试带原来的提示词重新提交', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('POST', '/unknown/regenerate', { prompt: '火山' })
  home.state.essays.e1 = { id: 'e1', status: 'failed', error_code: 'SEARCH_RATE_LIMITED', error: '搜索服务限流了，稍后重试', retryable: true }

  const failed = await beer.api('GET', '/unknown?ensure=1')

  assert.equal(failed.body.exists, false)
  assert.deepEqual(failed.body.job, {
    status: 'failed', date: TODAY, prompt: '火山', startedAt: '2026-11-06T10:00:00.000Z',
    code: 'SEARCH_RATE_LIMITED', error: '搜索服务限流了，稍后重试',
  })
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(home.state.deleted, ['e1'])
  assert.equal(home.posts().length, 1, '失败后打开不自动重交')

  const retried = await beer.api('POST', '/unknown/regenerate', { prompt: failed.body.job.prompt })
  assert.equal(retried.body.job.status, 'running')
  assert.equal(home.posts()[1].body.prompt, '火山')
  succeed(home, 'e2')
  assert.equal((await beer.api('GET', '/unknown')).body.exists, true)
})

test('家里拒绝提交（没配 Brew）：记成失败带原因，不写文件', async t => {
  const home = await homeWithEssays(t)
  home.state.submitError = { status: 503, body: { detail: '没有配置 Brew', error_code: 'BREW_NOT_CONFIGURED' } }
  const beer = await newBeer(t, home)

  const res = await beer.api('GET', '/unknown?ensure=1')

  assert.equal(res.status, 200)
  assert.equal(res.body.job.status, 'failed')
  assert.equal(res.body.job.code, 'BREW_NOT_CONFIGURED')
  assert.equal(res.body.job.error, '没有配置 Brew')
  assert.deepEqual(await listFiles(beer.vault), [])
})

test('家里连不上：提交时记成失败；等结果时连不上不算失败，下次接着问', async t => {
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: await deadUrl(t) }, secrets: { 'home-api-key': 'k' }, now: NOW })

  const res = await beer.api('GET', '/unknown?ensure=1')

  assert.equal(res.status, 200)
  assert.equal(res.body.job.status, 'failed')
  assert.equal(res.body.job.code, 'home_unreachable')
  assert.match(res.body.job.error, /家里暂时连不上/)

  // 已经交上去之后家里断了：状态保持 running
  const home = await homeWithEssays(t)
  const up = await newBeer(t, home)
  await up.api('GET', '/unknown?ensure=1')
  await home.close() // 同一地址离线，换地址会切换到另一个 Home 的任务
  const down = await up.restart()
  const waiting = await down.api('GET', '/unknown?ensure=1')
  assert.equal(waiting.status, 200)
  assert.equal(waiting.body.job.status, 'running')
})

test('问进度时家里回 5xx：不算失败，下次接着问', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')
  home.state.pollError = { status: 500, body: { detail: '家里内部出错', error_code: 'INTERNAL_ERROR' } }

  const res = await beer.api('GET', '/unknown')

  assert.equal(res.status, 200)
  assert.equal(res.body.job.status, 'running')
  home.state.pollError = null
  succeed(home, 'e1')
  assert.equal((await beer.api('GET', '/unknown')).body.exists, true)
})

test('家里找不到任务（404）：记成失败，可以重试', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')
  delete home.state.essays.e1

  const res = await beer.api('GET', '/unknown')

  assert.equal(res.body.job.status, 'failed')
  assert.equal(res.body.job.code, 'NOT_FOUND')
})

test('跨过零点：昨天的任务还没写完就放弃它，今天写今天的', async t => {
  const home = await homeWithEssays(t)
  let now = new Date('2026-11-05T15:00:00')
  const beer = await newBeer(t, home, { now: () => now })
  await beer.api('GET', '/unknown?ensure=1')
  assert.equal(home.posts().length, 1)

  now = new Date('2026-11-06T09:00:00')
  const res = await beer.api('GET', '/unknown?ensure=1')

  assert.equal(home.posts().length, 2)
  assert.deepEqual(home.state.deleted, ['e1'])
  assert.equal(res.body.job.date, '2026-11-06')
})

test('昨天的任务在今天写好了：落到昨天的文件，今天另起一篇', async t => {
  const home = await homeWithEssays(t)
  let now = new Date('2026-11-05T23:50:00')
  const beer = await newBeer(t, home, { now: () => now })
  await beer.api('GET', '/unknown?ensure=1')
  succeed(home, 'e1')

  now = new Date('2026-11-06T09:00:00')
  const res = await beer.api('GET', '/unknown?ensure=1')

  assert.deepEqual(await listFiles(beer.vault), ['内容库/未知之境/2026-11-05.md'])
  assert.equal(res.body.job.status, 'running')
  assert.deepEqual(home.posts()[1].body.avoid_titles, ['深海里的鲸落'])
})

test('往期：列表按日期倒序，GET /unknown/entry 读一篇；不是未知之境的路径 400', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home, {
    vault: {
      '内容库/未知之境/2026-11-01.md': unknownFile('2026-11-01', '十一月一日'),
      '内容库/未知之境/2026-11-03.md': unknownFile('2026-11-03', '十一月三日'),
    },
  })

  const list = await beer.api('GET', '/unknown')
  assert.deepEqual(list.body.entries.map(e => e.date), ['2026-11-03', '2026-11-01'])

  const entry = await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/未知之境/2026-11-01.md'))
  assert.equal(entry.status, 200)
  assert.equal(entry.body.essay.title, '十一月一日')
  assert.match(entry.body.essay.content, /# 十一月一日/)

  assert.equal((await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/文章/a.md'))).status, 400)
  assert.equal((await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/未知之境/2026-10-01.md'))).status, 404)
})

test('标题里有半角冒号：frontmatter 加引号，读回来标题不变', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')
  succeed(home, 'e1', { ...RESULT, title: '鲸落: 一头鲸的第二生' })

  const res = await beer.api('GET', '/unknown')

  assert.match(await readFile(join(beer.vault, PATH), 'utf8'), /^标题: "鲸落: 一头鲸的第二生"$/m)
  assert.equal(res.body.essay.title, '鲸落: 一头鲸的第二生')
})

test('参考文献一行：没有的字段省略', () => {
  assert.equal(referenceLine({ n: 3, url: 'https://x.example/a', accessed_at: '2026-11-06' }),
    '[3] <https://x.example/a>（访问于 2026-11-06）')
  assert.equal(referenceLine({ n: 4, title: 'T', site: 'S', url: 'https://x.example/b' }),
    '[4] T. S. <https://x.example/b>')
})

test('未知之境的文件能在搜索里搜到，归到「未知之境」分页', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home, { vault: { [PATH]: unknownFile(TODAY, '可以搜到的一篇') } })

  const res = await beer.api('GET', '/search?q=' + encodeURIComponent('可以搜到'))

  assert.deepEqual(res.body.groups.map(g => g.tabId), ['unknown'])
  assert.equal(res.body.groups[0].hits[0].kind, 'unknown')
})

test('重新生成后换库并重启，只有原库能继续并接收结果', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home, { vault: { [PATH]: unknownFile(TODAY, '甲') } })
  const vaultB = await makeTempDir(t, 'beer-vault-b-', { [PATH]: unknownFile(TODAY, '乙') })
  await beer.api('POST', '/unknown/regenerate', { prompt: '甲库提示' })
  succeed(home, 'e1')
  await beer.api('PUT', '/vault', { path: vaultB })
  const reopened = await beer.restart()
  const other = await reopened.api('GET', '/unknown?ensure=1')
  assert.equal(other.body.essay.title, '乙')
  assert.equal(other.body.job, null)
  assert.deepEqual(home.state.deleted, [])
  await reopened.api('POST', '/unknown/regenerate', { prompt: '乙库提示' })
  await reopened.api('PUT', '/vault', { path: beer.vault })
  assert.equal((await reopened.api('GET', '/unknown')).body.essay.prompt, '甲库提示')
  assert.deepEqual(home.state.deleted, ['e1'])
  await reopened.api('PUT', '/vault', { path: vaultB })
  assert.equal((await reopened.api('GET', '/unknown')).body.job.prompt, '乙库提示')
})

test('Home 返回结果时切换地址，即使两边任务编号相同也不落库或误删，切回后能续取', async t => {
  const first = await homeWithEssays(t)
  const other = await homeWithEssays(t)
  let switchHome = false
  const beer = await newBeer(t, first, {
    async fetch(url, options) {
      const response = await fetch(url, options)
      if (!switchHome) return response
      switchHome = false
      const body = await response.text()
      await beer.api('PUT', '/settings/services/home', { enabled: true, base: other.url })
      await beer.api('PUT', '/settings/secrets/home-api-key', { value: 'other-key', base: other.url })
      return new Response(body)
    },
  })
  await beer.api('POST', '/unknown/regenerate', { prompt: '甲的提示' })
  succeed(first, 'e1')
  succeed(other, 'e1', { ...RESULT, title: '另一台的文章' })
  switchHome = true
  const pending = await beer.api('GET', '/unknown')
  assert.equal(pending.status, 409)
  assert.deepEqual(await listFiles(beer.vault), [])
  const restarted = await beer.restart()
  assert.equal((await restarted.api('GET', '/unknown')).body.job, null)
  assert.deepEqual(other.requests, [])
  assert.deepEqual(first.state.deleted, [])
  await restarted.api('PUT', '/settings/services/home', { enabled: true, base: first.url })
  assert.equal((await restarted.api('GET', '/unknown')).body.essay.prompt, '甲的提示')
  assert.deepEqual(first.state.deleted, ['e1'])
})

test('重新生成期间本地改稿不覆盖，重启仍报告冲突，恢复原稿后可继续取回', async t => {
  const home = await homeWithEssays(t)
  const initial = unknownFile(TODAY, '原稿')
  const beer = await newBeer(t, home, { vault: { [PATH]: initial } })
  await beer.api('POST', '/unknown/regenerate', { prompt: '火山' })
  const path = join(beer.vault, PATH)
  await writeFile(path, '本地改稿')
  succeed(home, 'e1')
  const restarted = await beer.restart()
  const res = await restarted.api('GET', '/unknown?ensure=1')
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'unknown_conflict')
  assert.equal(await readFile(path, 'utf8'), '本地改稿')
  assert.deepEqual(home.state.deleted, [])
  await writeFile(path, initial)
  assert.equal((await restarted.api('GET', '/unknown')).body.essay.prompt, '火山')
  assert.deepEqual(home.state.deleted, ['e1'])
})

test('重新提交收到编号时已切库，仍保留原库任务，不在新库轮询', async t => {
  const home = await homeWithEssays(t)
  const vaultB = await makeTempDir(t, 'beer-vault-b-')
  const beer = await newBeer(t, home, {
    async fetch(url, options) {
      const response = await fetch(url, options)
      if (options.method === 'POST') await beer.api('PUT', '/vault', { path: vaultB })
      return response
    },
  })
  const res = await beer.api('POST', '/unknown/regenerate', { prompt: '原库提示' })
  assert.equal(res.status, 409)
  assert.equal((await beer.api('GET', '/unknown')).body.job, null)
  assert.deepEqual(home.requests.map(r => r.method), ['POST'])
  await beer.api('PUT', '/vault', { path: beer.vault })
  assert.equal((await beer.api('GET', '/unknown')).body.job.prompt, '原库提示')
})

test('旧版全局任务无从确认归属，重启、轮询和重新生成都保留原记录且不访问它', async t => {
  const home = await homeWithEssays(t)
  const legacy = JSON.stringify({ id: 'old', prompt: '旧提示', status: 'running', date: TODAY, overwrite: true })
  const dataDir = await makeTempDir(t, 'beer-data-', { 'unknown-job.json': legacy })
  const beer = await newBeer(t, home, { dataDir })
  succeed(home, 'old')
  assert.equal((await beer.api('GET', '/unknown')).body.job, null)
  const restarted = await beer.restart()
  const res = await restarted.api('POST', '/unknown/regenerate', { prompt: '新提示' })
  assert.equal(res.body.job.prompt, '新提示')
  assert.deepEqual(home.requests.map(r => r.path), ['/essays', '/essays/e1'])
  assert.equal(await readFile(join(dataDir, 'unknown-job.json'), 'utf8'), legacy)
})

test('首次生成期间有本地新稿，保留新稿及 Home 成功结果', async t => {
  const home = await homeWithEssays(t)
  const beer = await newBeer(t, home)
  await beer.api('GET', '/unknown?ensure=1')
  await mkdir(join(beer.vault, '内容库/未知之境'), { recursive: true })
  await writeFile(join(beer.vault, PATH), '本地新稿')
  succeed(home, 'e1')
  const res = await beer.api('GET', '/unknown')
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'unknown_conflict')
  assert.equal(await readFile(join(beer.vault, PATH), 'utf8'), '本地新稿')
  assert.deepEqual(home.state.deleted, [])
})
