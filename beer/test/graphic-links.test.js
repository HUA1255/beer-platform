// 公众号文章、X 帖子（#97）：家里视图里 kind 为 note，取回时和小红书一样写成「图文」条目。
// 不同的是正文是 Markdown（note.text），里面的配图地址换成条目里的本地原图；来源平台写公众号或 X。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, listFiles } from './helpers/beer.js'

const HOME_KEY = 'home-key-1'
const NOW = () => new Date(2026, 11, 14, 12, 0, 0)
const WECHAT_URL = 'https://mp.weixin.qq.com/s/AbC-dEf_123xyz'
const X_URL = 'https://x.com/jack/status/20'
const IMG1 = 'https://mmbiz.qpic.cn/a/1.jpg'
const IMG2 = 'https://mmbiz.qpic.cn/a/2.png'
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0x01])
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

function view(over = {}) {
  return {
    id: 'g-1', kind: 'note', note_kind: 'article', filename: WECHAT_URL, title: '一篇公众号文章', source_url: WECHAT_URL,
    platform: 'wechat', platform_name: '公众号', author: '某某公众号', status: 'ready',
    steps: ['upload', 'resolve', 'collect', 'read_images', 'summarize'].map(key => ({ key, name: key, status: 'done' }))
      .concat([{ key: 'store', name: '入库', status: 'pending' }]),
    progress: 0, error_code: null, error: null, retryable: null,
    summary: '## 一句话概括\n\n一篇文章。', summary_type: '图文', prefer: 'asr',
    ...over,
  }
}

function transcript(over = {}, note = {}) {
  return {
    id: 'g-1', kind: 'note', title: '一篇公众号文章', source_url: WECHAT_URL,
    markdown: null, srt: null, summary: '## 一句话概括\n\n一篇文章。', summary_type: '图文',
    source: { title: '一篇公众号文章', author: '某某公众号', platform: 'wechat', page_url: WECHAT_URL },
    image_text: '## 图 1\n文字：标题图',
    note: {
      kind: 'article', platform: 'wechat', note_id: null, canonical_url: WECHAT_URL, title: '一篇公众号文章',
      desc: null, text: `## 第一节\n\n开头。\n\n![](${IMG1})\n\n中间。\n\n![](${IMG2})\n\n结尾。`,
      author: null, author_id: null, account: '某某公众号', username: null,
      published_at: '2026-12-01T00:00:00+00:00', tags: null, counts: null, images: [IMG1, IMG2], quote: null,
      files: [
        { id: 'f1', filename: '01.jpg', content_type: 'image/jpeg', size_bytes: 4 },
        { id: 'f2', filename: '02.png', content_type: 'image/png', size_bytes: 4 },
      ],
      ...note,
    },
    ...over,
  }
}

function home(t, { v = view(), tr = transcript(), files = {} } = {}) {
  const images = { f1: { raw: JPG, contentType: 'image/jpeg' }, f2: { raw: PNG, contentType: 'image/png' }, ...files }
  const routes = {
    'GET /recordings': () => ({ recordings: [v] }),
    [`GET /recordings/${v.id}/transcript`]: () => tr,
    [`POST /recordings/${v.id}/stored`]: () => ({ ...v, status: 'stored' }),
  }
  for (const [id, reply] of Object.entries(images)) routes[`GET /recordings/${v.id}/files/${id}`] = () => reply
  return startFake(t, routes)
}

async function sync(t, fake) {
  const beer = await startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, now: NOW })
  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 200)
  const [entry] = res.body.imported.map(i => i.path)
  assert.ok(entry, JSON.stringify(res.body))
  const read = name => readFile(join(beer.vault, entry, name), 'utf8')
  return { beer, entry, read, files: (await listFiles(beer.vault)).filter(p => p.startsWith(entry + '/')) }
}

