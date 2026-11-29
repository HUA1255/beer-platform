// 平台清单和通用链接入口（#64）：内置清单 = 家里清单的离线副本，和家里用同一组样例链接
// （home/tests/fixtures/link_platforms.json）；从分享文字里取链接；家里交回的链接按普通链接存。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, listFiles } from './helpers/beer.js'
import { BUILTIN_PLATFORMS, HANDBACK_CODES, firstLinkOf, matchPlatform, validPlatforms } from '../src/link-platforms.js'
import { createSaveMaterialTool, formatVideoSubmission, saveMaterial } from '../src/modules/material-import.js'

const FIXTURE = JSON.parse(await readFile(new URL('../../home/tests/fixtures/link_platforms.json', import.meta.url), 'utf8'))
const HOME_KEY = 'home-key-1'
const NOW = () => new Date(2026, 10, 26, 12, 0, 0)
const SHARE_TEXT = '46 周末散步 发布了一篇小红书笔记，快来看吧！ 😆 AbCdEf 😆 http://xhslink.com/a/AbCdEf，复制本条信息，打开【小红书】App查看精彩内容！'
const SHARE_LINK = 'http://xhslink.com/a/AbCdEf'
const X_POST = 'https://x.com/jack/status/20'
const PAGE = '<html><head><title>页面标题</title><meta property="og:description" content="页面简介"></head><body><article><p>页面正文第一段。</p></article></body></html>'

function linkView(over = {}) {
  return {
    id: 'link-1', kind: 'video', filename: over.source_url ?? SHARE_LINK, title: over.source_url ?? SHARE_LINK,
    source_url: SHARE_LINK, platform: 'xiaohongshu', platform_name: '小红书', status: 'processing',
    steps: [{ key: 'upload', name: '提交链接', status: 'done' }, { key: 'resolve', name: '解析', status: 'pending' }],
    progress: 0, error_code: null, error: null, retryable: null, summary: null, summary_type: null, prefer: 'asr',
    ...over,
  }
}

function home(t, extra = {}) {
  return startFake(t, {
    'GET /links/platforms': () => ({ platforms: FIXTURE.platforms }),
    'POST /links': (_req, body) => ({ status: 201, body: linkView({ source_url: body?.url }) }),
    ...extra,
  })
}

/** 家里之外的网址一律回同一张页面，记下抓了哪些。 */
function pageFetch(homeUrl, pages = [], { fail = false } = {}) {
  return (url, init) => {
    if (String(url).startsWith(homeUrl)) return fetch(url, init)
    pages.push(String(url))
    if (fail) return Promise.reject(new TypeError('fetch failed'))
    return Promise.resolve(new Response(PAGE, { status: 200, headers: { 'content-type': 'text/html' } }))
  }
}

function calls(fake) {
  return fake.requests.filter(r => r.path !== '/links/platforms')
}

async function entries(vault) {
  return (await listFiles(vault)).filter(p => /^内容库\/素材\/\d{4}-/.test(p))
}

// ---- 清单和样例 ----

test('内置清单和家里的清单（共用样例里的 platforms）一模一样', () => {
  assert.deepEqual(BUILTIN_PLATFORMS.map(p => ({ ...p })), FIXTURE.platforms)
})

test('共用样例链接：内置清单的匹配结果和家里一致', () => {
  for (const [url, key] of FIXTURE.samples) {
    assert.equal(matchPlatform(url)?.key ?? null, key, url)
  }
})

test('家里给的清单逐项校验，有一项不对就整份不用', () => {
  assert.deepEqual(validPlatforms(FIXTURE.platforms).map(p => ({ ...p })), FIXTURE.platforms)
  assert.equal(validPlatforms([]), null)
  assert.equal(validPlatforms(null), null)
  assert.equal(validPlatforms([{ key: 'a', name: 'A', hosts: [], path: null }]), null)
  assert.equal(validPlatforms([{ key: 'a', name: 'A', hosts: ['a.com'], path: '(' }]), null)
  assert.equal(validPlatforms([{ key: 'a', name: 'A', hosts: ['a.com'] }]), null)
})

test('从分享文字里取第一个链接', () => {
  assert.equal(firstLinkOf(SHARE_TEXT), SHARE_LINK)
  assert.equal(firstLinkOf(`  ${X_POST}  `), X_POST)
  assert.equal(firstLinkOf('看这个 https://www.bilibili.com/video/BV1xx411c7mD?p=2. 还有 https://youtu.be/x'), 'https://www.bilibili.com/video/BV1xx411c7mD?p=2')
  assert.equal(firstLinkOf('（https://x.com/jack/status/20）'), X_POST)
  assert.equal(firstLinkOf('没有链接'), null)
  assert.equal(firstLinkOf(undefined), null)
})

test('家里退回 Beer 的错误码：只剩没有视频的 X 帖子（小红书图文笔记 #65 起由家里抓取）', () => {
  assert.deepEqual([...HANDBACK_CODES], ['NO_VIDEO_IN_POST'])
})

