// 小红书图文、混合笔记（#65）：家里视图里 kind 为 note，取回时写成「图文」条目：
// index.md（属性 + 摘要）、原文.md（正文加图上文字）、原图（经家里下载）；混合笔记另有 transcript.md / .srt。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, listFiles } from './helpers/beer.js'

const HOME_KEY = 'home-key-1'
const NOW = () => new Date(2026, 10, 26, 12, 0, 0)
const SHARE_LINK = 'http://xhslink.com/a/AbCdEf'
const NOTE_URL = 'https://www.xiaohongshu.com/explore/68a1b2c3d4e5f60718293a4b?xsec_token=abc'
const ENTRY = '内容库/素材/2026-11-26-周末散步'
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0x01, 0x02])
const WEBP = Buffer.from('RIFF-webp-bytes')

function noteView(over = {}) {
  return {
    id: 'note-1', kind: 'note', note_kind: 'image', filename: SHARE_LINK, title: '周末散步', source_url: SHARE_LINK,
    platform: 'xiaohongshu', platform_name: '小红书', author: '小林', status: 'ready',
    steps: ['upload', 'resolve', 'collect', 'read_images', 'summarize'].map(key => ({ key, name: key, status: 'done' }))
      .concat([{ key: 'store', name: '入库', status: 'pending' }]),
    progress: 0, error_code: null, error: null, retryable: null,
    summary: '## 一句话概括\n\n江边散步。', summary_type: '图文', prefer: 'asr',
    ...over,
  }
}

function transcriptOf(over = {}, note = {}) {
  return {
    id: 'note-1', kind: 'note', title: '周末散步', source_url: SHARE_LINK,
    markdown: null, srt: null, summary: '## 一句话概括\n\n江边散步。', summary_type: '图文',
    source: { title: '周末散步', author: '小林', platform: 'xiaohongshu', page_url: NOTE_URL },
    image_text: '## 图 1\n文字：江边的风',
    note: {
      kind: 'image', note_id: '68a1b2c3d4e5f60718293a4b', canonical_url: NOTE_URL, title: '周末散步', desc: '周末去江边散步。',
      author: '小林', author_id: 'u1', published_at: '2025-11-24T16:00:00+00:00', tags: ['散步', '城市'],
      counts: { liked: 1200, collected: 34, commented: 5, shared: 3 },
      files: [
        { id: 'f1', filename: '01.jpg', content_type: 'image/jpeg', size_bytes: 5 },
        { id: 'f2', filename: '02.webp', content_type: 'image/webp', size_bytes: 15 },
      ],
      ...note,
    },
    ...over,
  }
}

function home(t, { view = noteView(), transcript = transcriptOf(), files = {} } = {}) {
  const images = { f1: { raw: JPG, contentType: 'image/jpeg' }, f2: { raw: WEBP, contentType: 'image/webp' }, ...files }
  const routes = {
    'GET /recordings': () => ({ recordings: [view] }),
    [`GET /recordings/${view.id}/transcript`]: () => transcript,
    [`POST /recordings/${view.id}/stored`]: () => ({ ...view, status: 'stored' }),
  }
  for (const [id, reply] of Object.entries(images)) {
    routes[`GET /recordings/${view.id}/files/${id}`] = () => reply
  }
  return startFake(t, routes)
}

async function start(t, fake) {
  return startBeer(t, { vault: {}, config: { homeApiBase: fake.url }, secrets: { 'home-api-key': HOME_KEY }, now: NOW })
}

async function entryFiles(vault) {
  return (await listFiles(vault)).filter(p => p.startsWith(ENTRY + '/'))
}