test('公众号文章：图文条目，来源平台写公众号，原文是 Markdown 正文、配图换成本地原图', async t => {
  const fake = await home(t)
  const { entry, read, files } = await sync(t, fake)
  assert.equal(entry, '内容库/素材/2026-12-14-一篇公众号文章')
  assert.deepEqual(files, [`${entry}/01.jpg`, `${entry}/02.png`, `${entry}/index.md`, `${entry}/原文.md`])

  const index = await read('index.md')
  assert.match(index, /^类型: 图文$/m)
  assert.match(index, /^来源平台: 公众号$/m)
  assert.match(index, /^公众号: 某某公众号$/m)
  // 没写作者时作者用公众号名称
  assert.match(index, /^作者: 某某公众号$/m)
  assert.match(index, /^发布时间: 2026-12-01 \d\d:\d\d$/m)
  assert.doesNotMatch(index, /小红书|话题|点赞/)

  const original = await read('原文.md')
  assert.equal(original, [
    '# 一篇公众号文章',
    '',
    '## 正文',
    '',
    '## 第一节\n\n开头。\n\n![](./01.jpg)\n\n中间。\n\n![](./02.png)\n\n结尾。',
    '',
    '## 图上文字',
    '',
    '## 图 1\n文字：标题图',
    '',
  ].join('\n'))
})

test('公众号文章：配图无法取回时不会只存原地址并向家里确认', async t => {
  const fake = await home(t, { files: { f2: { status: 404, body: { detail: '没了', error_code: 'FILE_NOT_FOUND' } } } })
  const beer = await startBeer(t, { config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY } })
  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.body.skipped[0].missing, '02.png')
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
})

test('X 普通帖：配图不在正文里就接在「配图」一节；引用的帖子单独一节；写用户名和互动数', async t => {
  const pic = 'https://pbs.twimg.com/media/a.jpg?name=orig'
  const v = view({ id: 'g-2', note_kind: 'post', title: '今天的落日', source_url: X_URL, platform: 'x', platform_name: 'X', author: 'Jack' })
  const tr = transcript({ id: 'g-2', title: '今天的落日', source_url: X_URL, source: { page_url: X_URL }, image_text: '' }, {
    kind: 'post', platform: 'x', canonical_url: X_URL, title: null, text: '今天的落日\n真好看', author: 'Jack',
    account: null, username: 'jack', images: [pic], counts: { liked: 5, shared: 1, commented: 2 },
    quote: { author: 'Ann', username: 'ann', text: '原帖\n两行' },
    files: [{ id: 'f1', filename: '01.jpg', content_type: 'image/jpeg', size_bytes: 4 }],
  })
  const fake = await home(t, { v, tr })
  const { entry, read } = await sync(t, fake)
  assert.equal(entry, '内容库/素材/2026-12-14-今天的落日')

  const index = await read('index.md')
  assert.match(index, /^来源平台: X$/m)
  assert.match(index, /^作者: Jack$/m)
  assert.match(index, /^用户名: @jack$/m)
  assert.match(index, /^点赞: 5$/m)
  assert.match(index, /^分享: 1$/m)
  assert.match(index, /^评论: 2$/m)
  assert.doesNotMatch(index, /^公众号:|^收藏:/m)

  assert.equal(await read('原文.md'), [
    '# 今天的落日',
    '',
    '## 正文',
    '',
    '今天的落日\n真好看',
    '',
    '## 配图',
    '',
    '![](./01.jpg)',
    '',
    '## 引用的帖子',
    '',
    '> Ann @ann',
    '>',
    '> 原帖',
    '> 两行',
    '',
    '## 图上文字',
    '',
    '（没有读出图上的文字）',
    '',
  ].join('\n'))
})

