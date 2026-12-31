import { createHash } from 'node:crypto'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'
import { join } from 'node:path'
import { readFile, readdir, writeFile, symlink } from 'node:fs/promises'
import { startBeer, fakeSecrets, listen } from './helpers/beer.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const identity = { home_id: 'home-01', device_id: 'd1', role: 'device', app: 'beer', targets: ['work'] }
async function setup(t) {
  const calls = []
  let time = Date.UTC(2026, 1, 1)
  const mock = {}
  const beer = await startBeer(t, { secrets: fakeSecrets(), now: () => new Date(time), fetch: async (url, init) => {
    const path = url.slice(base.length)
    calls.push({ url, path, ...init })
    if (path === '/v1/deliveries/writer') {
      const { action, target, grant_id } = JSON.parse(init.body)
      return Response.json({ target, grant_id, state: action === 'release' ? 'released' : 'active' })
    }
    if (path === '/v1/identity') return Response.json(mock.identity ?? identity)
    const example = exchanges[{
      '/v1/pairings': 'start', '/v1/pairings/p1/exchange': 'claim',
    }[path]]?.response
    if (example) return Response.json(example.body, { status: example.status })
    return mock.request(path, init)
  } })
  const pair = async (app = beer) => {
    const { body } = await app.api('POST', '/settings/managed/start', { base })
    time += 5000
    const result = await app.api('POST', '/settings/managed/poll', body)
    assert.equal(result.body.state, 'paired')
    return result.body
  }
  const link = await pair()
  return { beer, calls, mock, link, pair, advance: seconds => { time += seconds * 1000 } }
}

test('托管调用只认原安装和核准地址，流式读取与回执并发都用原凭证', async t => {
  const { beer, mock, calls, advance, link, pair } = await setup(t)
  const client = beer.context.services.managed
  const binding = await client.binding()
  assert.deepEqual(binding.targets, ['work'])
  assert.doesNotMatch(JSON.stringify(binding), /session|refresh/)
  advance(900)
  mock.request = path => path.endsWith('/content') ? new Response('test') : Response.json({ receipt_id: 'ack' })
  const [stream, ack] = await Promise.all([
    client.request(binding, '/v1/artifacts/a/content', { stream: true }),
    client.request(binding, '/v1/deliveries/d/ack', { method: 'POST', json: { delivery_id: 'd' } }),
  ])
  assert.equal(await new Response(stream.body).text(), 'test')
  assert.equal(ack.body.receipt_id, 'ack')
  for (const req of calls.filter(r => /content|ack/.test(r.path))) {
    assert.ok(req.url.startsWith(base + '/v1/'))
    assert.equal(req.redirect, 'error')
    assert.equal(new Headers(req.headers).get('authorization'), 'Bearer session-1')
  }
  for (const path of ['//elsewhere', '/v1/../admin', '/v1/%2e%2e/admin', '/recordings']) {
    await assert.rejects(client.request(binding, path))
  }
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  await assert.rejects(client.request(binding, '/v1/deliveries'), /配对/)
  assert.equal(calls.filter(r => r.path === '/v1/deliveries').length, 0)
})

const root = '/managed/transcriptions'
const planId = '1'.repeat(32)
const planDigest = '2'.repeat(64)
const revision = '3'.repeat(64)
const fileId = '4'.repeat(32)
const runId = '5'.repeat(32)
const ready = {
  id: 'audio.transcribe', major: 1, title: '录音转写', state: 'ready', offer_revision: revision,
  input: { kind: 'audio.file', max_bytes: 524288000 },
  options: [{ id: 'subtitles', type: 'boolean', default: false }],
  required_outputs: ['transcript.md'], optional_outputs: ['subtitles.srt'],
  data_use: [{ material: 'audio', destination: '家庭语音服务' }],
  delivery_targets: ['work'], approval: 'per_run',
}
async function voice(t) {
  const fixture = await setup(t)
  const { mock, beer } = fixture
  mock.request = async (path, init) => {
    if (path === '/v1/capabilities') return Response.json({
      document: 'app.catalog', protocol: 1, home_id: 'home-01', refresh_after_seconds: 30, operations: mock.operations ?? [mock.offer ?? ready],
    }, { headers: { etag: '"one"', 'cache-control': 'private, no-cache' } })
    if (path === '/v1/plans') {
      const intent = JSON.parse(init.body)
      return Response.json({ ...intent, plan_id: planId, plan_digest: planDigest, expires_in_seconds: 300,
        outputs: ['transcript.md', ...(intent.options.subtitles ? ['subtitles.srt'] : [])],
        disclosures: ready.data_use, retention: 'until_manual_removal', ...mock.plan })
    }
    return mock.business(path, init)
  }
  const plan = async (sample = Buffer.from('original'), operation = '') => {
    const res = await fetch(beer.url + '/api/beer' + root + '/plan?target=work&subtitles=true' + operation, {
      method: 'POST', headers: { 'x-beer-filename': 'test.wav', 'content-type': 'application/octet-stream' },
      body: sample,
    })
    const body = await res.json()
    return { status: res.status, body }
  }
  beer.context.uploadPollMs = 0
  // 直接提交。成功时返回运行，出错时返回错误。
  const submit = async (...args) => {
    const { status, body } = await plan(...args)
    return { status, body: body.run ?? body }
  }
  return { ...fixture, submit }
}

test('面板提交先只发元数据，核对计划后直接上传，没有待确认这一步', async t => {
  const { calls, beer, submit, mock } = await voice(t)
  accept(mock)
  const { status } = await submit()
  assert.equal(status, 200)
  const posts = calls.filter(c => c.method === 'POST' && !c.path.includes('pairing'))
  assert.deepEqual(posts.map(c => c.path), ['/v1/plans', '/v1/plans/' + planId + '/confirm', '/v1/files', '/v1/runs'])
  assert.deepEqual(JSON.parse(posts[0].body), {
    operation: 'audio.transcribe', major: 1, offer_revision: revision, delivery_target: 'work',
    input: { kind: 'audio.file', format: 'wav', bytes: 8, sha256: '0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5' },
    options: { subtitles: true },
  })
  assert.equal((await beer.api('POST', root + '/confirm', { id: planId, approved: true })).status, 405)
  assert.equal((await beer.api('GET', root)).body.pending, undefined)
})

const queued = { run_id: runId, status: 'queued', status_url: '/v1/runs/' + runId, poll_after_seconds: 3,
  attempt: 1, retryable: false }
function accept(mock) {
  mock.business = async (path, init) => {
    if (path.endsWith('/confirm')) return Response.json({ state: 'confirmed' })
    if (path === '/v1/files') {
      mock.audio = await new Response(init.body).text()
      return Response.json({ file_id: fileId }, { status: 201 })
    }
    if (path === '/v1/runs') return Response.json(queued, { status: 202 })
    if (path === '/v1/runs/' + runId) return Response.json({ ...queued, status: 'succeeded' })
    throw Error('unexpected')
  }
}

test('流式交给原 Home 后查进度，暂停提交不影响查询', async t => {
  const { submit, mock, calls, beer } = await voice(t)
  accept(mock)
  const result = (await submit()).body
  assert.equal(result.status, 'queued')
  assert.equal(result.runId, runId)
  assert.equal(mock.audio, 'original')
  const posts = calls.filter(c => c.method === 'POST').slice(-3)
  assert.deepEqual(posts.map(c => c.path), ['/v1/plans/' + planId + '/confirm', '/v1/files', '/v1/runs'])
  assert.deepEqual(JSON.parse(posts[0].body), { plan_digest: planDigest, approved: true })
  assert.equal(posts[1].duplex, 'half')
  assert.equal(posts[1].headers['x-plan-id'], planId)
  assert.equal(posts[1].headers['content-type'], 'application/octet-stream')
  assert.notEqual(posts[1].headers['x-request-id'], result.id)
  assert.deepEqual(JSON.parse(posts[2].body), { ...JSON.parse(calls.find(c => c.path === '/v1/plans').body),
    input: { file_id: fileId }, plan_id: planId, request_id: result.id })
  mock.offer = { ...ready, state: 'unavailable', reason: 'paused' }
  await beer.context.services.catalog.refresh()
  const next = await beer.api('GET', root + '/' + result.id)
  assert.equal(next.body.status, 'succeeded')
})

