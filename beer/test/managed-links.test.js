import { join } from 'node:path'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { startBeer, fakeSecrets } from './helpers/beer.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const root = '/managed/links'
const url = 'https://x.com/example/status/20'
const wechat = 'https://mp.weixin.qq.com/s/example'
const offer = {
  id: 'article.save', major: 1, title: '保存图文', state: 'ready', offer_revision: 'a'.repeat(64),
  input: { kind: 'link.url', platforms: ['wechat', 'x', 'xiaohongshu'] }, options: [],
  required_outputs: ['article.md'], optional_outputs: [],
  data_use: [{ material: 'link.url', destination: '已批准站点（公众号、X、小红书）' }],
  delivery_targets: ['work'], approval: 'per_run',
}

async function setup(t) {
  const calls = []
  const mock = { operations: [offer] }
  let time = Date.UTC(2026, 1, 1)
  const options = { secrets: fakeSecrets(), now: () => new Date(time), fetch: async (address, init) => {
    const path = address.slice(base.length)
    calls.push({ address, path, method: init.method, json: init.body && JSON.parse(init.body) })
    if (path === '/v1/identity') return Response.json({ home_id: 'home-01', device_id: 'd1', role: 'device', app: 'beer', targets: mock.targets ?? ['work'] })
    const example = exchanges[{ '/v1/pairings': 'start', '/v1/pairings/p1/exchange': 'claim' }[path]]?.response
    if (example) return Response.json(example.body, { status: example.status })
    if (path === '/v1/capabilities') return Response.json({
      document: 'app.catalog', protocol: 1, home_id: 'home-01', refresh_after_seconds: 30, operations: mock.operations,
    }, { headers: { etag: '"one"', 'cache-control': 'private, no-cache' } })
    if (path === '/v1/plans') {
      const intent = JSON.parse(init.body)
      return Response.json({ ...intent, plan_id: calls.length.toString(16).padStart(32, '0'), plan_digest: 'b'.repeat(64),
        outputs: ['article.md'], retention: 'until_manual_removal', expires_in_seconds: 300,
        disclosures: intent.options.read_images ? mock.operations[0].data_use : offer.data_use, ...mock.plan })
    }
    return mock.business(path, init)
  } }
  const beer = await startBeer(t, options)
  const { body } = await beer.api('POST', '/settings/managed/start', { base })
  time += 5000
  assert.equal((await beer.api('POST', '/settings/managed/poll', body)).body.state, 'paired')
  return { beer, calls, mock, options, advance: seconds => { time += seconds * 1000 } }
}

test('只有内容服务时展示托管图文，版本、目的地或输出不匹配时关闭入口', async t => {
  const { beer, mock } = await setup(t)
  const catalog = async () => (await beer.api('POST', '/settings/managed/catalog', {})).body.article
  assert.deepEqual(await catalog(), { state: 'ready', targets: ['work'], sites: '公众号、X、小红书', vision: false,
    platforms: ['wechat', 'x', 'xiaohongshu'], uses: ['已批准站点（公众号、X、小红书）'] })
  for (const patch of [{ major: 2 }, { data_use: [] }, { required_outputs: [] }, { delivery_targets: ['other'] }]) {
    mock.operations = [{ ...offer, ...patch }]
    assert.equal((await catalog()).state, 'unsupported')
  }
  mock.operations = []
  assert.equal((await catalog()).state, 'unauthorized')
})

const input = { urls: [wechat, url], target: 'work', readImages: false }
function submit(beer, patch = {}) {
  const { urls, ...rest } = { ...input, ...patch }
  return beer.api('POST', root + '/submit', { text: urls.join('\n'), ...rest })
}
const vision = { ...offer, options: [{ id: 'read_images', type: 'boolean', default: false }], optional_outputs: ['ocr.txt'],
  data_use: [...offer.data_use, { material: 'images', destination: 'OpenCode Go / example-vision' }] }

test('混贴文字里能处理的直接提交，其余逐条说明，没有待确认这一步', async t => {
  const { beer, calls, mock } = await setup(t)
  mock.business = path => path.endsWith('/confirm') ? Response.json({ state: 'confirmed' }) : Response.json(queued, { status: 202 })
  for (const patch of [{ urls: ['没有链接'] }, { urls: ['https://x.com@evil.test/a/status/2'] }, { target: 'other' }]) {
    assert.equal((await submit(beer, patch)).status, 400)
  }
  const { body: mixed } = await beer.api('POST', root + '/inspect', { target: 'work',
    text: '看看 ' + wechat + '，还有 ' + url + ' 和 ' + url + ' https://example.com/a https://x.com/home' })
  assert.equal(mixed.duplicates, 1)
  assert.deepEqual(mixed.items.map(i => [i.url, i.operation, !!i.reason]), [[wechat, 'article.save', false],
    [url, 'article.save', false], ['https://example.com/a', undefined, true], ['https://x.com/home', undefined, true]])
  assert.ok(!calls.some(c => c.path === '/v1/plans'))
  const { body } = await submit(beer, { urls: [wechat, 'https://example.com/a'] })
  assert.equal(body.rows[0].status, 'queued')
  assert.deepEqual(body.skipped.map(i => [i.url, i.reason]), [['https://example.com/a', '暂不支持这个网站']])
  assert.equal((await beer.api('POST', root + '/confirm', { id: body.rows[0].id, approved: true })).status, 405)
})