test('X 长文：小标题、段落顺序和配图位置不变', async t => {
  const pic = 'https://pbs.twimg.com/media/a.jpg?name=orig'
  const text = `# 小标题一\n\n第一段。\n\n![图一](${pic})\n\n# 小标题二\n\n第二段。`
  const v = view({ id: 'g-3', note_kind: 'article', title: '一篇长文', source_url: X_URL, platform: 'x', platform_name: 'X' })
  const tr = transcript({ id: 'g-3', title: '一篇长文', source_url: X_URL, source: { page_url: X_URL } }, {
    kind: 'article', platform: 'x', canonical_url: X_URL, title: '一篇长文', text, author: 'Jack', account: null, username: 'jack',
    images: [pic], files: [{ id: 'f1', filename: '01.jpg', content_type: 'image/jpeg', size_bytes: 4 }],
  })
  const fake = await home(t, { v, tr })
  const { read } = await sync(t, fake)
  const original = await read('原文.md')
  assert.ok(original.includes('# 小标题一\n\n第一段。\n\n![图一](./01.jpg)\n\n# 小标题二\n\n第二段。'))
  assert.doesNotMatch(original, /## 配图/)
})

test('老版本家里没给平台名：按 note.platform 补上，看不出来就不写来源平台', async t => {
  const fake = await home(t, { v: view({ platform: null, platform_name: null }) })
  const { read } = await sync(t, fake)
  assert.match(await read('index.md'), /^来源平台: 公众号$/m)
})

test('X 和公众号纯文字内容跳过读图，image_text 为 null 仍保存原文并确认入库', async t => {
  for (const [platform, kind, url] of [['x', 'post', X_URL], ['wechat', 'article', WECHAT_URL]]) {
    const v = view({ platform, note_kind: kind, source_url: url })
    v.steps = v.steps.filter(s => s.key !== 'read_images')
    const tr = transcript({ source_url: url, source: { page_url: url, platform }, image_text: null },
      { platform, kind, canonical_url: url, text: '正文和[普通链接](https://example.invalid/a.jpg)，示例：`![](https://example.invalid/b.jpg)`', files: [], images: [] })
    const fake = await home(t, { v, tr })
    const { read } = await sync(t, fake)
    assert.ok((await read('原文.md')).includes(tr.note.text))
    assert.deepEqual(fake.requests.filter(r => r.method === 'POST').map(r => r.path), ['/recordings/g-1/stored'])
  }
})

async function expectIncomplete(t, v, tr, missing) {
  const fake = await home(t, { v, tr })
  const beer = await startBeer(t, { config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY } })
  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.skipped.map(s => s.missing), [missing])
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
}

test('原链接与解析、采集结果编号冲突时不入库，即使两个结果彼此一致', async t => {
  for (const [platform, url, page, note] of [
    ['x', X_URL, 'https://x.com/jack/status/21', { kind: 'post' }],
    ['wechat', WECHAT_URL, WECHAT_URL + '2', { kind: 'article' }],
    ['wechat', 'https://mp.weixin.qq.com/s?__biz=a&mid=1&idx=1',
      'https://mp.weixin.qq.com/s?__biz=a&mid=1&idx=2', { kind: 'article' }],
    ['xiaohongshu', 'https://www.rednote.com/discovery/item/123',
      'https://www.xiaohongshu.com/explore/456', { kind: 'image', note_id: '456', desc: '正文', text: null, images: null }],
  ]) {
    const v = view({ platform, source_url: url, note_kind: note.kind })
    const tr = transcript({ source_url: url, source: { page_url: page, platform } }, { platform, canonical_url: page, ...note })
    await expectIncomplete(t, v, tr, 'source')
  }
})

test('同一帖子可用 twitter 别名，公众号短链接可解析为带文章编号的链接', async t => {
  for (const [platform, url, page] of [
    ['x', 'https://twitter.com/jack/status/20/?s=20', X_URL],
    ['wechat', WECHAT_URL, 'https://mp.weixin.qq.com/s?__biz=a&mid=1&idx=1'],
  ]) {
    const v = view({ platform, source_url: url })
    const tr = transcript({ source_url: url, source: { page_url: page, platform } }, { platform, canonical_url: page })
    await sync(t, await home(t, { v, tr }))
  }
})

test('正文引用的原图不在清单中，即使图片和文件数量一致也不确认入库', async t => {
  const text = '图示\n\n![](https://example.invalid/missing.png)'
  for (const image_text of [null, '']) {
    await expectIncomplete(t, view(), transcript({ image_text }, { text, images: [], files: [] }), 'manifest')
  }
  await expectIncomplete(t, view(), transcript({}, { text }), 'manifest')
  await expectIncomplete(t, view(), transcript({ image_text: null }), '原文.md')
})

test('X 混合帖即使有视频文字稿和正文也不能缺少配图', async t => {
  const v = view({ platform: 'x', source_url: X_URL, note_kind: 'mixed' })
  const tr = transcript({
    source_url: X_URL, source: { type: 'direct', page_url: X_URL, platform: 'x' }, markdown: '视频文字稿', image_text: null,
  }, { kind: 'mixed', platform: 'x', canonical_url: X_URL, text: '帖子正文', files: [], images: [] })
  await expectIncomplete(t, v, tr, 'manifest')
})