test('上传与提交均丢响应，各按原号查一次，绝不重投', async t => {
  const { submit, calls, mock } = await voice(t)
  accept(mock)
  const normal = mock.business
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return Response.json({ files: [{ file_id: fileId }] })
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: [queued] })
    const res = await normal(path, init)
    if (path.endsWith('/confirm')) return res
    throw Error('timeout')
  }
  const result = await submit()
  assert.equal(result.body.runId, runId)
  const files = calls.filter(c => c.path.startsWith('/v1/files'))
  const runs = calls.filter(c => c.path.startsWith('/v1/runs'))
  assert.deepEqual(files.map(c => c.path), ['/v1/files', '/v1/files?request_id=' + files[0].headers['x-request-id']])
  assert.deepEqual(runs.map(c => c.path), ['/v1/runs', '/v1/runs?request_id=' + JSON.parse(runs[0].body).request_id])
})

test('受理未知时用同一请求号自动重发，重启后接着查，换库或重配不继承', async t => {
  const { submit, calls, mock, beer, link, pair } = await voice(t)
  accept(mock)
  const normal = mock.business
  let found = false
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: found ? [queued] : [] })
    if (path === '/v1/runs') throw Error('timeout')
    return normal(path, init)
  }
  const result = await submit()
  assert.equal(result.body.status, 'submission_unknown')
  const url = root + '/' + result.body.id
  const restarted = await beer.restart()
  found = true
  assert.equal((await restarted.api('GET', url)).body.runId, runId)
  const sent = calls.filter(c => c.path === '/v1/runs')
  assert.equal(sent.length, 4)
  assert.equal(new Set(sent.map(c => c.body)).size, 1)
  await restarted.api('PUT', '/vault', { path: beer.dataDir })
  assert.equal((await restarted.api('GET', url)).status, 409)
  await restarted.api('PUT', '/vault', { path: beer.vault })
  await restarted.api('POST', '/settings/managed/forget', link)
  await pair(restarted)
  assert.equal((await restarted.api('GET', url)).status, 409)
})

test('计划与请求不符，或提交途中换库、重配、停派时不上传', async t => {
  const { submit, calls, mock, link, pair, beer } = await voice(t)
  accept(mock)
  for (const patch of [{ retention: 'forever' }, { delivery_target: 'other' }, { options: { subtitles: false } },
    { offer_revision: 'new' }, { outputs: ['other'] }]) {
    mock.plan = patch
    assert.equal((await submit()).status, 409)
  }
  mock.plan = {}
  const normal = mock.business
  const during = async change => {
    let done
    mock.business = async (...args) => {
      const response = await normal(...args)
      if (!done) { done = true; await change() }
      return response
    }
    assert.equal((await submit()).status, 409)
  }
  await during(() => beer.context.state.set('vault', { ...beer.context.state.getSync('vault'), selectionId: 'new' }))
  await during(() => { mock.offer = { ...ready, state: 'unavailable' } })
  mock.offer = ready
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  await beer.context.services.catalog.refresh()
  assert.ok(!calls.some(c => c.path === '/v1/files'))
  mock.business = normal
  assert.equal((await submit()).body.status, 'queued')
})


async function ai(t, beer) {
  const tools = new Map()
  const control = { mode: 'workspace-write', cwd: beer.vault }
  const session = { id: 'panel' }
  await beer.api('PUT', '/panel/session', { sessionId: session.id })
  registerTools({
    tools: { register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    workingDirectory: { get: () => control.cwd, host: () => undefined },
    sandboxPolicy: { resolve: () => control },
    effect: start => t.after(start()),
    on: (_, hook) => { control.hook = hook },
  }, beer.context)
  await beer.context.services.catalog.refresh()
  const name = 'beer_transcribe_plan'
  const tool = tools.get(name)
  assert.ok(tool)
  const exec = { name, arguments: { filePath: 'voice.wav', target: 'work' }, agent: { session } }
  const execute = (args = {}) => tool.execute({ ...exec.arguments, ...args }, exec)
  const file = join(beer.vault, 'voice.wav')
  await writeFile(file, 'original')
  return { tools, control, execute, exec, file }
}

test('对话里调用后直接提交，不询问也没有待确认，进度工具查原请求', async t => {
  const { beer, mock } = await voice(t)
  accept(mock)
  const { execute, tools, exec, control } = await ai(t, beer)
  assert.equal((await control.hook(exec, () => ({ kind: 'allow' }))).kind, 'allow')
  const { text } = await execute()
  assert.match(text, /已提交转写/)
  assert.equal(mock.audio, 'original')
  const [run] = (await beer.api('GET', root)).body.runs
  assert.ok(text.includes(run.id))
  assert.match((await tools.get('beer_transcribe_progress').execute({ id: run.id }, exec)).text, /已完成/)
})

test('对话里提交大文件时先返回，上传在后台继续', async t => {
  const { submitFromConversation } = await import('../src/modules/managed-transcriptions.js')
  const { beer, mock } = await voice(t)
  accept(mock)
  await ai(t, beer)
  const normal = mock.business
  const resume = Promise.withResolvers()
  const finished = Promise.withResolvers()
  mock.business = async (path, init) => {
    if (path === '/v1/files') await resume.promise
    const response = await normal(path, init)
    if (path === '/v1/runs') finished.resolve()
    return response
  }
  const { transcription } = beer.context.services.catalog
  const { text } = await submitFromConversation(beer.context, { filePath: 'voice.wav', target: 'work' }, async () => true, transcription, 50)
  assert.match(text, /正在上传/)
  const [upload] = (await beer.api('GET', root)).body.uploads
  assert.equal(upload.name, 'voice.wav')
  resume.resolve()
  await finished.promise
  while ((await beer.api('GET', root)).body.uploads.length) await new Promise(resolve => setImmediate(resolve))
  assert.equal((await beer.api('GET', root)).body.runs[0].status, 'queued')
})

test('对话里不能提交库外链接指向的文件，只读对话不能提交', async t => {
  const { beer, calls, mock } = await voice(t)
  accept(mock)
  const { execute, control } = await ai(t, beer)
  await symlink(beer.dataDir, join(beer.vault, 'outside'))
  await assert.rejects(execute({ filePath: 'outside/audio.wav' }), /库/)
  control.mode = 'read-only'
  await assert.rejects(execute(), /只读/)
  assert.ok(!calls.some(c => c.path === '/v1/files'))
})

test('列表只返回原安装、原库的状态，不暴露文件路径、摘要或绑定明细', async t => {
  const { submit, beer, mock, link, pair } = await voice(t)
  accept(mock)
  const { body } = await submit()
  const list = async () => (await beer.api('GET', root)).body.runs
  assert.deepEqual(await list(), [body])
  assert.doesNotMatch(JSON.stringify(await list()), /session|fileId|sha256|vault|generation/)
  await beer.api('PUT', '/vault', { path: beer.dataDir })
  assert.deepEqual(await list(), [])
  await beer.api('PUT', '/vault', { path: beer.vault })
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  assert.deepEqual(await list(), [])
})


test('多块大文件用真实 fetch 发送，接收端放慢读取仍完整，进度落盘可在重启后继续', async t => {
  const { submit, mock, beer } = await voice(t)
  const chunks = []
  const receiver = await listen(t, async (req, res) => {
    for await (const chunk of req) {
      await new Promise(resolve => setImmediate(resolve))
      chunks.push(chunk)
    }
    res.writeHead(201, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ file_id: fileId }))
  })
  accept(mock)
  const normal = mock.business
  mock.business = (path, init) => path === '/v1/files' ? fetch(receiver.url, init) : normal(path, init)
  const sample = Buffer.alloc(1024 * 1024 * 3 + 123, '合成字节')
  const result = await submit(sample)
  assert.equal(result.body.runId, runId)
  assert.ok(sample.equals(Buffer.concat(chunks)))
  const refreshed = await beer.api('GET', root + '/' + result.body.id)
  assert.equal(refreshed.body.status, 'succeeded')
  const restarted = await beer.restart()
  assert.equal((await restarted.api('GET', root)).body.runs[0].status, 'succeeded')
})