test('读图模型换了照常提交，计划内容不符的单条不建单', async t => {
  const { beer, calls, mock } = await setup(t)
  mock.operations = [vision]
  mock.business = path => path.endsWith('/confirm') ? Response.json({ state: 'confirmed' }) : Response.json(queued, { status: 202 })
  mock.plan = { disclosures: [{ material: 'images', destination: 'OpenCode Go / new-vision' }] }
  assert.equal((await submit(beer, { urls: [url], readImages: true })).body.rows[0].status, 'queued')
  mock.plan = { retention: 'forever' }
  const [refused] = (await submit(beer, { urls: [wechat] })).body.rows
  assert.deepEqual([refused.status, refused.refusal], ['rejected', 'PLAN_MISMATCH'])
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

const runId = '1'.repeat(32)
const queued = { run_id: runId, status: 'queued', step: 'resolve', attempt: 1, retryable: false, poll_after_seconds: 3,
  status_url: '/v1/runs/' + runId }

test('整批按原计划逐项建单，丢回执跨重启只查原号，明确拒绝独立显示', async t => {
  const { beer, options, mock, calls } = await setup(t)
  mock.business = (path, init) => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path === '/v1/runs') {
      if (JSON.parse(init.body).input.url === wechat) throw Error('断线')
      return Response.json({}, { status: 403 })
    }
    if (path.startsWith('/v1/runs?request_id=')) return Response.json({ runs: mock.found ? [queued] : [] })
    if (path.startsWith('/v1/deliveries?')) return Response.json({ deliveries: [] })
    throw Error(path)
  }
  const { body, status } = await submit(beer)
  assert.equal(status, 200)
  assert.deepEqual(body.rows.map(r => r.status), ['submission_unknown', 'rejected'])
  const [first, second] = body.rows
  assert.notEqual(first.id, second.id)
  assert.equal(first.batchId, second.batchId)
  assert.equal(first.url, wechat)
  const again = await startBeer(t, { ...options, dataDir: beer.dataDir, vault: false })
  assert.equal((await again.api('GET', '/managed/tasks')).body.rows.length, 2)
  assert.equal((await again.api('GET', root + '/' + first.id)).body.status, 'submission_unknown')
  mock.found = true
  assert.equal((await again.api('GET', root + '/' + first.id)).body.runId, runId)
  assert.equal(calls.filter(r => r.path === '/v1/runs').length, 2)
  assert.equal(calls.find(r => r.path === '/v1/runs').json.request_id, first.id)
  assert.ok(calls.every(r => r.address.startsWith(base + '/v1/')))
})

test('只对原授权重试，未知回执不重发，取消无正文', async t => {
  const { beer, calls, mock } = await setup(t)
  const failed = { ...queued, status: 'failed', step: 'images', attempt: 3, retryable: true }
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path.endsWith('/retry')) throw Error('断线')
    if (path.endsWith('/cancel')) return Response.json({ ...failed, status: 'cancelled', retryable: false }, { status: 202 })
    return Response.json(failed, { status: path === '/v1/runs' ? 202 : 200 })
  }
  const id = (await submit(beer, { urls: [url] })).body.rows[0].id
  const retry = attempt => beer.api('POST', root + '/' + id + '/retry', { attempt })
  mock.operations = []
  assert.equal((await retry(3)).status, 409)
  mock.operations = [offer]
  assert.equal((await retry(3)).body.status, 'waiting')
  assert.equal((await beer.api('GET', root + '/' + id)).body.status, 'waiting')
  assert.equal((await retry(3)).status, 409)
  assert.deepEqual(calls.filter(r => r.path.endsWith('/retry')).map(r => r.json), [{ attempt: 3 }])
  assert.equal((await beer.api('POST', root + '/' + id + '/cancel', {})).body.status, 'cancelled')
  assert.equal(calls.find(r => r.path.endsWith('/cancel')).json, undefined)
})

const source = { kind: 'link.url', url, platform: 'x', canonical_url: 'https://twitter.com/other/status/20',
  work_id: '20', title: '文章', author: '作者', image_count: 1 }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const text = '正文\n\n![](image-0001.png)'
const delivery = { run_id: runId, delivery_id: '2'.repeat(32), manifest_version: 1, target: 'work', status: 'pending' }

function deliver(mock, data = { 'article.md': text, 'image-0001.png': png }) {
  const artifacts = Object.keys(data).map((role, index) => ({
    id: String(index + 3).repeat(32), role,
    media_type: role.endsWith('.png') ? 'image/png' : role.endsWith('.txt') ? 'text/plain' : 'text/markdown',
    sha256: createHash('sha256').update(data[role]).digest('hex'), bytes: Buffer.byteLength(data[role]),
  }))
  mock.manifest = { ...delivery, expires_at: '2026-02-07T00:00:00Z', source, missing: [], artifacts: artifacts.reverse() }
  mock.business = (path, init) => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path === '/v1/runs') return Response.json(queued, { status: 202 })
    if (path.startsWith('/v1/deliveries?')) return Response.json({ deliveries: [delivery] })
    if (path.endsWith('/result')) return Response.json(mock.manifest)
    if (path.endsWith('/ack')) {
      if (mock.lost) throw Error('断线')
      return Response.json({ ...JSON.parse(init.body), receipt_id: '9'.repeat(32) })
    }
    if (path.endsWith('/content')) return new Response(data[artifacts.find(a => path.includes(a.id)).role])
    throw Error(path)
  }
}

