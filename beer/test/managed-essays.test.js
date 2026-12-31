import vm from 'node:vm'
import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'
import { startBeer, fakeSecrets, listFiles } from './helpers/beer.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const root = '/managed/essays'
const operation = 'research.essay'
const offer = {
  id: operation, major: 1, state: 'ready', approval: 'per_run', offer_revision: '1'.repeat(64), title: '研究短文',
  input: { kind: 'essay.prompt', max_chars: 200 },
  options: [{ id: 'avoid_titles', type: 'string_list', max_items: 100 }],
  delivery_targets: ['work'], required_outputs: ['essay.md', 'references.json'], optional_outputs: [],
  data_use: [
    { material: '写作方向、避重标题和检索网页内容', destination: 'OpenCode Go / test-v1' },
    { material: '模型生成的检索词', destination: 'Tavily' },
    { material: '搜索结果网址', destination: '搜索结果对应的公开网站' },
  ],
}
const vault = { '内容库/未知之境/2026-01-16.md': '# 老标题\n旧文[1]', '内容库/未知之境/2025-10-01.md': '# 太久了' }
async function setup(t, options = {}) {
  const calls = []
  const mock = { operations: [offer] }
  let time = Date.UTC(2026, 1, 1)
  const beer = await startBeer(t, { vault, secrets: fakeSecrets(), ...options, now: () => new Date(time), fetch: async (url, init) => {
    assert.ok(url.startsWith(base + '/v1/'))
    const path = url.slice(base.length)
    calls.push({ path, ...init })
    if (path === '/v1/identity') return Response.json({ home_id: 'home-01', device_id: 'd1', role: 'device', app: 'beer', targets: ['work'] })
    const example = exchanges[{ '/v1/pairings': 'start', '/v1/pairings/p1/exchange': 'claim' }[path]]?.response
    if (example) return Response.json(example.body, { status: example.status })
    if (path === '/v1/capabilities') return Response.json({
      document: 'app.catalog', protocol: 1, home_id: 'home-01', refresh_after_seconds: 30, operations: mock.operations,
    }, { headers: { etag: '"one"', 'cache-control': 'private, no-cache' } })
    return mock.request(path, init)
  } })
  async function pair() {
    const { body } = await beer.api('POST', '/settings/managed/start', { base })
    time += 5000
    const result = await beer.api('POST', '/settings/managed/poll', body)
    assert.equal(result.body.state, 'paired')
    return result.body
  }
  const link = await pair()
  const catalog = async () => (await beer.api('POST', '/settings/managed/catalog', {})).body.essay
  return { beer, calls, mock, link, pair, catalog, advance: seconds => { time += seconds * 1000 } }
}

test('只展示本机支持且获准的研究短文 v1，拒绝未知版本、字段、产物和披露', async t => {
  const { catalog, mock } = await setup(t)
  const ready = await catalog()
  assert.equal(ready.state, 'ready')
  assert.deepEqual(ready.targets, ['work'])
  for (const fields of [{ major: 2 }, { title: '<script>alert(1)</script>' }, { script: 'alert(1)' },
    { input: { ...offer.input, path: '/secret' } }, { options: [...offer.options, { type: 'file' }] },
    { delivery_targets: ['other'] }, { optional_outputs: ['new.exe'] }, { required_outputs: ['essay.md'] },
    { data_use: offer.data_use.slice(0, 2) }, { approval: 'automatic' }]) {
    mock.operations = [{ ...offer, ...fields }]
    assert.deepEqual(await catalog(), { state: 'unsupported' })
  }
  mock.operations = [{ ...offer, id: 'other' }]
  assert.deepEqual(await catalog(), { state: 'unauthorized' })
})

const planId = '3'.repeat(32), planDigest = 'a'.repeat(64)
async function form(t) {
  const fixture = await setup(t)
  const { beer, mock } = fixture
  mock.request = async (path, init) => {
    if (path === '/v1/plans') return Response.json({ ...JSON.parse(init.body), plan_id: planId, plan_digest: planDigest,
      disclosures: offer.data_use, outputs: offer.required_outputs, expires_in_seconds: 300, retention: 'until_manual_removal', ...mock.plan })
    return mock.business(path, init)
  }
  const write = async (fields, on = beer) => {
    const { status, body } = await on.api('POST', '/unknown/write', { prompt: '野花', target: 'work', ...fields })
    return { status, body: body.run ?? body }
  }
  return { ...fixture, write }
}