test('运行返回指向其他站点时不跟随，按原请求号核对', async t => {
  const { submit, mock, calls } = await voice(t)
  accept(mock)
  const normal = mock.business
  mock.business = async (path, init) => {
    if (path === '/v1/runs') return Response.json({ ...queued, status_url: 'https://other.invalid/steal' }, { status: 202 })
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: [queued] })
    return normal(path, init)
  }
  const result = await submit()
  assert.equal(result.body.runId, runId)
  assert.ok(calls.every(c => c.url.startsWith(base + '/v1/')))
  assert.equal(calls.at(-1).path, '/v1/runs?request_id=' + result.body.id)
})

test('暂停或停派时 AI 仍可查本库原号，丢失目标即拒绝，不发业务请求', async t => {
  const { beer, mock, submit, calls } = await voice(t)
  accept(mock)
  const { tools, exec } = await ai(t, beer)
  const { body } = await submit()
  const progress = tools.get('beer_transcribe_progress')
  for (const operations of [[{ ...ready, state: 'unavailable', reason: 'paused' }], []]) {
    mock.operations = operations
    await beer.context.services.catalog.refresh()
    assert.equal(tools.has('beer_transcribe_plan'), false)
    assert.equal(tools.get('beer_transcribe_progress'), progress)
    assert.match((await progress.execute({ id: body.id }, exec)).text, /已完成/)
  }
  mock.identity = { ...identity, targets: [] }
  await assert.rejects(progress.execute({ id: body.id }, exec))
  assert.equal(calls.filter(c => c.path === '/v1/runs/' + runId).length, 2)
  assert.equal(tools.has('beer_transcribe_progress'), false)
})

test('上传断线用同一请求号自动重传，仍没成功就继续查，Beer 重启十分钟后让用户重新选文件', async t => {
  const { submit, calls, mock, beer, advance } = await voice(t)
  accept(mock)
  const normal = mock.business
  let files = []
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return Response.json({ files })
    const result = await normal(path, init)
    if (path === '/v1/files') throw Error('timeout')
    return result
  }
  const { body } = await submit()
  assert.equal(body.status, 'upload_unknown')
  const uploads = calls.filter(c => c.path === '/v1/files')
  assert.equal(uploads.length, 4)
  assert.equal(new Set(uploads.map(c => c.headers['x-request-id'])).size, 1)
  const path = root + '/' + body.id
  files = [{ file_id: fileId }]
  assert.equal((await beer.api('GET', path)).body.status, 'uploaded')
  const restarted = await beer.restart()
  assert.equal((await restarted.api('GET', path)).body.status, 'uploaded')
  advance(601)
  assert.equal((await restarted.api('GET', path)).body.status, 'unsent')
  assert.ok(!calls.some(c => c.path.startsWith('/v1/runs')))
})

test('上传后暂停新派单，未发建单不能按运行号查询', async t => {
  const { submit, calls, mock, beer } = await voice(t)
  accept(mock)
  const normal = mock.business
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return Response.json({ files: [{ file_id: fileId }] })
    const result = await normal(path, init)
    if (path === '/v1/files') mock.operations = []
    return result
  }
  assert.equal((await submit()).status, 409)
  const [saved] = (await beer.api('GET', root)).body.runs
  assert.equal(saved.status, 'uploaded')
  assert.equal((await beer.api('GET', root + '/' + saved.id)).body.status, 'uploaded')
  assert.equal(calls.at(-1).path, '/v1/files?request_id=' + calls.find(c => c.path === '/v1/files').headers['x-request-id'])
  assert.ok(!calls.some(c => c.path.startsWith('/v1/runs')))
})

test('旁路上传查询延迟返回时，不能覆盖已保存的并发建单', { timeout: 3000 }, async t => {
  const { submit, mock, beer } = await voice(t)
  accept(mock)
  const uploaded = Promise.withResolvers()
  const read = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const normal = mock.business
  mock.business = (path, init) => path.startsWith('/v1/files?')
    ? Response.json({ files: [{ file_id: fileId }] }) : normal(path, init)
  // 托管客户端已经释放连接锁，调用方尚未处理响应。让查询先读旧状态，再让建单先写完。
  const client = beer.context.services.managed
  const request = client.request
  t.mock.method(client, 'request', async (binding, path, options) => {
    const response = await request(binding, path, options)
    if (path === '/v1/files') {
      uploaded.resolve()
      await read.promise
    }
    if (path.startsWith('/v1/files?')) {
      read.resolve()
      await resume.promise
    }
    return response
  })
  const creating = submit()
  await uploaded.promise
  const [pending] = (await beer.api('GET', root)).body.runs
  const checking = beer.api('GET', root + '/' + pending.id)
  const { body } = await creating
  resume.resolve()
  assert.equal(body.runId, runId)
  assert.equal((await checking).body.runId, runId)
  assert.deepEqual((await beer.api('GET', root)).body.runs, [body])
})

function duringFlush(t, beer, status, change) {
  const { state } = beer.context
  const set = state.set
  t.mock.method(state, 'set', async (name, value, options) => {
    await set(name, value, options)
    if (options?.flush && value.status === status) await change()
  })
}

test('上传号落盘时切库，不外发，不留下待核对上传', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  duringFlush(t, beer, 'upload_unknown', () => beer.api('PUT', '/vault', { path: beer.dataDir }))
  assert.equal((await submit()).status, 409)
  await beer.api('PUT', '/vault', { path: beer.vault })
  const restarted = await beer.restart()
  assert.deepEqual((await restarted.api('GET', root)).body.runs, [])
  assert.ok(!calls.some(c => /^\/v1\/(files|runs)/.test(c.path)))
})

test('建单号落盘时切库，保留已上传状态，切回后按上传号查询', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  const normal = mock.business
  mock.business = (path, init) => path.startsWith('/v1/files?')
    ? Response.json({ files: [{ file_id: fileId }] }) : normal(path, init)
  duringFlush(t, beer, 'submission_unknown', () => beer.api('PUT', '/vault', { path: beer.dataDir }))
  assert.equal((await submit()).status, 409)
  await beer.api('PUT', '/vault', { path: beer.vault })
  const [saved] = (await beer.api('GET', root)).body.runs
  assert.equal(saved.status, 'uploaded')
  assert.equal((await beer.api('GET', root + '/' + saved.id)).body.status, 'uploaded')
  assert.ok(!calls.some(c => c.path.startsWith('/v1/runs')))
})

for (const phase of ['files', 'runs']) {
  test(phase + ' 返回 409 后重启只按该阶段原请求号核对，不重投', async t => {
    const { beer, submit, mock, calls } = await voice(t)
    accept(mock)
    const normal = mock.business
    const route = '/v1/' + phase
    mock.business = async (path, init) => {
      if (path === route) return Response.json({ code: 'REQUEST_CONFLICT' }, { status: 409 })
      if (path.startsWith(route + '?')) return Response.json({ [phase]: [] })
      return normal(path, init)
    }
    const { body } = await submit()
    assert.equal(body.status, 'rejected')
    const restarted = await beer.restart()
    const result = await restarted.api('GET', root + '/' + body.id)
    const uploadId = calls.find(c => c.path === '/v1/files').headers['x-request-id']
    const paths = calls.filter(c => /^\/v1\/(files|runs)/.test(c.path)).map(c => c.path)
    assert.deepEqual(paths, phase === 'files'
      ? ['/v1/files', '/v1/files?request_id=' + uploadId]
      : ['/v1/files', '/v1/runs', '/v1/runs?request_id=' + body.id])
    assert.equal(result.body.status, 'rejected')
  })
}