test('只从托管交付领取图文，索引与正文离线可读，图片经库内接口打开，重复领取不写第二份', async t => {
  const { beer, mock, calls } = await setup(t)
  deliver(mock)
  await submit(beer, { urls: [url] })
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const received = await service.receive(scope, delivery)
  assert.equal(received.status, 'acknowledged')
  assert.equal(received.operation, 'article.save')
  assert.deepEqual(await service.receive(scope, delivery), received)
  const { body } = await beer.api('GET', '/materials?type=图文')
  assert.deepEqual(body.entries.map(e => e.title), ['文章'])
  assert.ok((await beer.api('GET', '/library/file?path=' + encodeURIComponent(received.path))).body.content.includes(text))
  const image = await fetch(beer.url + '/api/beer/library/asset?path=image-0001.png&from=' + encodeURIComponent(received.path))
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
  assert.equal(calls.filter(r => r.path.endsWith('/ack')).length, 1)
  assert.ok(calls.every(r => r.address.startsWith(base + '/v1/')))
})

test('图文状态不依赖录音授权，区分处理进度、未发送和部分读图失败', async () => {
  let factory
  vm.runInNewContext(await readFile(new URL('../client/beer-client.js', import.meta.url), 'utf8'),
    { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  assert.match(factory.catalogStatus({ state: 'current', transcription: { state: 'unauthorized' }, article: { state: 'ready' } }), /保存图文/)
  const status = patch => factory.managedTaskStatus({ id: 'request', operation: offer.id, ...patch })
  assert.match(status({ status: 'running', step: 'images' }), /原图/)
  assert.match(status({ status: 'unsent' }), /没有提交成功/)
  assert.match(status({ status: 'succeeded', local: { missing: ['ocr-0001.txt'] } }), /读图/)
})

test('已受理运行可在同设备新增其他交付授权后重试', async t => {
  const { beer, mock } = await setup(t)
  const failed = { ...queued, status: 'failed', step: 'collect', attempt: 2, retryable: true }
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path.endsWith('/retry')) return Response.json({ ...queued, step: 'collect', attempt: 3 }, { status: 202 })
    return Response.json(failed, { status: path === '/v1/runs' ? 202 : 200 })
  }
  const id = (await submit(beer, { urls: [url] })).body.rows[0].id
  mock.targets = ['work', 'archive']
  mock.operations = [{ ...offer, delivery_targets: mock.targets, offer_revision: 'c'.repeat(64) }]
  assert.equal((await beer.api('POST', root + '/' + id + '/retry', { attempt: 2 })).body.attempt, 3)
})

test('没有回执的提交三十秒后用原请求号自动重发，用户也可以马上重新提交', async t => {
  const { beer, calls, mock, advance } = await setup(t)
  let lost = true
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: [] })
    if (lost) throw Error('断线')
    return Response.json(queued, { status: 202 })
  }
  const [row] = (await submit(beer, { urls: [url] })).body.rows
  assert.equal(row.status, 'submission_unknown')
  lost = false
  const look = async () => (await beer.api('GET', root + '/' + row.id)).body.status
  assert.equal(await look(), 'submission_unknown')
  advance(31)
  assert.equal(await look(), 'queued')
  const sent = calls.filter(r => r.path === '/v1/runs').map(r => r.json.request_id)
  assert.deepEqual(sent, [row.id, row.id])
})

test('同一链接还在处理时不重复提交，卡住时可以重新提交', async t => {
  const { beer, mock } = await setup(t)
  let current = queued
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    return path === '/v1/runs' ? Response.json(queued, { status: 202 }) : Response.json(current)
  }
  assert.equal((await submit(beer, { urls: [url] })).body.rows[0].status, 'queued')
  const again = (await submit(beer, { urls: [url] })).body
  assert.deepEqual([again.rows, again.skipped[0].reason], [[], '相同链接正在处理'])
  current = { ...queued, status: 'waiting', reason: 'node_unverified' }
  assert.equal((await submit(beer, { urls: [url] })).body.rows[0].status, 'queued')
})

test('拒绝另一篇、同作品不同提交、缺图和损坏的图片，不入库也不回执', async t => {
  const { beer, mock, calls } = await setup(t)
  deliver(mock)
  await submit(beer, { urls: [url] })
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const reject = async () => assert.rejects(service.receive(scope, delivery), e =>
    ['delivery_conflict', 'delivery_invalid'].includes(e.code))
  for (const patch of [{ work_id: '21' }, { url: source.canonical_url }, { image_count: 2 },
    { canonical_url: 'https://x.com/other/status/21' }, { verified: true }]) {
    mock.manifest.source = { ...source, ...patch }
    await reject()
  }
  for (const data of [
    { 'article.md': '正文' },
    { 'article.md': text, 'image-0001.png': 'unknown' },
    { 'article.md': text, 'image-0002.png': png },
  ]) {
    deliver(mock, data)
    await reject()
  }
  assert.deepEqual((await beer.api('GET', '/materials')).body.entries, [])
  assert.ok(!calls.some(c => c.path.endsWith('/ack')))
})