// ---- 读家里的清单 ----

test('第一次用到时读家里的清单并缓存；面板从 /links/platforms 拿到同一份', async t => {
  const custom = [...FIXTURE.platforms, { key: 'demo', name: '演示站', hosts: ['demo.example'], path: '^/v/' }]
  const fake = await home(t, { 'GET /links/platforms': () => ({ platforms: custom }) })
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY } })

  const res = await beer.api('GET', '/links/platforms')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.platforms, custom)
  // 家里清单里多出来的平台也交给家里
  assert.equal((await beer.api('POST', '/materials/import/url', { url: 'https://demo.example/v/1' })).status, 202)
  assert.equal(fake.requests.filter(r => r.path === '/links/platforms').length, 1, '读过一次就缓存')
})

test('家里没有清单接口（旧版本）时用内置清单，5 分钟内不再问', async t => {
  let clock = NOW()
  const fake = await home(t, { 'GET /links/platforms': () => ({ status: 404, body: { detail: 'Not Found' } }) })
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, now: () => clock })

  assert.deepEqual((await beer.api('GET', '/links/platforms')).body.platforms, FIXTURE.platforms)
  assert.equal((await beer.api('POST', '/materials/import/url', { url: X_POST })).status, 202)
  assert.equal(fake.requests.filter(r => r.path === '/links/platforms').length, 1)
  clock = new Date(clock.getTime() + 6 * 60 * 1000)
  await beer.api('GET', '/links/platforms')
  assert.equal(fake.requests.filter(r => r.path === '/links/platforms').length, 2, '过了 5 分钟再问一次')
})

// ---- 提交 ----

test('小红书整段分享文字：取出链接交给家里 POST /links', async t => {
  const fake = await home(t)
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages) })

  const res = await beer.api('POST', '/materials/import/url', { url: SHARE_TEXT })
  assert.equal(res.status, 202)
  assert.deepEqual(calls(fake).map(r => [r.method, r.path, r.body]), [['POST', '/links', { url: SHARE_LINK, prefer: 'asr' }]])
  assert.deepEqual(pages, [])
  assert.deepEqual(await entries(beer.vault), [])
})

test('X 单条帖子、知乎 zvideo 交给家里', async t => {
  const fake = await home(t)
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY } })
  for (const url of [X_POST, 'https://www.zhihu.com/zvideo/1234567890']) {
    assert.equal((await beer.api('POST', '/materials/import/url', { url })).status, 202, url)
  }
  assert.deepEqual(calls(fake).map(r => r.body.url), [X_POST, 'https://www.zhihu.com/zvideo/1234567890'])
})

test('知乎文章、知乎回答、X 主页不交给家里，照普通链接抓正文', async t => {
  const fake = await home(t)
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages), now: NOW })
  const urls = ['https://zhuanlan.zhihu.com/p/123', 'https://www.zhihu.com/question/1/answer/2', 'https://x.com/jack']
  for (const url of urls) {
    const res = await beer.api('POST', '/materials/import/url', { url })
    assert.equal(res.status, 201, url)
    assert.equal(res.body.entry.type, '链接')
  }
  assert.deepEqual(calls(fake), [])
  assert.deepEqual(pages, urls)
})

test('录音分页的链接框（platformOnly）只收清单里的链接，其他链接 400、不抓页面', async t => {
  const fake = await home(t)
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages) })
  const bad = await beer.api('POST', '/materials/import/url', { url: 'https://zhuanlan.zhihu.com/p/1', platformOnly: true })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'url_not_platform')
  assert.match(bad.body.error.message, /B 站、YouTube、X、知乎、小红书/)
  assert.deepEqual(pages, [])
  const ok = await beer.api('POST', '/materials/import/url', { url: SHARE_TEXT, platformOnly: true })
  assert.equal(ok.status, 202)
})

test('AI 工具：整段分享文字也交给家里；说明里列出支持的平台', async t => {
  const fake = await home(t)
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY } })
  const saved = await saveMaterial(beer.context, { title: '散步', url: SHARE_TEXT })
  assert.equal(saved.video.id, 'link-1')
  assert.equal(calls(fake)[0].body.url, SHARE_LINK)

  const tool = createSaveMaterialTool(config => config, beer.context)
  for (const word of ['B 站', 'YouTube', 'X 的单条帖子', '知乎视频', '小红书', 'xhslink.com', '整段分享文字']) {
    assert.ok(tool.description.includes(word), word)
  }
  const text = formatVideoSubmission(linkView())
  assert.match(text, /小红书/)
  assert.match(text, /提交链接 → 解析/)
  assert.match(text, /补上后面的步骤/)
  assert.match(text, /「图文」的条目/)
  assert.match(text, /按普通链接存成「链接」条目/)
})

// ---- 家里交回的链接 ----