test('上传号落盘时计划过期，不上传也不留下记录', async t => {
  const { beer, submit, mock, calls, advance } = await voice(t)
  accept(mock)
  duringFlush(t, beer, 'upload_unknown', () => advance(300))
  assert.equal((await submit()).status, 409)
  assert.ok(!calls.some(c => /^\/v1\/(files|runs)/.test(c.path)))
  assert.deepEqual((await beer.api('GET', root)).body.runs, [])
})

test('退出后完成，撤提交权限仍可按原请求号查看和领取，拒绝错来源及伪造文件编号', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  const request = (await submit()).body
  const next = await beer.restart()
  mock.operations = []
  const history = async () => (await next.api('GET', '/managed/tasks')).body
  const old = mock.business
  const delivery = { delivery_id: 'a'.repeat(32), run_id: runId, target: 'work', status: 'pending', manifest_version: 1 }
  const source = { kind: 'audio.file', file_id: planId }
  mock.business = (path, init) => {
    if (path === '/v1/deliveries?target=work') return Response.json({ deliveries: [delivery] })
    if (path.endsWith('/result')) return Response.json({ ...delivery, source, missing: ['subtitles.srt'],
      expires_at: '2026-02-08T00:00:00Z', artifacts: [{ id: planId, role: 'transcript.md', media_type: 'text/markdown',
        bytes: 10, sha256: '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' }] })
    if (path.endsWith('/content')) return new Response('transcript')
    if (path.endsWith('/ack')) return Response.json({ ...delivery, receipt_id: 'd'.repeat(32) })
    return old(path, init)
  }
  await next.api('POST', '/settings/managed/catalog', {})
  const { rows, targets } = await history()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, request.id)
  assert.equal(rows[0].status, 'succeeded')
  assert.equal((await next.api('GET', root + '/' + rows[0].id)).body.status, 'succeeded')
  const receive = () => next.api('POST', '/managed/tasks/receive',
    { ...targets[0], deliveryId: delivery.delivery_id, fileId: planId })
  assert.equal((await receive()).status, 502)
  assert.equal(calls.some(c => c.path.endsWith('/content')), false)
  source.file_id = fileId
  assert.equal((await receive()).body.status, 'acknowledged')
  assert.deepEqual((await history()).rows[0].local.missing, ['subtitles.srt'])
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

test('自动领取先按受理未知的原请求号核对，再按本机转写文件校验，不能把它当作另行交付', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  const normal = mock.business
  let ready = false
  const delivery = { run_id: runId, delivery_id: 'b'.repeat(32), manifest_version: 1, target: 'work', status: 'pending' }
  mock.business = (path, init) => {
    if (path === '/v1/runs') throw Error('timeout')
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: ready ? [queued] : [] })
    if (path.startsWith('/v1/deliveries?')) return Response.json({ deliveries: ready ? [delivery] : [] })
    if (path.endsWith('/result')) return Response.json({ ...delivery, source: { kind: 'file', file_id: fileId },
      expires_at: '2026-02-08T00:00:00Z', missing: [], artifacts: [{ id: planId, role: 'original',
        media_type: 'application/octet-stream', bytes: 8, sha256: '0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5' }] })
    return normal(path, init)
  }
  const result = await submit()
  assert.equal(result.body.status, 'submission_unknown')
  const { targets } = (await beer.api('GET', '/managed/tasks')).body
  await beer.api('PUT', '/managed/tasks/automatic', { ...targets[0], enabled: true })
  const next = await beer.restart()
  ready = true
  const lookups = () => calls.filter(c => c.path === '/v1/runs?request_id=' + result.body.id).length
  const sent = calls.filter(c => c.path === '/v1/runs').length
  const before = lookups()
  await sweep(next)
  assert.equal(lookups(), before + 1)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, sent)
  assert.ok(calls.some(c => c.path.endsWith('/result')))
  assert.ok(!calls.some(c => c.path.endsWith('/content') || c.path.endsWith('/ack')))
})

function mixedDeliveries(mock, accepted) {
  const original = mock.business
  const rows = []
  const acks = []
  const pending = new Map()
  function add(digit, run, file_id, kind = 'audio.file') {
    const row = { run_id: run, delivery_id: digit.repeat(32), manifest_version: 1, target: 'work', status: 'pending' }
    rows.push(row)
    const artifact = kind === 'audio.file'
      ? { id: digit.repeat(32), role: 'transcript.md', media_type: 'text/markdown',
        bytes: 10, sha256: '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' }
      : { id: digit.repeat(32), role: 'original', media_type: 'application/octet-stream',
        bytes: 8, sha256: '0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5' }
    pending.set(row.delivery_id, { ...row, source: { kind, file_id }, artifacts: [artifact],
      missing: [], expires_at: '2026-02-08T00:00:00Z' })
    return row.delivery_id
  }
  mock.business = (path, init) => {
    if (path === '/v1/runs' && accepted === false) throw Error('timeout')
    if (path.startsWith('/v1/runs?')) return Response.json({ runs: mock.found ? [queued] : [] })
    if (path.startsWith('/v1/deliveries?')) return Response.json({ deliveries: rows })
    const id = path.split('/')[3]
    if (path.endsWith('/result')) return Response.json(pending.get(id))
    if (path.endsWith('/content')) return new Response(pending.get(id)?.source.kind === 'file' ? 'original' : 'transcript')
    if (path.endsWith('/ack')) {
      acks.push(id)
      if (mock.lost === id) throw Error('lost')
      return Response.json({ ...JSON.parse(init.body), receipt_id: 'f'.repeat(32) })
    }
    return original(path, init)
  }
  return { add, acks, pending }
}

test('换库后的历史不展示原库请求，领取仍按同安装核对已知运行的文件和类型', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  const { add, acks, pending } = mixedDeliveries(mock)
  const run = (await submit()).body
  const deliveryId = add('a', runId, planId)
  await beer.api('PUT', '/vault', { path: beer.dataDir })
  const { rows, targets } = (await beer.api('GET', '/managed/tasks')).body
  assert.equal(rows.length, 1)
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(run.id + '|' + fileId))
  assert.equal((await beer.api('GET', root + '/' + run.id)).status, 409)
  const receive = () => beer.api('POST', '/managed/tasks/receive', { ...targets[0], deliveryId })
  assert.equal((await receive()).status, 502)
  pending.get(deliveryId).source = { kind: 'file', file_id: fileId }
  assert.equal((await receive()).status, 502)
  assert.deepEqual(acks, [])
  assert.ok(!calls.some(c => c.path.endsWith('/content')))
  pending.get(deliveryId).source.kind = 'audio.file'
  assert.equal((await receive()).body.status, 'acknowledged')
})

async function sweep(beer) {
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  await ready
  await stop()
}