test('短链展开按作品编号核对，读图缺项可交付，手改索引停止补回执', async t => {
  const { beer, mock, calls, options } = await setup(t)
  mock.operations = [vision]
  const service = beer.context.services.deliveries
  const short = 'https://xhslink.com/a/short'
  deliver(mock, { 'article.md': text + '\n![](image-0002.png)', 'image-0001.png': png, 'image-0002.png': png,
    'ocr.txt': '## 图 1\n文字：示例\n内容：图片' })
  mock.manifest.source = { ...source, url: short, platform: 'xiaohongshu', image_count: 2, work_id: 'abc',
    canonical_url: 'https://www.xiaohongshu.com/explore/abc' }
  mock.lost = true
  await submit(beer, { urls: [short], readImages: true })
  const { scope } = await service.list('work')
  mock.manifest.missing = ['ocr-0002.txt']
  const local = await service.receive(scope, delivery)
  assert.deepEqual(local.missing, ['ocr-0002.txt'])
  assert.equal(local.status, 'pending_ack')
  const path = join(beer.vault, local.path)
  await writeFile(path, '用户修改')
  const again = await startBeer(t, { ...options, dataDir: beer.dataDir, vault: false })
  await assert.rejects(again.context.services.deliveries.receive(scope, delivery), { code: 'delivery_conflict' })
  assert.equal(await readFile(path, 'utf8'), '用户修改')
  assert.equal(calls.filter(r => r.path.endsWith('/ack')).length, 1)
})

test('未选读图、无图的公众号只领取正文，仍校验公众号文章标识', async t => {
  const { beer, mock } = await setup(t)
  deliver(mock, { 'article.md': '纯文字' })
  const original = 'https://mp.weixin.qq.com/s?__biz=a&mid=2&idx=1&sn=orig'
  mock.manifest.source = { ...source, url: original, platform: 'wechat', image_count: 0, work_id: null,
    canonical_url: original.replace('mid=2', 'mid=3') }
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(scope, delivery))
  mock.manifest.source.canonical_url = original
  assert.equal((await service.receive(scope, delivery)).status, 'acknowledged')
})

test('图文原图移走后不显示同名的其他图片', async t => {
  const { beer, mock } = await setup(t)
  deliver(mock)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const local = await service.receive(scope, delivery)
  await rename(join(beer.vault, local.path, '../image-0001.png'), join(beer.vault, 'image-0001.png'))
  const image = await fetch(beer.url + '/api/beer/library/asset?path=image-0001.png&from=' + encodeURIComponent(local.path))
  assert.equal(image.status, 404)
})

test('素材标题、来源和作者按本地格式展示，标题不能注入外链图片或属性', async t => {
  const { beer, mock } = await setup(t)
  deliver(mock)
  mock.manifest.source = { ...source, title: '测试文章\n类型: 录音\n![](https://example.invalid/image)' }
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const { path } = await service.receive(scope, delivery)
  const { content } = (await beer.api('GET', '/library/file?path=' + encodeURIComponent(path))).body
  assert.match(content, /^# 测试文章/m)
  assert.doesNotMatch(content, /^类型: 录音|!\[\]\(https:/m)
  assert.match(content, /作者: "作者"/)
})

test('未知建单在另一库领取时须先按原请求号核实来源，错配不写库不回执', async t => {
  const { beer, options, mock, calls } = await setup(t)
  deliver(mock)
  const business = mock.business
  let resolved = false
  mock.business = (path, init) => {
    if (path === '/v1/runs') throw Error('断线')
    if (path.startsWith('/v1/runs?')) {
      if (!resolved) throw Error('断线')
      return Response.json({ runs: [queued] })
    }
    return business(path, init)
  }
  await submit(beer, { urls: [wechat] })
  const another = await startBeer(t, { ...options, dataDir: beer.dataDir })
  const service = another.context.services.deliveries
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(scope, delivery), { code: 'delivery_unresolved' })
  resolved = true
  await assert.rejects(service.receive(scope, delivery), { code: 'delivery_conflict' })
  assert.ok(!calls.some(r => r.path.endsWith('/ack') || r.path.endsWith('/content')))
  assert.deepEqual((await another.api('GET', '/materials')).body.entries, [])
})

test('站点拒绝与存储等待分别显示，不开放重试', async t => {
  const { beer, mock } = await setup(t)
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path === '/v1/runs') return Response.json({ ...queued, status: 'running', reason: 'insufficient_storage' }, { status: 202 })
    return Response.json({ ...queued, status: 'failed', reason: 'site_restricted' })
  }
  const row = (await submit(beer, { urls: [url] })).body.rows[0]
  assert.equal(row.reason, 'insufficient_storage')
  const failed = (await beer.api('GET', root + '/' + row.id)).body
  assert.equal(failed.reason, 'site_restricted')
  assert.equal(failed.retryable, false)
})

const mixedOffer = { ...offer, id: 'link.organize', title: '整理链接', required_outputs: ['source.json'],
  optional_outputs: ['article.md', 'transcript.md', 'subtitles.srt'],
  data_use: [...offer.data_use, { material: 'media.direct', destination: '家庭语音服务（媒体下载与本地转写）' }] }
const mixedInput = { ...input, urls: [url] }

function organize(mock) {
  mock.operations = [mixedOffer]
  mock.plan = { outputs: ['source.json'], disclosures: mixedOffer.data_use }
}