test('取回图文笔记：写成「图文」条目，带属性、摘要、原文和原图，然后确认入库', async t => {
  const fake = await home(t)
  const beer = await start(t, fake)

  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.imported.map(i => i.path), [ENTRY])
  assert.deepEqual(await entryFiles(beer.vault), [`${ENTRY}/01.jpg`, `${ENTRY}/02.webp`, `${ENTRY}/index.md`, `${ENTRY}/原文.md`])

  const index = await readFile(join(beer.vault, ENTRY, 'index.md'), 'utf8')
  const published = new Date('2025-11-24T16:00:00+00:00')
  const pad = n => String(n).padStart(2, '0')
  const localPublished = `${published.getFullYear()}-${pad(published.getMonth() + 1)}-${pad(published.getDate())} ${pad(published.getHours())}:${pad(published.getMinutes())}`
  assert.equal(index, [
    '---',
    '标题: 周末散步',
    '类型: 图文',
    '摘要类型: 图文',
    '状态: 待整理',
    `来源: ${SHARE_LINK}`,
    '来源平台: 小红书',
    '作者: 小林',
    `发布时间: ${localPublished}`,
    '话题: [散步, 城市]',
    '点赞: 1200',
    '收藏: 34',
    '评论: 5',
    '分享: 3',
    '录音编号: note-1',
    '日期: 2026-11-26',
    '---',
    '',
    '## 一句话概括',
    '',
    '江边散步。',
    '',
  ].join('\n'))

  const original = await readFile(join(beer.vault, ENTRY, '原文.md'), 'utf8')
  assert.match(original, /^# 周末散步$/m)
  assert.match(original, /周末去江边散步。/)
  assert.match(original, /## 图上文字\n\n## 图 1\n文字：江边的风/)

  assert.deepEqual(await readFile(join(beer.vault, ENTRY, '01.jpg')), JPG)
  assert.deepEqual(await readFile(join(beer.vault, ENTRY, '02.webp')), WEBP)
  assert.ok(fake.requests.some(r => r.method === 'POST' && r.path === '/recordings/note-1/stored'))
  // 话题只是属性，不进标签表
  assert.ok(!(await listFiles(beer.vault)).includes('内容库/素材/标签表.md'))

  // 再取回一次不重复写
  const again = await beer.api('POST', '/recordings/sync')
  assert.deepEqual(again.body.imported, [])
  assert.equal((await listFiles(beer.vault)).filter(p => p.endsWith('/index.md')).length, 1)
})

test('取回混合笔记：一个条目，另有 transcript.md / transcript.srt', async t => {
  const fake = await home(t, {
    view: noteView({ note_kind: 'mixed' }),
    transcript: transcriptOf({ source_verified: true, source: { type: 'direct', page_url: NOTE_URL }, markdown: '**说话人 1** [00:00]\n大家好', srt: '1\n00:00:00,000 --> 00:00:01,000\n大家好\n' },
      { kind: 'mixed' }),
  })
  const beer = await start(t, fake)
  await beer.api('POST', '/recordings/sync')
  const files = await entryFiles(beer.vault)
  assert.ok(files.includes(`${ENTRY}/transcript.md`) && files.includes(`${ENTRY}/transcript.srt`))
  assert.match(await readFile(join(beer.vault, ENTRY, 'transcript.md'), 'utf8'), /大家好/)
  assert.match(await readFile(join(beer.vault, ENTRY, 'index.md'), 'utf8'), /^类型: 图文$/m)
})

test('取回：缺一张原图也不写半条素材，不确认入库', async t => {
  const fake = await home(t, { files: { f2: { status: 404, body: { detail: '没了', error_code: 'FILE_NOT_FOUND' } } } })
  const beer = await start(t, fake)
  const res = await beer.api('POST', '/recordings/sync')
  assert.deepEqual(res.body.imported, [])
  assert.equal(res.body.skipped[0].missing, '02.webp')
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
})

test('取回：取原图时家里出错（5xx）整条先不写，也不确认入库', async t => {
  const fake = await home(t, { files: { f2: { status: 502, body: { detail: 'Brew 连不上', error_code: 'BREW_UNREACHABLE' } } } })
  const beer = await start(t, fake)
  const res = await beer.api('POST', '/recordings/sync')
  assert.equal(res.status, 502)
  assert.deepEqual(await entryFiles(beer.vault), [])
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
})

test('取回：图片齐全且原帖确实没有文字时原文.md 写明', async t => {
  const fake = await home(t, { transcript: transcriptOf({ image_text: '' }, { desc: '' }) })
  const beer = await start(t, fake)
  await beer.api('POST', '/recordings/sync')
  const original = await readFile(join(beer.vault, ENTRY, '原文.md'), 'utf8')
  assert.match(original, /（笔记没有正文）/)
  assert.match(original, /（没有读出图上的文字）/)
})

test('重新总结图文条目：只改 摘要类型 和正文，类型仍是「图文」', async t => {
  const view = noteView()
  const fake = await startFake(t, {
    'GET /recordings': () => ({ recordings: [view] }),
    'GET /recordings/note-1/transcript': () => transcriptOf(),
    'GET /recordings/note-1/files/f1': () => ({ raw: JPG, contentType: 'image/jpeg' }),
    'GET /recordings/note-1/files/f2': () => ({ raw: WEBP, contentType: 'image/webp' }),
    'POST /recordings/note-1/stored': () => ({ ...view, status: 'stored' }),
    'POST /recordings/note-1/resummarize': () => ({ ...view, status: 'stored', summary: '新的摘要', summary_type: '口述灵感' }),
  })
  const beer = await start(t, fake)
  await beer.api('POST', '/recordings/sync')
  const res = await beer.api('POST', '/recordings/note-1/summarize', { type: '口述灵感' })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const index = await readFile(join(beer.vault, ENTRY, 'index.md'), 'utf8')
  assert.match(index, /^类型: 图文$/m)
  assert.match(index, /^摘要类型: 口述灵感$/m)
  assert.match(index, /新的摘要/)
})

test('图文：存在缺失或冲突的清单、正文、图片时，整条留在 Home 待处理', async t => {
  const transcript = transcriptOf()
  const [a, b] = transcript.note.files
  const fake = await home(t, { transcript })
  const beer = await start(t, fake)
  for (const [missing, note] of [
    ['manifest', { manifest_incomplete: true }],
    ['manifest', { files: [] }],
    ['manifest', { files: [a, a] }],
    ['manifest', { files: [a, { ...b, filename: '01.JPG' }] }],
    ['原文.md', { desc: null }],
    ['01.jpg', { files: [{ ...a, size_bytes: 10 }] }],
    ['01.jpg', { files: [{ ...a, content_type: 'image/png' }] }],
    ['01.jpg', { files: [{ ...a, sha256: '0'.repeat(64) }] }],
  ]) {
    transcript.note = transcriptOf({}, note).note
    const result = await beer.api('POST', '/recordings/sync')
    assert.equal(result.body.skipped[0]?.missing, missing, JSON.stringify(note))
    assert.deepEqual(await listFiles(beer.vault), [])
  }
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
})

test('图文：重启后只补齐核实过的缺图，保留原文修改和已有图片', async t => {
  const fake = await home(t)
  const beer = await start(t, fake)
  const sync = beer => beer.api('POST', '/recordings/sync')
  await sync(beer)
  const stored = () => fake.requests.filter(r => r.method === 'POST').length
  const next = await beer.restart()
  const photo = join(beer.vault, ENTRY, '01.jpg')
  await unlink(photo)
  const retry = await sync(next)
  assert.deepEqual(retry.body.imported, [])
  assert.equal(retry.body.skipped[0].reason, undefined)
  assert.deepEqual(await readFile(photo), JPG)
  assert.equal(stored(), 2)
  await writeFile(photo, '已经编辑')
  assert.equal((await sync(next)).body.skipped[0].missing, '01.jpg')
  assert.equal(await readFile(photo, 'utf8'), '已经编辑')
  await writeFile(join(beer.vault, ENTRY, '原文.md'), '编辑后的原文')
  await unlink(photo)
  assert.equal((await sync(next)).body.skipped[0].missing, '原文.md')
  assert.equal(await readFile(join(beer.vault, ENTRY, '原文.md'), 'utf8'), '编辑后的原文')
  assert.equal(stored(), 2)
  assert.deepEqual((await listFiles(beer.vault)).filter(p => p.endsWith('/index.md')), [ENTRY + '/index.md'])
})

test('图文：解析页面和采集笔记的地址、编号、平台必须匹配', async t => {
  const transcript = transcriptOf()
  const fake = await home(t, { transcript })
  const beer = await start(t, fake)
  for (const note of [
    { note_id: 'other' },
    { canonical_url: NOTE_URL + '2' },
    { platform: 'x' },
  ]) {
    transcript.note = transcriptOf({}, note).note
    const result = await beer.api('POST', '/recordings/sync')
    assert.equal(result.body.skipped[0]?.missing, 'source')
  }
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.ok(!fake.requests.some(r => r.method === 'POST'))
})