for (const [reason, unavailable] of [
  ['空结果', () => Response.json({ runs: [] })],
  ['超时', () => { throw new DOMException('timeout', 'TimeoutError') }],
  ['断流', () => new Response('{"runs":')],
  ['无效缺失清单', () => Response.json({ runs: [{ ...queued, missing: { includes: false } }] })],
  ['无效进度', () => Response.json({ runs: [{ ...queued, status: 'unknown' }] })],
]) {
  test('另一库核对' + reason + '只搁置相关交付，原样收件、再交付和补回执继续，每轮只查一次原号', async t => {
    const { beer, submit, mock, calls } = await voice(t)
    accept(mock)
    const { add, acks } = mixedDeliveries(mock, false)
    const run = (await submit()).body
    assert.equal(run.status, 'submission_unknown')
    await beer.api('PUT', '/vault', { path: beer.dataDir })
    const known = add('a', runId, fileId)
    const unrelated = add('b', '6'.repeat(32), '7'.repeat(32))
    const raw = add('c', '8'.repeat(32), '9'.repeat(32), 'file')
    const [target] = (await beer.api('GET', '/managed/tasks')).body.targets
    const receive = deliveryId => beer.api('POST', '/managed/tasks/receive', { ...target, deliveryId })
    assert.equal((await receive(known)).status, 409)
    mock.lost = raw
    assert.equal((await receive(raw)).body.status, 'pending_ack')
    mock.lost = null
    assert.equal((await beer.api('PUT', '/managed/tasks/automatic', { ...target, enabled: true })).status, 200)
    const normal = mock.business
    const lookup = '/v1/runs?request_id=' + run.id
    const before = calls.filter(c => c.path === lookup).length
    mock.business = (path, init) => path === lookup ? unavailable() : normal(path, init)
    const next = await beer.restart()
    await sweep(next)
    assert.deepEqual(acks, [raw, unrelated, raw])
    assert.equal(calls.filter(c => c.path === lookup).length, before + 1)
    mock.business = normal
    mock.found = true
    await sweep(next)
    // 在另一个资料库里提交的不自动存过来，手动可以存。
    assert.deepEqual(acks, [raw, unrelated, raw])
    assert.equal((await next.api('POST', '/managed/tasks/receive', { ...target, deliveryId: known })).body.status, 'acknowledged')
    assert.deepEqual(acks, [raw, unrelated, raw, known])
    assert.equal(calls.filter(c => c.path === lookup).length, before + 2)
    assert.deepEqual((await next.api('GET', root)).body.runs, [])
  })
}

test('一条来源对不上只搁置这一条并写明原因，其他照常入库，自动存入不停', async t => {
  const { beer, submit, mock } = await voice(t)
  accept(mock)
  const { add, acks } = mixedDeliveries(mock)
  assert.equal((await submit()).body.runId, runId)
  const wrong = add('a', runId, planId)
  const fine = add('b', '6'.repeat(32), '7'.repeat(32))
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  await ready
  await stop()
  const { automatic, warning, rows } = (await beer.api('GET', '/managed/tasks')).body
  assert.equal(automatic, 'work')
  assert.equal(warning, undefined)
  assert.match(rows.find(r => r.deliveryId === wrong).problem, /没有入库/)
  assert.deepEqual(acks, [fine])
})

test('已知上传编号被另一运行挪用时不能按另行交付确认', async t => {
  const { beer, submit, mock } = await voice(t)
  accept(mock)
  const { add, acks } = mixedDeliveries(mock)
  assert.equal((await submit()).body.runId, runId)
  const deliveryId = add('a', '6'.repeat(32), fileId)
  const [target] = (await beer.api('GET', '/managed/tasks')).body.targets
  const result = await beer.api('POST', '/managed/tasks/receive', { ...target, deliveryId })
  assert.equal(result.body.error?.code, 'delivery_conflict')
  assert.deepEqual(acks, [])
})

test('单项提交权限 403 刷新目录但保留当前安装历史查询', async t => {
  const { beer, submit, mock, calls } = await voice(t)
  accept(mock)
  const original = mock.request
  mock.request = (path, init) => {
    if (path === '/v1/plans') {
      mock.operations = []
      return new Response(null, { status: 403 })
    }
    return original(path, init)
  }
  assert.equal((await submit()).status, 409)
  assert.equal(beer.context.services.catalog.transcription, undefined)
  assert.equal(beer.context.services.catalog.canQueryTranscriptions, true)
  assert.equal(calls.filter(c => c.path === '/v1/capabilities').length, 2)
})

for (const fault of ['身份失效', '保存失败']) {
  test('核对原号时' + fault + '中止本轮，不写其他交付', async t => {
    const { beer, submit, mock, calls } = await voice(t)
    accept(mock)
    const { add, acks } = mixedDeliveries(mock, false)
    const run = (await submit()).body
    add('a', '6'.repeat(32), '7'.repeat(32))
    add('b', '8'.repeat(32), '9'.repeat(32), 'file')
    const [target] = (await beer.api('GET', '/managed/tasks')).body.targets
    assert.equal((await beer.api('PUT', '/managed/tasks/automatic', { ...target, enabled: true })).status, 200)
    const normal = mock.business
    mock.business = (path, init) => {
      if (path === '/v1/runs?request_id=' + run.id && fault === '身份失效') return new Response(null, { status: 401 })
      return normal(path, init)
    }
    mock.found = true
    const { state } = beer.context
    const save = state.set
    state.set = (key, ...args) => {
      if (key === 'transcription-' + run.id && fault === '保存失败') throw Error('disk full')
      return save(key, ...args)
    }
    await sweep(beer)
    assert.deepEqual(acks, [])
    assert.ok(!calls.some(c => c.path.endsWith('/content')))
    const next = await beer.restart()
    await sweep(next)
    assert.equal(acks.length, fault === '身份失效' ? 0 : 2)
  })
}

async function meeting(t) {
  const fixture = await voice(t)
  const { mock, submit } = fixture
  const disclosures = [...ready.data_use, { material: 'transcript.md', destination: 'OpenCode Go / Org/A:3.0_v1' }]
  mock.offer = { ...ready, id: 'meeting.minutes', title: '会议纪要', required_outputs: ['transcript.md', 'summary.md'],
    data_use: disclosures }
  mock.plan = { outputs: ['transcript.md', 'summary.md', 'subtitles.srt'], disclosures }
  accept(mock)
  const previous = mock.business
  mock.business = (path, init) => {
    if (path === '/v1/runs') return Response.json({ ...queued, step: 'transcription' }, { status: 202 })
    if (path === '/v1/runs/' + runId) return Response.json(mock.progress)
    return previous(path, init)
  }
  return { ...fixture, submit: () => submit(undefined, '&operation=meeting.minutes') }
}

test('仅开通会议也能提交，计划漏项时不上传，处理模型换了照常提交', async t => {
  const { mock, submit, calls } = await meeting(t)
  const valid = mock.plan
  mock.plan = { ...valid, outputs: ['transcript.md', 'subtitles.srt'] }
  assert.equal((await submit()).status, 409)
  assert.equal(calls.some(c => c.path === '/v1/files'), false)
  mock.plan = { ...valid, disclosures: [...ready.data_use, { material: 'transcript.md', destination: 'OpenCode Go / other' }] }
  assert.equal((await submit()).status, 200)
  assert.equal(JSON.parse(calls.find(c => c.path === '/v1/plans').body).operation, 'meeting.minutes')
})

test('会议按原号重试失败的摘要，丢失回执及未变的失败状态不能导致再试', async t => {
  const { beer, submit, mock, calls } = await meeting(t)
  const run = (await submit()).body
  assert.equal(run.operation, 'meeting.minutes')
  assert.equal(run.step, 'transcription')
  const path = root + '/' + run.id
  const refresh = () => beer.api('GET', path)
  const retry = attempt => beer.api('POST', path + '/retry', { attempt })
  assert.equal((await retry(1)).status, 409)
  mock.progress = { ...queued, step: 'unknown' }
  assert.equal((await refresh()).status, 502)
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: true }
  assert.equal((await refresh()).body.step, 'summary')
  const previous = mock.business
  mock.business = (url, init) => {
    if (url.endsWith('/retry')) throw Error('lost')
    return previous(url, init)
  }
  const result = await retry(2)
  assert.equal(result.body.status, 'waiting', JSON.stringify(result.body))
  assert.equal((await refresh()).body.status, 'waiting')
  assert.equal((await retry(2)).status, 409)
  mock.progress = { ...queued, status: 'running', step: 'summary', attempt: 3 }
  assert.equal((await refresh()).body.attempt, 3)
  assert.deepEqual(calls.filter(r => r.path.endsWith('/retry')).map(r => [r.path, JSON.parse(r.body)]),
    [['/v1/runs/' + runId + '/retry', { attempt: 2 }]])
  assert.equal(calls.filter(r => r.path === '/v1/runs').length, 1)
})