test('整理链接单独授权，目录或计划不符时不提交', async t => {
  const { beer, mock, calls } = await setup(t)
  const catalog = async () => (await beer.api('POST', '/settings/managed/catalog', {})).body.mixed
  assert.equal((await catalog()).state, 'unauthorized')
  mock.operations = []
  assert.equal((await submit(beer, mixedInput)).status, 400)
  for (const patch of [{ major: 2 }, { data_use: offer.data_use }, { options: vision.options },
    { required_outputs: offer.required_outputs }, { optional_outputs: [] }, { delivery_targets: ['other'] }]) {
    mock.operations = [{ ...mixedOffer, ...patch }]
    assert.equal((await catalog()).state, 'unsupported')
  }
  organize(mock)
  assert.equal((await catalog()).state, 'ready')
  mock.plan.outputs = ['article.md']
  const { rows } = (await submit(beer, mixedInput)).body
  assert.equal(rows[0].refusal, 'PLAN_MISMATCH')
  assert.deepEqual(calls.find(r => r.path === '/v1/plans').json.options, {})
  assert.ok(!calls.some(r => r.path.endsWith('/confirm')))
})

const graphic = { step: 'images', status: 'succeeded', attempt: 3, retryable: false }
const speech = { step: 'transcription', status: 'succeeded', attempt: 1, retryable: false }
const complete = { ...queued, status: 'succeeded', step: 'complete', attempt: 4, branches: { article: graphic, video: speech } }

test('图文仍在执行时仅显示视频失败，合流后只按总尝试号重试失败分支', async t => {
  const { beer, mock, calls } = await setup(t)
  organize(mock)
  const video = { ...speech, status: 'failed', retryable: true, reason: 'media_expired', url: 'private' }
  let current = { ...queued, branches: {} }
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path.endsWith('/retry')) {
      current = { ...complete, status: 'queued', step: 'refresh', attempt: 5,
        branches: { article: graphic, video: { ...speech, status: 'queued', step: 'refresh', attempt: 2 } } }
      return Response.json(current, { status: 202 })
    }
    return Response.json(current, { status: path === '/v1/runs' ? 202 : 200 })
  }
  const row = (await submit(beer, mixedInput)).body.rows[0]
  assert.deepEqual(row.branches, {})
  const path = root + '/' + row.id
  const lookup = async () => (await beer.api('GET', path)).body
  const retry = attempt => beer.api('POST', path + '/retry', { attempt })
  current = { ...complete, status: 'running', step: 'images', branches: { article: { ...graphic, status: 'running' }, video } }
  const running = await lookup()
  assert.equal(running.branches.video.reason, 'media_expired')
  assert.doesNotMatch(JSON.stringify(running), /private/)
  assert.equal((await retry(4)).status, 409)
  current = { ...complete, status: 'failed', step: 'transcription', reason: 'media_expired', retryable: true, branches: { article: graphic, video } }
  assert.equal((await lookup()).retryable, true)
  const retried = (await retry(4)).body
  assert.deepEqual(retried.branches.article, graphic)
  assert.equal(retried.branches.video.step, 'refresh')
  assert.deepEqual(calls.filter(c => c.path.endsWith('/retry')).map(c => c.json), [{ attempt: 4 }])
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
  current = { ...complete, attempt: 5, branches: { article: graphic, video: { ...speech, attempt: 2 } } }
  assert.equal((await lookup()).status, 'succeeded')
})

