import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startBeer } from './helpers/beer.js'
import { BUILTIN_PLATFORMS, firstLinkOf, matchPlatform } from '../src/link-platforms.js'

const FIXTURE = JSON.parse(await readFile(new URL('../../contracts/link_platforms.json', import.meta.url), 'utf8'))
const NOW = () => new Date(2026, 10, 26, 12, 0, 0)
const SHARE_TEXT = '46 周末散步 发布了一篇小红书笔记，快来看吧！ 😆 AbCdEf 😆 http://xhslink.com/a/AbCdEf，复制本条信息，打开【小红书】App查看精彩内容！'
const SHARE_LINK = 'http://xhslink.com/a/AbCdEf'
const X_POST = 'https://x.com/jack/status/20'
const PAGE = '<html><head><title>页面标题</title><meta property="og:description" content="页面简介"></head><body><article><p>页面正文第一段。</p></article></body></html>'

test('内置清单和本机平台样例一模一样', () => {
  assert.deepEqual(BUILTIN_PLATFORMS.map(p => ({ ...p })), FIXTURE.platforms)
})

test('共用样例链接：内置清单的匹配结果和样例一致', () => {
  for (const [url, key] of FIXTURE.samples) {
    assert.equal(matchPlatform(url)?.key ?? null, key, url)
  }
})

test('从分享文字里取第一个链接', () => {
  assert.equal(firstLinkOf(SHARE_TEXT), SHARE_LINK)
  assert.equal(firstLinkOf(`  ${X_POST}  `), X_POST)
  assert.equal(firstLinkOf('看这个 https://www.bilibili.com/video/BV1xx411c7mD?p=2. 还有 https://youtu.be/x'), 'https://www.bilibili.com/video/BV1xx411c7mD?p=2')
  assert.equal(firstLinkOf('（https://x.com/jack/status/20）'), X_POST)
  assert.equal(firstLinkOf('没有链接'), null)
  assert.equal(firstLinkOf(undefined), null)
})

test('知乎文章、知乎回答、X 主页不交给家里，照普通链接抓正文', async t => {
  const pages = []
  const beer = await startBeer(t, { config: { webCapture: true }, fetch: async url => { pages.push(url); return new Response(PAGE) }, now: NOW })
  const urls = ['https://zhuanlan.zhihu.com/p/123', 'https://www.zhihu.com/question/1/answer/2', 'https://x.com/jack']
  for (const url of urls) {
    const res = await beer.api('POST', '/materials/import/url', { url })
    assert.equal(res.status, 201, url)
    assert.equal(res.body.entry.type, '链接')
  }
  assert.deepEqual(pages, urls)
})