function failedLink(over = {}) {
  return linkView({
    status: 'failed', title: '周末散步', error_code: 'UNSUPPORTED_NOTE_KIND', error: '这是小红书图文笔记', retryable: false,
    steps: [{ key: 'upload', name: '提交链接', status: 'done' }, { key: 'resolve', name: '解析', status: 'failed' }],
    ...over,
  })
}

function homeWithFailed(t, recordings) {
  return home(t, { 'GET /recordings': () => ({ recordings }) })
}

test('取回：#65 之前留下的 UNSUPPORTED_NOTE_KIND 失败记录不再交回，不写条目', async t => {
  const fake = await homeWithFailed(t, [failedLink()])
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages), now: NOW })

  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 200)
  assert.equal(res.body.handedBack, undefined)
  assert.deepEqual(pages, [])
  assert.deepEqual(await entries(beer.vault), [])
})

test('取回：没有视频的 X 帖子按普通链接存成「链接」条目，只存一次', async t => {
  const fake = await homeWithFailed(t, [failedLink({
    source_url: X_POST, title: '一条帖子', platform: 'x', platform_name: 'X', error_code: 'NO_VIDEO_IN_POST',
  })])
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages), now: NOW })

  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 200)
  const entry = '内容库/素材/2026-11-26-一条帖子'
  assert.deepEqual(res.body.handedBack, [{ id: 'link-1', code: 'NO_VIDEO_IN_POST', path: entry }])
  assert.deepEqual(pages, [X_POST])
  const note = await readFile(join(beer.vault, entry, 'index.md'), 'utf8')
  assert.match(note, /^类型: 链接$/m)
  assert.match(note, new RegExp(`^来源: ${X_POST}$`, 'm'))
  assert.match(note, /^录音编号: link-1$/m)
  assert.match(note, /页面正文第一段/)
  // 家里的记录不动：不确认入库、不删
  assert.ok(!fake.requests.some(r => r.method !== 'GET'))

  const again = await beer.api('POST', '/recordings/sync')
  assert.equal(again.body.handedBack, undefined)
  assert.deepEqual(await entries(beer.vault), [`${entry}/index.md`])
})

test('取回：没有视频的 X 帖子（NO_VIDEO_IN_POST）页面抓不到也写一条，标题用域名加路径', async t => {
  const fake = await homeWithFailed(t, [failedLink({
    id: 'x-1', source_url: X_POST, title: X_POST, platform: 'x', platform_name: 'X', error_code: 'NO_VIDEO_IN_POST',
  })])
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, [], { fail: true }), now: NOW })

  const res = await beer.api('POST', '/recordings/sync')
  const [handed] = res.body.handedBack
  assert.equal(handed.code, 'NO_VIDEO_IN_POST')
  const note = await readFile(join(beer.vault, handed.path, 'index.md'), 'utf8')
  assert.match(note, /^标题: x\.com\/jack\/status\/20$/m)
  assert.match(note, /^类型: 链接$/m)
  assert.match(note, /^来源平台: X$/m)
  assert.match(note, /^录音编号: x-1$/m)
  assert.match(note, /页面没抓到/)
  assert.ok(note.includes(`链接：${X_POST}`))
})

test('取回：其他失败的链接不动', async t => {
  const fake = await homeWithFailed(t, [failedLink({ error_code: 'VIDEO_LOGIN_REQUIRED', retryable: true })])
  const pages = []
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, fetch: pageFetch(fake.url, pages), now: NOW })
  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.body.handedBack, undefined)
  assert.deepEqual(pages, [])
  assert.deepEqual(await entries(beer.vault), [])
})

test('取回：「视频」条目写上来源平台', async t => {
  const ready = linkView({
    status: 'ready', title: '周末散步', summary_type: '视频',
    steps: ['upload', 'resolve', 'queue', 'transcribe', 'summarize'].map(key => ({ key, name: key, status: 'done' }))
      .concat([{ key: 'store', name: '入库', status: 'pending' }]),
  })
  const fake = await home(t, {
    'GET /recordings': req => ({ recordings: req.url.includes('status=ready') ? [ready] : [] }),
    'GET /recordings/link-1/transcript': () => ({
      id: 'link-1', kind: 'video', title: '周末散步', source_url: SHARE_LINK, markdown: '全文', srt: '', summary: '摘要', summary_type: '视频',
      source: { type: 'direct', title: '周末散步', author: '小林', platform: 'xiaohongshu', text_source: 'asr' },
    }),
    'POST /recordings/link-1/stored': () => ready,
  })
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, now: NOW })
  const res = await beer.api('POST', '/recordings/sync')
  const note = await readFile(join(beer.vault, res.body.imported[0].path, 'index.md'), 'utf8')
  assert.match(note, /^类型: 视频$/m)
  assert.match(note, /^来源平台: 小红书$/m)
  assert.match(note, /^作者: 小林$/m)
})