test('整理链接显示两路进度与可操作的失败原因，空语音、站点限制和授权失效各自说明', async () => {
  let factory
  vm.runInNewContext(await readFile(new URL('../client/beer-client.js', import.meta.url), 'utf8'),
    { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  assert.match(factory.catalogStatus({ state: 'current', transcription: { state: 'unauthorized' }, mixed: { state: 'ready' } }), /整理链接/)
  const status = patch => factory.managedTaskStatus({ id: 'request', operation: mixedOffer.id, ...patch })
  const result = status({ status: 'failed', step: 'transcription', reason: 'no_speech',
    branches: { article: graphic, video: { ...speech, status: 'failed', reason: 'no_speech' } } })
  assert.match(result, /图文.*已完成.*视频.*没有识别到语音/)
  assert.match(status({ status: 'failed', step: 'refresh', reason: 'site_restricted' }), /网站限制访问/)
  assert.match(status({ status: 'waiting', step: 'refresh', reason: 'approval_required' }), /恢复后自动继续/)
  assert.match(status({ status: 'running', step: 'refresh' }), /刷新媒体/)
})

const mixedSource = { ...source, content_kind: 'mixed', verified: true, collection_url: source.canonical_url, media_work_id: '20' }
const transcript = '# audio\n\n## `00:00:00`\n\n语音正文\n'
const captions = '1\n00:00:00,000 --> 00:00:01,000\n语音正文\n'
const mixedFiles = { 'article.md': text, 'image-0001.png': png, 'transcript.md': transcript, 'subtitles.srt': captions }

function mixedDelivery(mock, identity = mixedSource, files = mixedFiles, missing = []) {
  organize(mock)
  deliver(mock, { 'source.json': JSON.stringify(identity), ...files })
  mock.manifest.source = identity
  mock.manifest.missing = missing
  for (const a of mock.manifest.artifacts) {
    if (a.role === 'source.json') a.media_type = 'application/json'
    if (a.role === 'subtitles.srt') a.media_type = 'application/x-subrip'
  }
  const business = mock.business
  mock.business = (path, init) => {
    if (path === '/v1/runs') return Response.json({ ...queued, branches: {} }, { status: 202 })
    if (path === queued.status_url) return Response.json(mock.current ?? complete)
    return business(path, init)
  }
}

test('两支成功后正文、原图、文字稿和字幕归同一素材，重启补回执沿用原号，不重领', async t => {
  const { beer, mock, calls, options } = await setup(t)
  mixedDelivery(mock)
  const row = (await submit(beer, mixedInput)).body.rows[0]
  assert.equal(row.runId, runId)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  mock.lost = true
  const local = await service.receive(scope, delivery)
  assert.equal(local.operation, 'link.organize')
  assert.equal(local.status, 'pending_ack')
  const { content } = (await beer.api('GET', '/library/file?path=' + encodeURIComponent(local.path))).body
  for (const piece of [text, '文字稿', '字幕', '语音正文', '00:00:01,000']) assert.ok(content.includes(piece), piece)
  for (const [role, bytes] of Object.entries(mixedFiles)) {
    assert.deepEqual(await readFile(join(beer.vault, local.path, '..', role)), Buffer.from(bytes))
  }
  const again = await startBeer(t, { ...options, dataDir: beer.dataDir, vault: false })
  mock.lost = false
  const retry = () => again.context.services.deliveries.receive(scope, delivery)
  assert.equal((await retry()).status, 'acknowledged')
  assert.equal((await retry()).path, local.path)
  assert.deepEqual((await again.api('GET', '/materials')).body.entries.map(e => e.title), ['文章'])
  const acks = calls.filter(c => c.path.endsWith('/ack'))
  assert.equal(acks.length, 2)
  assert.deepEqual(acks[1], acks[0])
  assert.equal(calls.filter(c => c.path.endsWith('/content')).length, 5)
  assert.ok(calls.every(c => c.address.startsWith(base + '/v1/')))
})

test('链接整理来源冲突、缺附件、空稿或图片损坏时不入库不回执', async t => {
  const { beer, mock, calls } = await setup(t)
  mixedDelivery(mock)
  await submit(beer, mixedInput)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const reject = label => assert.rejects(service.receive(scope, delivery),
    e => ['delivery_invalid', 'delivery_conflict'].includes(e.code), label)
  for (const patch of [{ verified: false }, { media_work_id: '21' }, { collection_url: url },
    { content_kind: 'video' }, { url: source.canonical_url }, { image_count: 0 }, { direct_url: 'private' }]) {
    mixedDelivery(mock, { ...mixedSource, ...patch })
    await reject(JSON.stringify(patch))
  }
  for (const missing of ['source.json', ...Object.keys(mixedFiles)]) {
    mixedDelivery(mock)
    mock.manifest.artifacts = mock.manifest.artifacts.filter(a => a.role !== missing)
    await reject(missing)
  }
  mixedDelivery(mock, mixedSource, mixedFiles, ['subtitles.srt'])
  await reject('字幕不能同时标缺项')
  for (const patch of [{ 'transcript.md': ' ' }, { 'transcript.md': Buffer.from([255]) }, { 'image-0001.png': 'unknown' }]) {
    mixedDelivery(mock, mixedSource, { ...mixedFiles, ...patch })
    await reject(JSON.stringify(patch))
  }
  assert.deepEqual((await beer.api('GET', '/materials')).body.entries, [])
  assert.ok(!calls.some(c => c.path.endsWith('/ack')))
})

test('视频没有语音时图文照常入库，写明没有识别到语音', async t => {
  const { beer, mock } = await setup(t)
  const { 'article.md': article, 'image-0001.png': image } = mixedFiles
  mixedDelivery(mock, mixedSource, { 'article.md': article, 'image-0001.png': image }, ['transcript.md', 'subtitles.srt'])
  mock.current = { ...complete, branches: { article: graphic, video: { ...speech, reason: 'no_speech' } } }
  await submit(beer, mixedInput)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const local = await service.receive(scope, delivery)
  assert.equal(local.status, 'acknowledged')
  assert.deepEqual(local.missing, ['transcript.md', 'subtitles.srt'])
  assert.match(await readFile(join(beer.vault, local.path), 'utf8'), /视频里没有识别到语音/)
})

test('小红书没有图片时正文照常入库，带进来的外部引用被转义', async t => {
  const { beer, mock } = await setup(t)
  const address = 'https://www.xiaohongshu.com/explore/abc'
  deliver(mock, { 'article.md': '正文 ![](https://example.invalid/a) <img src=x>', 'ocr.txt': '额外识别' })
  mock.manifest.source = { ...source, url: address, canonical_url: address, platform: 'xiaohongshu', work_id: 'abc', image_count: 0 }
  await submit(beer, { urls: [address] })
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const local = await service.receive(scope, delivery)
  assert.equal(local.status, 'acknowledged')
  const note = await readFile(join(beer.vault, local.path), 'utf8')
  assert.match(note, /正文/)
  assert.match(note, /额外识别/)
  assert.doesNotMatch(note, /!\[\]\(https|<img/)
})

test('纯视频仅缺字幕可领，重启后保护手改文字稿', async t => {
  const { beer, mock, options, calls } = await setup(t)
  const short = 'https://xhslink.com/a/short'
  const video = { ...mixedSource, platform: 'xiaohongshu', url: short, canonical_url: 'https://www.xiaohongshu.com/explore/abc',
    work_id: 'abc', media_work_id: 'abc', content_kind: 'video', collection_url: null, image_count: 0 }
  mixedDelivery(mock, video, { 'transcript.md': transcript }, ['subtitles.srt'])
  mock.current = { ...complete, attempt: 2, branches: { video: speech,
    article: { step: 'collect', status: 'skipped', attempt: 0, retryable: false, reason: 'no_article' } } }
  await submit(beer, { ...mixedInput, urls: [short] })
  mock.lost = true
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const local = await service.receive(scope, delivery)
  assert.deepEqual(local.missing, ['subtitles.srt'])
  assert.equal(local.status, 'pending_ack')
  assert.equal((await beer.api('GET', '/materials?type=视频')).body.entries.length, 1)
  const path = join(beer.vault, local.path, '../transcript.md')
  await writeFile(path, '我的修订')
  const again = await startBeer(t, { ...options, dataDir: beer.dataDir, vault: false })
  await assert.rejects(again.context.services.deliveries.receive(scope, delivery), { code: 'delivery_conflict' })
  assert.equal(await readFile(path, 'utf8'), '我的修订')
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
})

test('公众号按原网址采集，纯图文跳过视频，跨库重启核对受理未知后仅入新库', async t => {
  const { beer, mock, options, calls } = await setup(t)
  const original = wechat + '?from=example'
  const article = { ...mixedSource, platform: 'wechat', url: original, canonical_url: wechat, collection_url: original,
    work_id: null, media_work_id: null, content_kind: 'article', image_count: 0 }
  mixedDelivery(mock, article, { 'article.md': '原文' })
  const business = mock.business
  const current = { ...complete, attempt: 3, branches: { article: graphic,
    video: { step: 'transcription', status: 'skipped', attempt: 0, retryable: false, reason: 'no_video' } } }
  mock.business = (path, init) => {
    if (path === '/v1/runs') throw Error('未知受理')
    if (path.startsWith('/v1/runs?')) {
      if (!mock.found) throw Error('断线')
      return Response.json({ runs: [current] })
    }
    return business(path, init)
  }
  const row = (await submit(beer, { ...mixedInput, urls: [original] })).body.rows[0]
  assert.equal(row.status, 'submission_unknown')
  const other = await startBeer(t, { ...options, dataDir: beer.dataDir })
  const service = other.context.services.deliveries
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(scope, delivery), { code: 'delivery_unresolved' })
  mock.found = true
  const local = await service.receive(scope, delivery)
  assert.equal(local.status, 'acknowledged')
  assert.equal(calls.filter(c => c.path.startsWith('/v1/runs?')).length, 2)
  assert.equal((await other.api('GET', '/materials?type=图文')).body.entries.length, 1)
  await assert.rejects(readFile(join(beer.vault, local.path)), { code: 'ENOENT' })
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
})

test('双分支失败按同一个请求重试', async t => {
  const { beer, mock, calls } = await setup(t)
  organize(mock)
  const failed = { status: 'failed', retryable: true }
  let current = { ...complete, ...failed, step: 'images',
    branches: { article: { ...graphic, ...failed }, video: { ...speech, ...failed } } }
  mock.business = path => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path.endsWith('/retry')) {
      current = { ...complete, step: 'images', status: 'queued', attempt: 6,
        branches: { article: { ...graphic, attempt: 4, status: 'queued' }, video: { ...speech, attempt: 2, status: 'queued' } } }
      return Response.json(current, { status: 202 })
    }
    return Response.json(current, { status: path === '/v1/runs' ? 202 : 200 })
  }
  const row = (await submit(beer, mixedInput)).body.rows[0]
  const path = root + '/' + row.id
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 4 })).body.attempt, 6)
  assert.equal(calls.filter(c => c.path.endsWith('/retry')).length, 1)
  current.branches.article.status = 'succeeded'
  current.step = 'transcription'
  assert.equal((await beer.api('GET', path)).status, 200)
})