test('摘要失败时仅查看原运行的校验文字稿，拒绝错类型、截断、摘要不符和到期，不入库、不确认', async t => {
  const { beer, submit, mock, calls } = await meeting(t)
  const run = (await submit()).body
  const path = root + '/' + run.id
  const read = () => beer.api('GET', path + '/transcript')
  assert.equal((await read()).status, 409)
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: false }
  await beer.api('GET', path)
  const previous = mock.business
  const headers = { 'content-type': 'text/markdown; charset=utf-8', 'content-length': '10',
    'x-content-sha256': '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' }
  mock.operations = []
  for (const bad of [{ 'content-type': 'text/html' }, { 'content-length': '9' }, { 'x-content-sha256': planDigest }, null]) {
    mock.business = (url, init) => url === '/v1/runs/' + runId + '/transcript'
      ? new Response('transcript', { headers: { ...headers, ...bad } }) : previous(url, init)
    const response = await read()
    if (bad) assert.equal(response.status, 502)
    else assert.equal(response.body.transcript, 'transcript')
  }
  mock.business = () => new Response(null, { status: 410 })
  assert.equal((await read()).status, 502)
  assert.equal(calls.some(c => c.path.endsWith('/ack')), false)
  assert.deepEqual(await readdir(beer.vault), [])
})

test('会议须按原提交领取完整的文字稿和摘要，通知失败不影响入库，单独转写拒绝额外摘要', async t => {
  for (const meetingMode of [true, false]) {
    const { beer, submit, mock, calls } = await (meetingMode ? meeting(t) : voice(t))
    if (!meetingMode) accept(mock)
    const { add, pending, acks } = mixedDeliveries(mock)
    const run = (await submit()).body
    const deliveryId = add('a', runId, fileId)
    const result = pending.get(deliveryId)
    result.missing = ['subtitles.srt']
    result.notification = { status: 'failed' }
    const { targets } = (await beer.api('GET', '/managed/tasks')).body
    const receive = () => beer.api('POST', '/managed/tasks/receive', { ...targets[0], deliveryId })
    if (meetingMode) assert.equal((await receive()).status, 502)
    result.artifacts.push({ ...result.artifacts[0], role: 'summary.md', id: 'c'.repeat(32) })
    result.missing = []
    if (!meetingMode) assert.equal((await receive()).status, 502)
    assert.ok(!calls.some(c => c.path.endsWith('/content')))
    assert.deepEqual(acks, [])
    result.missing = ['subtitles.srt']
    const received = await receive()
    if (!meetingMode) {
      assert.equal(received.status, 502)
      assert.deepEqual(acks, [])
      continue
    }
    assert.equal(received.body.status, 'acknowledged')
    assert.equal(received.body.path, '内容库/素材/2026-02-01-test/index.md')
    const note = await readFile(join(beer.vault, received.body.path), 'utf8')
    assert.match(note, /^标题: "test"$/m)
    assert.match(note, /^原文件名: "test\.wav"$/m)
    assert.match(note, /<!-- beer-summary -->\n## 摘要\n\ntranscript\n<!-- \/beer-summary -->/)
    assert.match(note, /\[文字稿\]\(transcript\.md\) · \[摘要\]\(summary\.md\)/)
    assert.equal(received.body.operation, 'meeting.minutes')
    assert.deepEqual(acks, [deliveryId])
    assert.equal(run.runId, runId)
  }
})

test('音频上传待核对不能阻断无文件编号的另一类运行，已知运行仍须核对来源', async t => {
  const { verifyDeliverySource } = await import('../src/modules/managed-transcriptions.js')
  const { beer, submit, mock } = await meeting(t)
  const previous = mock.business
  mock.business = async (url, init) => {
    if (url.startsWith('/v1/files?')) return Response.json({ files: [] })
    const response = await previous(url, init)
    if (url === '/v1/files') throw Error('lost')
    return response
  }
  assert.equal((await submit()).body.status, 'upload_unknown')
  const binding = await beer.context.services.managed.binding()
  const result = { run_id: runId, target: 'work', source: { kind: 'link.url' }, artifacts: [], missing: [] }
  await verifyDeliverySource(beer.context, binding, result, new Map())
  mock.business = previous
  assert.equal((await submit()).body.runId, runId)
  await assert.rejects(verifyDeliverySource(beer.context, binding, result, new Map()), { code: 'delivery_conflict' })
})

test('分块读取文字稿途中断开又重新配对，同一库也不返回旧安装的内容', { timeout: 5000 }, async t => {
  const { beer, submit, mock, link, pair } = await meeting(t)
  const run = (await submit()).body
  const path = root + '/' + run.id
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: true }
  await beer.api('GET', path)
  const pause = Promise.withResolvers()
  const resume = Promise.withResolvers()
  mock.business = () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(Buffer.from('trans'))
      pause.resolve()
      await resume.promise
      controller.enqueue(Buffer.from('cript'))
      controller.close()
    },
  }), { headers: { 'content-type': 'text/markdown', 'content-length': '10',
    'x-content-sha256': '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' } })
  const read = beer.api('GET', path + '/transcript')
  await pause.promise
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  resume.resolve()
  const response = await read
  assert.equal(response.status, 409)
  assert.equal(response.body.transcript, undefined)
})

test('受理后增授其他目标可按原尝试重试，原目标失权或未知主版本均拒绝', async t => {
  const { beer, submit, mock, calls } = await meeting(t)
  mock.identity = { ...identity, targets: ['work', 'archive'] }
  const run = (await submit()).body
  const path = root + '/' + run.id
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: true }
  assert.equal((await beer.api('GET', path)).body.step, 'summary')
  const retry = () => beer.api('POST', path + '/retry', { attempt: 2 })
  const expanded = { ...mock.offer, delivery_targets: ['work', 'archive'], offer_revision: '7'.repeat(64) }
  for (const patch of [{ delivery_targets: ['archive'] }, { major: 2 }]) {
    mock.offer = { ...expanded, ...patch }
    assert.equal((await retry()).status, 409)
  }
  assert.ok(!calls.some(c => c.path.endsWith('/retry')))
  mock.offer = expanded
  const previous = mock.business
  mock.business = (url, init) => url.endsWith('/retry')
    ? Response.json({ ...queued, attempt: 3, step: 'summary' }, { status: 202 }) : previous(url, init)
  assert.equal((await retry()).body.attempt, 3)
  assert.deepEqual(calls.filter(c => c.path.endsWith('/retry')).map(c => [c.path, JSON.parse(c.body)]),
    [['/v1/runs/' + runId + '/retry', { attempt: 2 }]])
})

test('长文字稿按 UTF-8 边界限量预览，预览外的损坏或无效编码也拒绝', async t => {
  const { beer, submit, mock } = await meeting(t)
  const run = (await submit()).body
  const path = root + '/' + run.id
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: true }
  await beer.api('GET', path)
  const prefix = 'a'.repeat(65535)
  const bytes = Buffer.from(prefix + '字尾')
  const checksum = () => createHash('sha256').update(bytes).digest('hex')
  let hash = checksum()
  mock.business = () => new Response(bytes, { headers: { 'content-type': 'text/markdown',
    'content-length': String(bytes.length), 'x-content-sha256': hash } })
  const read = () => beer.api('GET', path + '/transcript')
  const { body } = await read()
  assert.deepEqual(body.truncated, ['transcript'])
  assert.equal(body.transcript, prefix)
  bytes[bytes.length - 1] ^= 1
  assert.equal((await read()).status, 502)
  bytes[bytes.length - 1] = 255
  hash = checksum()
  assert.equal((await read()).status, 502)
})