test('一步提交只发送写作方向和近期标题，输入不合规或计划不符时不建单', async t => {
  const { beer, write, calls, mock } = await form(t)
  for (const extra of [{ target: 'bad' }, { prompt: '花'.repeat(201) }, { prompt: '第一行\n第二行' }]) {
    assert.ok((await write(extra)).status >= 400)
  }
  assert.equal(calls.some(c => c.path === '/v1/plans'), false)
  mock.plan = { outputs: ['essay.md'] }
  assert.equal((await write()).status, 409)
  assert.deepEqual(JSON.parse(calls.find(c => c.path === '/v1/plans').body), {
    operation, major: 1, offer_revision: offer.offer_revision, delivery_target: 'work',
    input: { prompt: '野花' }, options: { avoid_titles: ['老标题'] },
  })
  assert.ok(!calls.some(c => c.path.endsWith('/confirm') || c.path === '/v1/runs'))
  assert.equal((await beer.api('POST', root + '/plan', {})).status, 405)
})

const runId = '5'.repeat(32)
const queued = { run_id: runId, status_url: '/v1/runs/' + runId, status: 'queued', step: 'essay', attempt: 1, retryable: false }
async function submit(t) {
  const fixture = await form(t)
  const { mock } = fixture
  mock.business = async path => {
    if (path === '/v1/plans/' + planId + '/confirm') return Response.json({ state: 'confirmed' })
    if (path === '/v1/runs') {
      if (mock.drop) throw Error('interrupted')
      return Response.json(queued, { status: 202 })
    }
    if (path.startsWith('/v1/runs?request_id=')) return Response.json({ runs: mock.runs ?? [] })
    if (path === '/v1/runs/' + runId) return Response.json(mock.progress ?? queued)
    if (path === '/v1/deliveries?target=work') return Response.json({ deliveries: [] })
    if (path.endsWith('/retry')) return Response.json({ ...queued, attempt: 2 }, { status: 202 })
    throw Error(path)
  }
  return fixture
}

test('一次提交只建一单，不上传，按原号查运行和重试', async t => {
  const { beer, write, mock, calls } = await submit(t)
  const result = (await write()).body
  assert.equal(result.status, 'queued')
  assert.equal((await write()).status, 409)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
  assert.ok(!calls.some(c => c.path === '/v1/files'))
  assert.deepEqual(JSON.parse(calls.find(c => c.path === '/v1/runs').body), {
    ...JSON.parse(calls.find(c => c.path === '/v1/plans').body), plan_id: planId, request_id: result.id,
  })
  const tasks = (await beer.api('GET', '/managed/tasks')).body
  assert.equal(tasks.rows[0].operation, operation)
  assert.deepEqual((await beer.api('GET', '/managed/transcriptions')).body.runs, [])
  const path = root + '/' + result.id
  mock.progress = { ...queued, status: 'failed', retryable: true }
  assert.equal((await beer.api('GET', path)).body.retryable, true)
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 1 })).body.attempt, 2)
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 1 })).status, 409)
})

test('提交途中切库或停用时不建单', async t => {
  for (const action of ['vault', 'permission']) {
    const { beer, write, mock, calls } = await submit(t)
    const business = mock.business
    mock.business = async path => {
      const response = await business(path)
      if (action === 'vault') await beer.context.state.set('vault', { ...beer.context.state.getSync('vault'), selectionId: 'new' })
      else mock.operations = []
      return response
    }
    assert.equal((await write()).status, 409, action)
    assert.ok(!calls.some(c => c.path === '/v1/runs'))
  }
})