test('建单意图落盘时换库，重启后显示没有提交，可以重新提交', async t => {
  const { beer, mock, calls, options } = await setup(t)
  deliver(mock)
  const { state } = beer.context
  const write = state.set.bind(state)
  t.mock.method(state, 'set', async (key, value, opts) => {
    await write(key, value, opts)
    if (value?.status === 'submission_unknown') await write('vault', { ...state.getSync('vault'), selectionId: 'new' })
  })
  const first = await submit(beer, { urls: [url] })
  assert.equal(first.body.rows[0].status, 'unsent')
  assert.ok(!calls.some(c => c.path === '/v1/runs'))
  const again = await startBeer(t, { ...options, dataDir: beer.dataDir, vault: false })
  assert.equal((await again.api('GET', '/managed/tasks')).body.rows[0].status, 'unsent')
  assert.equal((await submit(again, { urls: [url] })).body.rows[0].status, 'queued')
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

test('图文及整理链接文本超限或多个小文件合计超限，下载之前拒绝且不确认', async t => {
  const { beer, mock, calls } = await setup(t)
  mixedDelivery(mock)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  const max = 8 * 1024 ** 2
  for (const sizes of [{ 'source.json': 256 * 1024 + 1 }, { 'transcript.md': max + 1 }, { 'subtitles.srt': max + 1 },
    { 'article.md': max, 'transcript.md': max }, { 'article.md': max + 1 }, { 'ocr.txt': max + 1 }]) {
    if (Object.keys(sizes).length === 1 && ('article.md' in sizes || 'ocr.txt' in sizes)) {
      deliver(mock, { 'article.md': text, 'image-0001.png': png, 'ocr.txt': '图片' })
    } else mixedDelivery(mock)
    for (const part of mock.manifest.artifacts) part.bytes = sizes[part.role] ?? part.bytes
    await assert.rejects(service.receive(scope, delivery), { code: 'delivery_invalid' })
  }
  assert.ok(!calls.some(c => /\/(content|ack)$/.test(c.path)))
})

test('混合内容过长时索引只列本地文件，保留原文和字幕；超大手改索引不补回执', async t => {
  const { beer, mock, calls } = await setup(t)
  const files = { ...mixedFiles, 'article.md': text + '文'.repeat(90000), 'subtitles.srt': captions + '字'.repeat(90000) }
  mixedDelivery(mock, mixedSource, files)
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  mock.lost = true
  const local = await service.receive(scope, delivery)
  assert.equal(local.status, 'pending_ack')
  const path = join(beer.vault, local.path)
  const index = await readFile(path, 'utf8')
  assert.ok(Buffer.byteLength(index) <= 512 * 1024)
  for (const role of ['article.md', 'transcript.md', 'subtitles.srt']) {
    assert.ok(index.includes('](' + role + ')'))
    assert.equal(await readFile(join(path, '..', role), 'utf8'), files[role])
  }
  const article = local.path.replace(/index\.md$/, 'article.md')
  assert.equal((await beer.api('GET', '/library/file?path=' + encodeURIComponent(article))).body.content, files['article.md'])
  const edit = '我的手改'.repeat(90000)
  await writeFile(path, edit)
  mock.lost = false
  await assert.rejects(service.receive(scope, delivery), { code: 'delivery_conflict' })
  assert.equal(await readFile(path, 'utf8'), edit)
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
})

test('图文取消优先于视频可重试失败，拒绝带重试标记的取消回执', async t => {
  const { beer, mock, calls } = await setup(t)
  mixedDelivery(mock)
  const row = (await submit(beer, mixedInput)).body.rows[0]
  const path = root + '/' + row.id
  const article = { ...graphic, status: 'cancelled', step: 'collect', attempt: 2 }
  const video = { ...speech, status: 'failed', retryable: true, reason: 'transcription_failed' }
  mock.current = { ...complete, status: 'cancelled', step: 'collect', attempt: 3, branches: { article, video } }
  const result = await beer.api('GET', path)
  assert.equal(result.status, 200)
  assert.equal(result.body.status, 'cancelled')
  assert.equal(result.body.retryable, false)
  assert.deepEqual(result.body.branches, { article, video })
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 3 })).status, 409)
  assert.ok(!calls.some(c => c.path.endsWith('/retry')))
  mock.current.retryable = true
  assert.equal((await beer.api('GET', path)).status, 502)
})