test('同目标撤权后重新授予也服从 Home 对原授权代次的拒绝，不重建运行', async t => {
  const { beer, submit, mock, calls } = await meeting(t)
  const run = (await submit()).body
  const path = root + '/' + run.id
  mock.progress = { ...queued, status: 'failed', step: 'summary', attempt: 2, retryable: true }
  await beer.api('GET', path)
  mock.offer = { ...mock.offer, offer_revision: '8'.repeat(64) }
  const previous = mock.business
  mock.business = (url, init) => url.endsWith('/retry')
    ? new Response(null, { status: 403 }) : previous(url, init)
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 2 })).status, 409)
  const [record] = (await beer.api('GET', root)).body.runs
  assert.equal(record.status, 'failed')
  assert.equal(record.attempt, 2)
  assert.equal(calls.filter(c => c.path.endsWith('/retry')).length, 1)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

const archive = { material: 'audio', destination: '家庭 NAS（录音原件）' }

test('转写和会议开通 NAS 归档后照常提交，目录里的归档写错时不显示这个操作', async t => {
  for (const scenario of [voice, meeting]) {
    const { mock, submit, calls } = await scenario(t)
    if (scenario === voice) accept(mock)
    const offer = mock.offer ?? ready
    const data_use = [...offer.data_use, archive]
    mock.offer = { ...offer, data_use }
    mock.plan = { ...mock.plan, disclosures: data_use }
    assert.equal((await submit()).status, 200)
    for (const invalid of [[...data_use, archive], [...offer.data_use, { ...archive, extra: true }]]) {
      mock.offer = { ...mock.offer, data_use: invalid }
      assert.equal((await submit()).status, 409)
    }
    assert.equal(calls.filter(c => c.path === '/v1/files').length, 1)
  }
})

test('NAS 归档失败自动用同一请求号重传，成功只建一次任务', async t => {
  const { mock, submit, calls } = await voice(t)
  mock.offer = { ...ready, data_use: [...ready.data_use, archive] }
  mock.plan = { disclosures: mock.offer.data_use }
  accept(mock)
  const acceptUpload = mock.business
  let first = true
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return Response.json({ files: [] })
    if (path === '/v1/files' && first) {
      first = false
      assert.equal(await new Response(init.body).text(), 'original')
      return Response.json({ code: 'ARCHIVE_UNAVAILABLE', retryable: true }, { status: 503 })
    }
    return acceptUpload(path, init)
  }
  const { body } = await submit()
  assert.equal(body.status, 'queued')
  assert.equal(mock.audio, 'original')
  const uploads = calls.filter(c => c.path === '/v1/files')
  assert.equal(uploads.length, 2)
  assert.equal(uploads[0].headers['x-request-id'], uploads[1].headers['x-request-id'])
  assert.equal(uploads[0].headers['x-plan-id'], uploads[1].headers['x-plan-id'])
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

test('NAS 一直归档失败时，重传三次后停下并写明原因', async t => {
  const { mock, submit, calls } = await voice(t)
  accept(mock)
  const normal = mock.business
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return Response.json({ files: [] })
    if (path !== '/v1/files') return normal(path, init)
    await new Response(init.body).arrayBuffer()
    return Response.json({ code: 'ARCHIVE_UNAVAILABLE', retryable: true }, { status: 503 })
  }
  assert.equal((await submit()).body.status, 'archive_unavailable')
  assert.equal(calls.filter(c => c.path === '/v1/files').length, 4)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 0)
})

test('上传断线后 Home 还在接收时只查询，收完自动建单', async t => {
  const { mock, submit, calls } = await meeting(t)
  const normal = mock.business
  const answers = [() => Response.json({ files: [{ status: 'uploading' }] }), () => { throw Error('查询断线') },
    () => new Response(null, { status: 503 }), () => Response.json({ files: [{ status: 'uploading', file_id: fileId }] }),
    () => Response.json({ files: [{ file_id: fileId }] })]
  mock.business = async (path, init) => {
    if (path.startsWith('/v1/files?')) return answers.shift()()
    const response = await normal(path, init)
    if (path === '/v1/files') throw Error('上传断线')
    return response
  }
  const { body } = await submit()
  assert.equal(body.runId, runId)
  assert.equal(answers.length, 0)
  assert.equal(calls.filter(c => c.path === '/v1/files').length, 1)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
})

test('历史列表、正文与播放逐次使用当前安装的托管会话，失权时不使用旧缓存', async t => {
  const { beer, mock, calls, link } = await setup(t)
  const root = '/managed/history'
  const item = { id: 'old_1', kind: 'recording', created_at: '2025-02-01T09:00:00Z', title: '访谈', has_audio: true }
  const detail = { ...item, markdown: '文字稿', srt: null, summary: '摘要', image_text: null, note_text: null }
  mock.request = path => {
    if (path === '/v1/history?offset=0&limit=50') return Response.json({ items: [item], next_offset: null })
    if (path === '/v1/history/old_1') return Response.json({ ...detail, private_path: '/source' })
    if (path === '/v1/history/old_1/audio') return new Response('audio', { headers: { 'content-type': 'application/octet-stream', 'content-length': 5 } })
    throw Error()
  }
  assert.deepEqual((await beer.api('GET', root)).body, { items: [item], next_offset: null })
  assert.deepEqual((await beer.api('GET', root + '/old_1')).body, detail)
  const audio = await beer.api('GET', root + '/old_1/audio')
  assert.equal(audio.body, 'audio')
  assert.equal(audio.headers.get('cache-control'), 'no-store')
  const reads = calls.filter(c => c.path.startsWith('/v1/history'))
  assert.equal(reads.length, 3)
  for (const call of reads) assert.equal(call.headers.authorization, 'Bearer session-1')
  assert.equal(reads.at(-1).headers.range, 'bytes=0-')
  mock.request = () => new Response('di', { status: 206,
    headers: { 'content-type': 'application/octet-stream', 'content-length': 2, 'content-range': 'bytes 2-3/5' } })
  const part = await fetch(beer.url + '/api/beer' + root + '/old_1/audio', { headers: { range: 'bytes=2-3' } })
  assert.deepEqual([part.status, part.headers.get('content-range'), await part.text()], [206, 'bytes 2-3/5', 'di'])
  mock.request = () => Response.json({ code: 'FORBIDDEN' }, { status: 403 })
  assert.equal((await beer.api('GET', root + '/old_1/audio')).status, 403)
  assert.equal((await beer.api('GET', root + '/bad%2Fid')).status, 400)
  await beer.api('POST', '/settings/managed/forget', link)
  assert.equal((await beer.api('GET', root)).status, 409)
  assert.equal(calls.filter(c => c.path.startsWith('/v1/history')).length, 5)
})

test('历史录音分块传输中断开并重新配对，不能继续播放原设备内容', { timeout: 5000 }, async t => {
  const { beer, mock, link, pair } = await setup(t)
  const pause = Promise.withResolvers()
  const resume = Promise.withResolvers()
  mock.request = () => new Response(new ReadableStream({
    async start(controller) {
      controller.enqueue(Buffer.from('first'))
      pause.resolve()
      await resume.promise
      controller.enqueue(Buffer.from('second'))
      controller.close()
    },
  }), { headers: { 'content-type': 'application/octet-stream', 'content-length': '11' } })
  const read = beer.api('GET', '/managed/history/prior/audio')
  await pause.promise
  await beer.api('POST', '/settings/managed/forget', link)
  await pair()
  resume.resolve()
  await assert.rejects(read, /terminated|fetch failed/)
})