test('丢失受理回执时只按原请求号找回短文，失权后仍可查询，步骤不匹配保持未知', async t => {
  const { write, mock, calls, beer } = await submit(t)
  mock.drop = true
  const run = (await write()).body
  assert.equal(run.status, 'submission_unknown')
  mock.operations = []
  mock.runs = [{ ...queued, step: 'summary' }]
  assert.equal((await beer.api('GET', root + '/' + run.id)).status, 502)
  mock.runs = [queued]
  assert.equal((await beer.api('GET', root + '/' + run.id)).body.runId, runId)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

const row = { target: 'work', run_id: runId, delivery_id: '6'.repeat(32), manifest_version: 1, status: 'pending' }
const metadata = { title: '新标题', references: [1, 2].map(n => ({ n, title: '标题' + n, site: '示例',
  author: null, published_at: null, accessed_at: '2026-02-01', url: 'https://example.org/' + n })) }
const text = '正文[1]，出处[2]，再次引用[1]。<script>alert(1)</script> ![](https://example.org/pixel)'
// 默认没有本机提交记录，成稿按普通素材入库。
async function delivery(t, mode) {
  const fixture = await submit(t)
  const { mock, beer, write } = fixture
  mock.drop = mode === 'unknown'
  if (mode) await write()
  const business = mock.business
  const files = {}
  function manifest(content = text, info = metadata) {
    const part = (role, media_type, id, bytes) => {
      files[id] = bytes
      return { role, media_type, id, bytes: Buffer.byteLength(bytes), sha256: createHash('sha256').update(bytes).digest('hex') }
    }
    mock.result = { ...row, expires_at: '2026-02-08T00:00:00Z', missing: [], source: { kind: 'essay.prompt' },
      artifacts: [part('essay.md', 'text/markdown', '7'.repeat(32), content),
        part('references.json', 'application/json', '8'.repeat(32), JSON.stringify(info))] }
  }
  manifest()
  mock.business = async (path, init) => {
    if (path === '/v1/deliveries?target=work') return Response.json({ deliveries: [row] })
    if (path.startsWith('/v1/runs?request_id=')) {
      if (mock.offline) throw Error('offline')
      return business(path, init)
    }
    if (path.endsWith('/result')) return Response.json(mock.result)
    if (path.endsWith('/content')) {
      const id = path.split('/')[3]
      const part = mock.result.artifacts.find(item => item.id === id)
      return new Response(files[id], { headers: { 'content-type': mock.media ?? part.media_type, 'content-length': String(part.bytes) } })
    }
    if (path.endsWith('/ack')) {
      if (mock.dropAck) throw Error('offline')
      return Response.json({ ...JSON.parse(init.body), receipt_id: '9'.repeat(32) })
    }
    throw Error(path)
  }
  const target = (await beer.api('GET', '/managed/tasks')).body.targets[0]
  const action = name => beer.api('POST', '/managed/tasks/' + name, { ...target, deliveryId: row.delivery_id })
  return { ...fixture, manifest, receive: () => action('receive'), preview: () => action('essay') }
}

test('短文领取与复读保留原引用顺序，新旧标题去重；手改可读，切库或重配不沿用旧预览', async t => {
  const { beer, receive, preview, calls, link, pair } = await delivery(t)
  const saved = (await receive()).body
  assert.equal(saved.status, 'acknowledged')
  assert.equal(saved.operation, operation)
  const entry = join(beer.vault, dirname(saved.path))
  assert.equal(await readFile(join(entry, 'essay.md'), 'utf8'), text)
  assert.deepEqual(JSON.parse(await readFile(join(entry, 'references.json'), 'utf8')), metadata)
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
  assert.deepEqual((await preview()).body, { ...metadata, text, edited: false, truncated: false })
  await beer.api('POST', '/unknown/write', { prompt: '', target: 'work' })
  assert.deepEqual(JSON.parse(calls.findLast(c => c.path === '/v1/plans').body).options.avoid_titles, ['新标题', '老标题'])
  await writeFile(join(entry, 'essay.md'), '手改' + '花'.repeat(70000))
  const result = (await preview()).body
  assert.ok(result.edited && result.truncated && result.text.startsWith('手改') && Buffer.byteLength(result.text) <= 65536)
  await beer.api('PUT', '/vault', { path: beer.dataDir })
  assert.equal((await preview()).status, 409)
  await beer.api('PUT', '/vault', { path: beer.vault })
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  assert.equal((await preview()).status, 409)
})

test('拒绝不匹配的来源与新文件类型，不下载不回执', async t => {
  const { mock, receive, calls } = await delivery(t, 'submitted')
  const original = mock.result
  const [body, refs] = original.artifacts
  for (const change of [{ source: { kind: 'file', file_id: planId },
    artifacts: [{ ...body, role: 'original', media_type: 'application/octet-stream' }] },
    { source: { kind: 'essay.prompt', path: '/secret' } }, { artifacts: [{ ...body, media_type: 'text/html' }, refs] },
    { artifacts: [body, { ...refs, bytes: 300000 }] }, { missing: ['unknown'] }]) {
    mock.result = { ...original, ...change }
    assert.ok((await receive()).status >= 400)
  }
  assert.ok(!calls.some(c => /\/(content|ack)$/.test(c.path)))
})

test('正文引用越界、乱序、缺项、非法网址或注入字段均不发布、不确认', async t => {
  const { manifest, receive, calls, beer } = await delivery(t)
  const [first, last] = metadata.references
  for (const fields of [{ n: 3 }, { url: 'javascript:alert(1)' }, { url: 'http://user@example.org/' },
    { url: 'file:///etc/hosts' }, { path: '/data' }, { site: 1 }]) {
    manifest(text, { ...metadata, references: [{ ...first, ...fields }, last] })
    assert.equal((await receive()).status, 409)
  }
  for (const body of ['[1]', '[2] [1]', '[1] [2] [3]', '[01] [2]', '花'.repeat(30000) + '[2][1]']) {
    manifest(body)
    assert.equal((await receive()).status, 409)
  }
  assert.ok(!calls.some(c => c.path.endsWith('/ack')))
  assert.deepEqual(await listFiles(beer.vault), Object.keys(vault).sort())
  manifest('x'.repeat(65535) + '[1][2]')
  assert.equal((await receive()).body.status, 'acknowledged')
})

test('回执丢失后保留手改，不覆盖、不补发矛盾回执', async t => {
  const { mock, receive, calls, beer } = await delivery(t)
  mock.dropAck = true
  const saved = (await receive()).body
  assert.equal(saved.status, 'pending_ack')
  const file = join(beer.vault, dirname(saved.path), 'essay.md')
  await writeFile(file, '我的修改')
  mock.dropAck = false
  assert.equal((await receive()).status, 409)
  assert.equal(await readFile(file, 'utf8'), '我的修改')
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
})

test('存在旧连接配置时仍只查本地短文，打开首页和未知之境不会自动走旧连接另起任务', async t => {
  const config = { homeApiBase: 'https://legacy.example' }
  const { beer, calls } = await setup(t, { config, secrets: fakeSecrets({ 'home-api-key': 'test' }, config) })
  const before = calls.length
  await beer.api('GET', '/home?ensure=1')
  const old = (await beer.api('GET', '/unknown?ensure=1')).body
  assert.equal(old.job, undefined)
  assert.equal(calls.length, before)
  const path = encodeURIComponent('内容库/未知之境/2026-01-16.md')
  assert.match((await beer.api('GET', '/unknown/entry?path=' + path)).body.essay.content, /旧文\[1\]/)
})

test('下载只走原安装业务端，拒绝与清单不符的 HTTP 文件类型', async t => {
  const { mock, receive, calls, beer } = await delivery(t)
  mock.media = 'text/html'
  assert.equal((await receive()).status, 409)
  assert.ok(!calls.some(c => c.path.endsWith('/ack')))
  assert.ok(calls.every(c => c.redirect === 'error'))
  assert.deepEqual(await listFiles(beer.vault), Object.keys(vault).sort())
})

test('取消短文仅使用原运行号', async t => {
  const { beer, write, mock, calls } = await submit(t)
  const run = (await write()).body
  mock.business = () => Response.json({ ...queued, status: 'waiting', reason: 'remote_cancel_unavailable' }, { status: 202 })
  const path = root + '/' + run.id + '/cancel'
  assert.ok((await beer.api('POST', path, { runId: planId })).status >= 400)
  const result = await beer.api('POST', path, {})
  assert.equal(result.body.status, 'waiting')
  assert.equal(result.body.reason, 'remote_cancel_unavailable')
  assert.deepEqual(calls.filter(c => c.path.endsWith('/cancel')).map(c => [c.path, c.body]), [['/v1/runs/' + runId + '/cancel', undefined]])
})

test('同目标短文受理不明时，步骤不符或断线均不写库，不回执；核对成功再收', async t => {
  const { beer, mock, calls, receive } = await delivery(t, 'unknown')
  for (const runs of [[{ ...queued, step: 'summary' }], null]) {
    mock.runs = runs
    mock.offline = !runs
    assert.equal((await receive()).status, 409)
  }
  assert.deepEqual(await listFiles(beer.vault), Object.keys(vault).sort())
  assert.ok(!calls.some(c => /\/(content|ack)$/.test(c.path)))
  mock.offline = false
  mock.runs = [{ ...queued, status: 'succeeded' }]
  assert.equal((await receive()).body.status, 'acknowledged')
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

test('无本机提交时允许领取其他设备共享的同目标短文', async t => {
  const { receive, calls } = await delivery(t)
  assert.equal((await receive()).body.status, 'acknowledged')
  assert.ok(!calls.some(c => c.path.startsWith('/v1/runs')))
})

async function taskStatus() {
  let factory
  vm.runInNewContext(await readFile(new URL('../client/beer-client.js', import.meta.url), 'utf8'),
    { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  return factory.managedTaskStatus
}

test('短文失败和等待的原因各自可见，未知原因不进入任务页', async t => {
  const { beer, mock, write } = await submit(t)
  const path = root + '/' + (await write()).body.id
  const label = await taskStatus()
  for (const [reason, retryable, hint] of [
    ['probe_interrupted', true, /写作失败.*处理设备连接中断/],
    ['read_interrupted', true, /写作失败.*恢复后自动继续/],
    ['insufficient_storage', false, /正在撰写.*存储空间不足，等待恢复/],
    ['node_unverified', false, /处理设备暂时连不上，恢复后自动继续/],
  ]) {
    mock.progress = { ...queued, status: retryable ? 'failed' : 'running', retryable, reason }
    const result = (await beer.api('GET', path)).body
    assert.equal(result.reason, reason)
    assert.equal(result.retryable, retryable)
    const status = label((await beer.api('GET', '/managed/tasks')).body.rows[0])
    assert.match(status, hint)
  }
  mock.progress = { ...queued, reason: 'private' }
  assert.equal((await beer.api('GET', path)).body.reason, undefined)
})

test('短文取消保留首次请求时间和已知原故障，忽略非白名单原文，拒绝重试标记', async t => {
  const label = await taskStatus()
  for (const previous_reason of ['read_interrupted', 'private']) {
    const { beer, mock, write, calls } = await submit(t)
    const path = root + '/' + (await write()).body.id
    const cancel = { ...queued, status: 'waiting', reason: 'remote_cancel_unavailable',
      cancel_requested_at: 1770000000.75, previous_reason }
    mock.progress = { ...cancel, retryable: true }
    assert.equal((await beer.api('GET', path)).status, 502)
    mock.progress = { ...cancel, cancel_requested_at: 'private' }
    assert.equal((await beer.api('GET', path)).status, 502)
    mock.progress = cancel
    const result = (await beer.api('GET', path)).body
    assert.equal(result.cancelRequestedAt, cancel.cancel_requested_at)
    assert.equal(result.previousReason, previous_reason === 'private' ? undefined : previous_reason)
    assert.doesNotMatch(label(result), /private|重试|核对/)
    mock.progress = { ...cancel, cancel_requested_at: cancel.cancel_requested_at + 1 }
    assert.equal((await beer.api('GET', path)).status, 502)
    assert.equal((await beer.api('POST', path + '/retry', { attempt: 1 })).status, 409)
    assert.ok(!calls.some(c => c.path.endsWith('/retry')))
  }
})

test('短文素材按标题命名，参考文献可点击，正文不带远程图片和 HTML', async t => {
  const { beer, receive } = await delivery(t)
  const { path } = (await receive()).body
  assert.match(path, /-新标题\/index\.md$/)
  const note = await readFile(join(beer.vault, path), 'utf8')
  assert.match(note, /^标题: "新标题"$/m)
  assert.match(note, /正文\[1\]，出处\[2\]/)
  assert.match(note, /## 参考文献\n\n\[1\] .*标题1\. .*<https?:\/\/[^>]+>/)
  assert.doesNotMatch(note, /<script|!\[\]\(/)
  assert.equal(await readFile(join(beer.vault, dirname(path), 'essay.md'), 'utf8'), text)
})

async function unknown(t) {
  const fixture = await submit(t)
  const { mock, beer, calls } = fixture
  const { runEssays } = await import('../src/modules/daily-essay.js')
  const files = { 'essay.md': '# 新标题\n\n' + text, 'references.json': JSON.stringify(metadata) }
  const business = mock.business
  mock.finish = () => {
    mock.progress = { ...queued, status: 'succeeded', attempt: mock.progress?.attempt ?? 1 }
    mock.ready = true
  }
  mock.business = async (path, init) => {
    if (path === '/v1/deliveries?target=work') return Response.json({ deliveries: mock.ready ? [row] : [] })
    if (path.endsWith('/result')) return Response.json({ ...row, status: undefined, expires_at: '2026-02-20T00:00:00Z', missing: [],
      source: { kind: 'essay.prompt' }, artifacts: Object.entries(files).map(([role, bytes], i) => ({ role, id: String(7 + i).repeat(32),
        media_type: role.endsWith('.md') ? 'text/markdown' : 'application/json', bytes: Buffer.byteLength(bytes),
        sha256: createHash('sha256').update(bytes).digest('hex') })) })
    if (path.endsWith('/content')) {
      const essay = path.includes('7'.repeat(32))
      const bytes = files[essay ? 'essay.md' : 'references.json']
      return new Response(bytes, { headers: { 'content-type': essay ? 'text/markdown' : 'application/json',
        'content-length': String(Buffer.byteLength(bytes)) } })
    }
    if (path.endsWith('/ack')) {
      if (mock.dropAck) throw Error('offline')
      return Response.json({ ...JSON.parse(init.body), receipt_id: '9'.repeat(32) })
    }
    return business(path, init)
  }
  const write = (fields, on = beer) => on.api('POST', '/unknown/write', { prompt: '野花', target: 'work', ...fields })
  const daily = (enabled, on = beer) => on.api('PUT', '/unknown/daily', enabled ? { enabled, target: 'work' } : { enabled })
  const open = (on = beer) => on.api('POST', '/unknown/daily/run', {})
  const submitted = () => calls.filter(c => c.path === '/v1/runs').length
  const read = (path = '内容库/未知之境/2026-02-01.md') => readFile(join(beer.vault, path), 'utf8').catch(() => undefined)
  return { ...fixture, write, daily, open, submitted, read, sweep: (on = beer) => runEssays(on.context) }
}

test('未知之境一步提交，写好后回到当天的文件，参考文献可点击', async t => {
  const { beer, mock, write, submitted, read, sweep, calls } = await unknown(t)
  const { body } = await write()
  assert.deepEqual([body.run.status, body.run.active, body.run.prompt], ['queued', true, '野花'])
  assert.equal((await write()).status, 409)
  await sweep()
  assert.equal(await read(), undefined)
  mock.finish()
  await sweep()
  const note = await read()
  assert.match(note, /^类型: 未知之境$/m)
  assert.match(note, /^提示词: "野花"$/m)
  assert.equal(note.match(/^# 新标题$/gm).length, 1)
  assert.match(note, /\[1\] .*标题1.*<https?:\/\//)
  assert.doesNotMatch(note, /<script|!\[\]\(/)
  const page = (await beer.api('GET', '/unknown')).body
  assert.equal(page.essay.title, '新标题')
  assert.equal(page.essay.prompt, '野花')
  assert.deepEqual([page.run.active, page.run.received], [false, '内容库/未知之境/2026-02-01.md'])
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 1)
  assert.deepEqual((await beer.api('GET', '/materials')).body.entries, [])
  await sweep()
  assert.equal(await read(), note)
  assert.equal(submitted(), 1)
})

test('重写当天文章先确认，期间改过文件就不覆盖，新文章存进素材', async t => {
  const { beer, mock, write, read, sweep, submitted } = await unknown(t)
  const path = join(beer.vault, '内容库/未知之境/2026-02-01.md')
  await writeFile(path, '# 旧的一篇\n')
  assert.equal((await write()).body.error.code, 'unknown_exists')
  assert.equal(submitted(), 0)
  assert.equal((await write({ replace: true })).status, 200)
  await writeFile(path, '# 旧的一篇\n我的补充\n')
  mock.finish()
  await sweep()
  assert.equal(await read(), '# 旧的一篇\n我的补充\n')
  const { run } = (await beer.api('GET', '/unknown')).body
  assert.equal(run.received, '内容库/素材/2026-02-01-新标题/index.md')
  assert.match(await read(run.received), /参考文献/)
})

test('没改过的当天文章确认后可以覆盖，回执丢失后只补回执，不再写第二次', async t => {
  const { beer, mock, write, read, sweep, calls } = await unknown(t)
  await writeFile(join(beer.vault, '内容库/未知之境/2026-02-01.md'), '# 旧的一篇\n')
  await write({ replace: true })
  mock.finish()
  mock.dropAck = true
  await sweep()
  assert.match(await read(), /# 新标题/)
  await writeFile(join(beer.vault, '内容库/未知之境/2026-02-01.md'), '写回后我改过')
  mock.dropAck = false
  await sweep()
  assert.equal(await read(), '写回后我改过')
  assert.equal(calls.filter(c => c.path.endsWith('/ack')).length, 2)
  assert.equal((await beer.api('GET', '/unknown')).body.run.active, false)
  assert.deepEqual((await beer.api('GET', '/materials')).body.entries, [])
})

test('每日自动写默认关闭，打开后每天只提交一次，跨天再写，关闭后不再提交', async t => {
  const { beer, mock, daily, open, submitted, sweep, advance, read, calls } = await unknown(t)
  assert.equal((await beer.api('GET', '/unknown')).body.daily.enabled, false)
  const before = calls.length
  assert.equal((await open()).body.submitted, false)
  assert.equal(calls.length, before)
  assert.equal((await daily(true)).body.daily.enabled, true)
  assert.equal(submitted(), 0)
  const results = await Promise.all([open(), open()])
  assert.equal(results.filter(r => r.body.submitted).length, 1)
  assert.equal(submitted(), 1)
  await open()
  const next = await beer.restart()
  assert.equal((await open(next)).body.submitted, false)
  assert.equal(submitted(), 1)
  // 跨天后才写好，仍写回提交那天的文件。
  advance(86400)
  mock.finish()
  await sweep(next)
  assert.match(await read(), /^日期: 2026-02-01$/m)
  assert.equal(await read('内容库/未知之境/2026-02-02.md'), undefined)
  assert.equal((await open(next)).body.submitted, true)
  assert.equal(submitted(), 2)
  await daily(false, next)
  advance(86400)
  assert.equal((await open(next)).body.submitted, false)
  assert.equal(submitted(), 2)
})

test('当天已有文章、换库或重新配对都不自动写，换了模型照常写', async t => {
  const { beer, mock, daily, open, submitted, link, pair, advance } = await unknown(t)
  await daily(true)
  const path = join(beer.vault, '内容库/未知之境/2026-02-01.md')
  await writeFile(path, '# 自己写的')
  assert.equal((await open()).body.submitted, false)
  await beer.api('PUT', '/vault', { path: beer.dataDir })
  assert.equal((await open()).body.submitted, false)
  await beer.api('PUT', '/vault', { path: beer.vault })
  assert.equal((await beer.api('GET', '/unknown')).body.daily.enabled, false)
  await daily(true)
  advance(86400)
  const moved = structuredClone(offer)
  moved.data_use[0].destination = 'OpenCode Go / other-v2'
  mock.operations = [moved]
  mock.plan = { disclosures: moved.data_use }
  assert.equal((await open()).body.submitted, true)
  advance(86400)
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  assert.equal((await open()).body.submitted, false)
  assert.equal(submitted(), 1)
})

test('写作失败可按原任务重试，不能重试的可重新提交，当天失败后不自动重发', async t => {
  const { beer, mock, daily, open, write, submitted, sweep, read, advance } = await unknown(t)
  await daily(true)
  await open()
  mock.progress = { ...queued, status: 'failed', reason: 'essay_failed', retryable: true }
  await sweep()
  const { run } = (await beer.api('GET', '/unknown')).body
  assert.deepEqual([run.status, run.retryable, run.active], ['failed', true, false])
  assert.equal((await beer.api('GET', '/home')).body.tasks.unknown.run.status, 'failed')
  assert.equal((await open()).body.submitted, false)
  assert.equal((await beer.api('POST', root + '/' + run.id + '/retry', { attempt: 1 })).body.status, 'queued')
  mock.progress = { ...queued, status: 'failed', reason: 'essay_failed', attempt: 2, retryable: false }
  await sweep()
  assert.equal(submitted(), 1)
  advance(60)
  assert.equal((await write()).body.run.status, 'queued')
  assert.equal(submitted(), 2)
  assert.equal(await read(), undefined)
})