test('整理链接保留首次取消时间，取消后不能重试', async t => {
  const { beer, mock } = await setup(t)
  mixedDelivery(mock)
  const path = root + '/' + (await submit(beer, mixedInput)).body.rows[0].id
  const cancel = 1770000000.5
  const article = { ...graphic, cancel_requested_at: cancel }
  const video = { ...speech, status: 'waiting', reason: 'remote_cancel_unavailable' }
  mock.current = { ...complete, status: 'waiting', reason: video.reason, step: video.step,
    cancel_requested_at: cancel, branches: { article, video } }
  assert.equal((await beer.api('GET', path)).body.cancelRequestedAt, cancel)
  delete mock.current.cancel_requested_at
  assert.equal((await beer.api('GET', path)).status, 502)
  mock.current.cancel_requested_at = cancel
  mock.current.status = video.status = 'failed'
  mock.current.retryable = video.retryable = true
  assert.equal((await beer.api('GET', path)).status, 502)
})

test('来源元数据不能撑大索引，超限前不下载正文或确认', async t => {
  const { beer, mock, calls } = await setup(t)
  deliver(mock)
  mock.manifest.source = { ...source, title: '大'.repeat(100000) }
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(scope, delivery), { code: 'delivery_invalid' })
  assert.ok(!calls.some(c => /\/(content|ack)$/.test(c.path)))
})

test('图文写明平台、作者和发布时间，图片文字写进正文且不能带出嵌入或 HTML', async t => {
  const { beer, mock } = await setup(t)
  mock.operations = [vision]
  deliver(mock, { 'article.md': text, 'image-0001.png': png,
    'ocr.txt': '## 图 1\n文字：<script>x</script> ![](https://example.invalid/a)' })
  await submit(beer, { urls: [url], readImages: true })
  const service = beer.context.services.deliveries
  const { scope } = await service.list('work')
  mock.manifest.source = { ...source, published_at: '不是时间' }
  await assert.rejects(service.receive(scope, delivery))
  mock.manifest.source = { ...source, published_at: '2026-01-20T12:00:00+00:00' }
  const { path } = await service.receive(scope, delivery)
  assert.match(path, /-文章\/index\.md$/)
  const note = await readFile(join(beer.vault, path), 'utf8')
  assert.match(note, /^发布时间: "2026-01-(20|21)"$/m)
  assert.match(note, /^平台: "X"$/m)
  assert.match(note, /## 图片文字\n\n### 图 1/)
  assert.ok(note.indexOf('正文') < note.indexOf('## 图片文字'))
  assert.doesNotMatch(note, /<script|!\[\]\(https/)
  assert.match(note, /!\[\]\(image-0001\.png\)/)
})