test('录音失败后按原运行重试，不重新上传，丢回执只等核对，取消按原运行停下', async t => {
  const { submit, beer, calls, mock } = await voice(t)
  accept(mock)
  const run = (await submit()).body
  const path = root + '/' + run.id
  let status = { ...queued, status: 'failed', reason: 'transcription_failed', attempt: 1, retryable: true }
  const normal = mock.business
  mock.business = (url, init) => {
    if (url === '/v1/runs/' + runId) return Response.json(status)
    if (url.endsWith('/retry')) {
      if (mock.lost) throw Error('断线')
      status = { ...queued, attempt: JSON.parse(init.body).attempt + 1, retryable: false }
      return Response.json(status, { status: 202 })
    }
    if (url.endsWith('/recheck')) {
      status = { ...queued, status: 'running', attempt: 3, retryable: false }
      return Response.json(status, { status: 202 })
    }
    if (url.endsWith('/cancel')) {
      if (mock.finished) return Response.json({ code: 'ALREADY_COMPLETED' }, { status: 409 })
      status = { ...status, status: 'waiting', reason: 'remote_cancel_unavailable', cancel_requested_at: 9, retryable: false }
      return Response.json(status, { status: 202 })
    }
    return normal(url, init)
  }
  assert.equal((await beer.api('GET', path)).body.retryable, true)
  const again = (await beer.api('POST', path + '/retry', { attempt: 1 })).body
  assert.deepEqual([again.status, again.attempt], ['queued', 2])
  status = { ...queued, status: 'failed', reason: 'transcription_failed', attempt: 2, retryable: true }
  await beer.api('GET', path)
  mock.lost = true
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 2 })).body.status, 'waiting')
  assert.equal((await beer.api('GET', path)).body.status, 'waiting')
  assert.equal((await beer.api('POST', path + '/retry', { attempt: 2 })).status, 409)
  status = { ...queued, status: 'waiting', reason: 'node_unverified', attempt: 3, retryable: false }
  assert.equal((await beer.api('POST', path + '/recheck')).body.status, 'running')
  mock.finished = true
  assert.equal((await beer.api('POST', path + '/cancel')).body.status, 'running')
  mock.finished = false
  const stopped = (await beer.api('POST', path + '/cancel')).body
  assert.deepEqual([stopped.status, stopped.cancelRequestedAt], ['waiting', 9])
  // 已请求取消的运行不能再变回处理中。
  status = { ...queued, status: 'running', attempt: 3 }
  assert.equal((await beer.api('GET', path)).status, 502)
  assert.equal(calls.filter(c => c.path === '/v1/files').length, 1)
  assert.equal(calls.filter(c => c.path === '/v1/runs').length, 1)
  assert.equal(calls.filter(c => c.path.endsWith('/recheck')).length, 1)
})

test('不能重试的录音从 Home 取回原件，一步重新提交', async t => {
  const { submit, beer, calls, mock } = await voice(t)
  accept(mock)
  const run = (await submit()).body
  const path = root + '/' + run.id + '/resubmit'
  assert.equal((await beer.api('POST', path, {})).status, 409)
  const normal = mock.business
  let original = () => new Response('original', { headers: { 'content-type': 'audio/wav' } })
  mock.business = (url, init) => {
    if (url === '/v1/runs/' + runId) return Response.json({ ...queued, status: 'failed', reason: 'no_speech', attempt: 1, retryable: false })
    if (url.endsWith('/original')) return original()
    return normal(url, init)
  }
  await beer.api('GET', root + '/' + run.id)
  original = () => Response.json({ code: 'ORIGINAL_MISSING' }, { status: 404 })
  assert.match((await beer.api('POST', path, {})).body.error.message, /没有这份原件/)
  original = () => new Response('original', { headers: { 'content-type': 'audio/wav' } })
  assert.equal(calls.filter(c => c.path === '/v1/files').length, 1)
  const { body } = await beer.api('POST', path, {})
  assert.equal(body.run.status, 'queued')
  assert.notEqual(body.run.id, run.id)
  assert.equal(body.run.name, 'test.wav')
  assert.equal(JSON.parse(calls.filter(c => c.path === '/v1/plans').at(-1).body).options.subtitles, true)
  assert.equal(calls.filter(c => c.path === '/v1/files').length, 2)
})

test('原件按运行号分段转发，只透传区间，出错说明原因，不带出上游内容', async t => {
  const { beer, calls, mock } = await voice(t)
  const url = beer.url + '/api/beer/managed/originals/' + runId
  mock.business = (path, init) => {
    assert.equal(path, '/v1/runs/' + runId + '/original')
    if (mock.code) return Response.json({ code: mock.code, detail: 'private' }, { status: mock.status })
    return new Response('igi', { status: 206, headers: { 'content-type': 'audio/wav', 'content-length': '3', 'content-range': 'bytes 2-4/8' } })
  }
  const part = await fetch(url, { headers: { range: 'bytes=2-4' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 2-4/8')
  assert.equal(part.headers.get('content-type'), 'audio/wav')
  assert.equal(await part.text(), 'igi')
  await (await fetch(url, { headers: { range: 'bytes=0-1,4-5' } })).text()
  assert.deepEqual(calls.filter(c => c.path.endsWith('/original')).map(c => c.headers.range), ['bytes=2-4', 'bytes=0-'])
  for (const [code, status, message] of [['ORIGINAL_MISSING', 404, /没有这份原件/], ['ARCHIVE_UNAVAILABLE', 503, /稍后/],
    ['FORBIDDEN', 403, /不是本机提交/], ['OTHER', 500, /稍后/]]) {
    Object.assign(mock, { code, status })
    const res = await fetch(url)
    const text = await res.text()
    assert.match(text, message)
    assert.doesNotMatch(text, /private/)
  }
  assert.equal((await fetch(beer.url + '/api/beer/managed/originals/..%2Fadmin')).status, 400)
})

test('录音素材写明原文件名、时长、文字来源和归档位置，归档路径不合规时不写', async t => {
  const { createHash } = await import('node:crypto')
  for (const path of ['managed-v1/' + planId + '.wav', '../../etc/passwd']) {
    const { beer, submit, mock } = await voice(t)
    accept(mock)
    const { add, pending } = mixedDeliveries(mock)
    await submit()
    const deliveryId = add('a', runId, fileId)
    const srt = '1\n00:00:00,000 --> 00:00:02,000\n甲\n\n2\n00:59:58,000 --> 01:02:03,500\n乙\n'
    const result = pending.get(deliveryId)
    result.archive = { path }
    result.artifacts.push({ id: 'c'.repeat(32), role: 'subtitles.srt', media_type: 'application/x-subrip',
      bytes: Buffer.byteLength(srt), sha256: createHash('sha256').update(srt).digest('hex') })
    const normal = mock.business
    mock.business = (url, init) => url === '/v1/artifacts/' + 'c'.repeat(32) + '/content' ? new Response(srt) : normal(url, init)
    const { targets } = (await beer.api('GET', '/managed/tasks')).body
    const { body } = await beer.api('POST', '/managed/tasks/receive', { ...targets[0], deliveryId })
    assert.equal(body.status, 'acknowledged', JSON.stringify(body))
    const note = await readFile(join(beer.vault, body.path), 'utf8')
    assert.match(note, /^类型: 录音$/m)
    assert.match(note, /^时长: "01:02:03"$/m)
    assert.match(note, /^文字来源: "本地识别"$/m)
    assert.match(note, new RegExp('^运行编号: ' + runId + '$', 'm'))
    if (path.startsWith('managed')) assert.ok(note.includes('原件归档: "NAS ' + path + '"'))
    else assert.doesNotMatch(note, /原件归档|passwd/)
  }
})

test('浏览器断开播放时上游读取也停下，不带区间的请求按完整文件返回', { timeout: 5000 }, async t => {
  const { beer, mock } = await voice(t)
  const url = beer.url + '/api/beer/managed/originals/' + runId
  const headers = { 'content-type': 'audio/wav', 'content-length': '8', 'content-range': 'bytes 0-7/8' }
  mock.business = () => new Response('original', { status: 206, headers })
  const whole = await fetch(url)
  assert.deepEqual([whole.status, whole.headers.get('content-range'), await whole.text()], [200, null, 'original'])
  const stopped = Promise.withResolvers()
  mock.business = (path, init) => {
    init.signal.addEventListener('abort', () => stopped.resolve())
    return new Response(new ReadableStream({ start: c => c.enqueue(Buffer.from('ori')) }), { status: 206, headers })
  }
  const controller = new AbortController()
  const response = await fetch(url, { headers: { range: 'bytes=0-' }, signal: controller.signal })
  await response.body.getReader().read()
  controller.abort()
  await stopped.promise
})
