import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startBeer, fakeSecrets } from './helpers/beer.js'
import { registerTools } from '../src/tools.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const path = '/settings/managed'
const identity = { home_id: 'home-01', device_id: 'd1', role: 'device', app: 'beer', targets: ['inbox'] }
// home 的 H06 静态 audio.transcribe@1 模板。
const ready = {
  id: 'audio.transcribe', major: 1, title: '录音转写', state: 'ready', offer_revision: 'r1',
  input: { kind: 'audio.file', max_bytes: 524288000 },
  options: [{ id: 'subtitles', type: 'boolean', default: false }],
  required_outputs: ['transcript.md'], optional_outputs: ['subtitles.srt'],
  data_use: [{ material: 'audio', destination: '家庭语音服务' }],
  delivery_targets: ['inbox'], approval: 'per_run',
}
const document = (operations, tag = '"one"', extra = {}) => Response.json({
  document: 'app.catalog', protocol: 1, home_id: 'home-01', refresh_after_seconds: 30, operations, ...extra,
}, { headers: { etag: tag, 'cache-control': 'private, no-cache' } })

async function setup(t, config) {
  const calls = []
  let time = Date.UTC(2026, 1, 1)
  const mock = { catalog: () => document([ready]), identity: () => Response.json(identity) }
  const beer = await startBeer(t, { secrets: fakeSecrets(), now: () => new Date(time), config, fetch: async (url, init) => {
    calls.push({ url, method: init.method, headers: new Headers(init.headers), redirect: init.redirect })
    if (url === base + '/v1/identity') return mock.identity()
    if (url === base + '/v1/capabilities') return mock.catalog()
    const { status, body } = exchanges[{
      '/v1/pairings': 'start', '/v1/pairings/p1/exchange': 'claim',
    }[url.slice(base.length)]].response
    return Response.json(body, { status })
  } })
  const pair = async () => {
    const { body } = await beer.api('POST', path + '/start', { base })
    time += 5000
    const result = await beer.api('POST', path + '/poll', body)
    assert.equal(result.body.state, 'paired')
    return result.body
  }
  const refresh = async () => (await beer.api('POST', path + '/catalog', {})).body
  return { beer, calls, mock, pair, refresh, advance: seconds => { time += seconds * 1000 } }
}

test('未配对不访问任何服务，配对后按设备身份刷新，首页读取同一快照，旧 Home 仍未启用', async t => {
  const { beer, calls, pair, refresh } = await setup(t)
  assert.equal((await refresh()).state, 'unset')
  assert.equal(calls.length, 0)
  await pair()
  const result = await refresh()
  assert.equal(result.state, 'current')
  assert.equal(result.transcription.state, 'ready')
  assert.deepEqual(result.transcription.targets, ['inbox'])
  assert.equal(result.transcription.maxBytes, 524288000)
  assert.equal(result.refreshAfter, 30)
  const last = calls.at(-1)
  assert.equal(last.url, base + '/v1/capabilities')
  assert.equal(last.method, 'GET')
  assert.equal(last.headers.get('authorization'), 'Bearer session-1')
  assert.equal(last.redirect, 'error')
  assert.deepEqual((await beer.api('GET', '/home')).body.catalog, result)
  assert.equal((await beer.api('GET', '/capabilities')).body.home, undefined)
  assert.equal(calls.at(-1), last)
  assert.doesNotMatch(JSON.stringify(result), /session-1/)
})

const name = 'beer_transcribe_options'
function host(t, beer) {
  const tools = new Map()
  registerTools({
    tools: { register(tool) {
      assert.ok(!tools.has(tool.name))
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } },
    workingDirectory: { get: () => beer.vault, host: () => undefined },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    effect: start => t.after(start()),
    on: () => {},
  }, beer.context)
  return { tools, execute: tool => tool.execute({}, { agent: { session: {} } }) }
}

test('开通后注册只读转写入口，暂停时拒绝旧引用，本地工具可用且旧工具不再注册', async t => {
  const { beer, mock, pair, refresh, calls } = await setup(t, { homeApiBase: 'https://legacy.example' })
  const { tools, execute } = host(t, beer)
  const local = tools.get('beer_save_material')
  assert.equal(tools.has('beer_transcribe_submit'), false)
  await pair()
  mock.catalog = () => document([])
  assert.equal((await refresh()).transcription.state, 'unauthorized')
  assert.equal(tools.has(name), false)
  mock.catalog = () => document([ready], '"on"')
  await refresh()
  const tool = tools.get(name)
  assert.ok(tool)
  assert.match((await execute(tool)).text, /inbox/)
  mock.catalog = () => document([{ id: ready.id, major: 1, title: ready.title, state: 'unavailable',
    reason: 'paused', offer_revision: 'r2' }], '"paused"')
  assert.deepEqual((await refresh()).transcription, { state: 'unavailable', reason: 'paused' })
  assert.equal(tools.has(name), false)
  await assert.rejects(execute(tool), /已停用/)
  assert.equal(tools.get('beer_save_material'), local)
  assert.equal(tools.get('beer_transcribe_submit'), undefined)
  assert.ok(calls.every(req => req.url.startsWith(base + '/v1/')))
})

test('同一授权的条件请求只读变更，304 和无关变更不注册新工具，改变授权版本则旧引用失效', async t => {
  const { beer, mock, pair, refresh, calls, advance } = await setup(t)
  const { tools, execute } = host(t, beer)
  await pair()
  await refresh()
  const tool = tools.get(name)
  mock.catalog = () => new Response(null, { status: 304, headers: { etag: '"one"', 'cache-control': 'private, no-cache' } })
  assert.equal((await refresh()).transcription.state, 'ready')
  assert.equal(calls.at(-1).headers.get('if-none-match'), '"one"')
  assert.equal(calls.at(-1).headers.get('authorization'), 'Bearer session-1')
  assert.equal(tools.get(name), tool)
  mock.catalog = () => document([ready, { id: 'future', major: 10, state: 'ready', offer_revision: 'r2' }], '"two"')
  await refresh()
  assert.equal(tools.get(name), tool)
  mock.catalog = () => document([{ ...ready, offer_revision: 'r3' }], '"three"')
  await assert.rejects(execute(tool), /已停用/)
  assert.equal(calls.at(-1).headers.get('if-none-match'), '"two"')
  assert.ok(tools.get(name))
  assert.notEqual(tools.get(name), tool)
})

test('授权被撤销后反复刷新和重启均显示未授权，不再发送凭证', async t => {
  for (const status of [401, 403]) {
    const { beer, mock, calls, pair, refresh } = await setup(t)
    const link = await pair()
    await refresh()
    mock.identity = () => new Response(null, { status })
    assert.deepEqual(await refresh(), { state: 'unauthorized' })
    const count = calls.length
    assert.deepEqual(await refresh(), { state: 'unauthorized' })
    const restarted = await beer.restart()
    assert.equal((await restarted.api('POST', path + '/check', link)).status, 401)
    assert.equal(calls.length, count)
  }
})

test('拒绝错误目录与未知转写契约，不展示远端指令、不向未获准目标授权', async t => {
  const { beer, mock, refresh, pair } = await setup(t)
  const { tools } = host(t, beer)
  await pair()
  for (const invalid of [
    () => document([ready], '"other"', { home_id: 'other' }),
    () => document([ready], '"other"', { protocol: 2 }),
    () => document([ready, ready]),
    () => document([ready, null]),
    () => document([ready], '"other"', { document: 'node.manifest' }),
    () => new Response(null, { status: 304, headers: { etag: '"other"' } }),
  ]) {
    mock.catalog = invalid
    assert.equal((await refresh()).state, 'invalid')
    assert.equal(tools.has(name), false)
  }
  for (const patch of [{ major: 2 }, { approval: 'auto' }, { options: [{ id: 'script' }] },
    { required_outputs: ['script.js'] }, { optional_outputs: ['script.js'] }, { input: { kind: 'url' } },
    { delivery_targets: ['other'] }, { offer_revision: '' }, { data_use: [{ material: 'audio', destination: 'other' }] },
    { state: 'weird' }]) {
    mock.catalog = () => document([{ ...ready, ...patch, title: 'hostile' }])
    const result = await refresh()
    assert.equal(result.transcription.state, 'unsupported')
    assert.doesNotMatch(JSON.stringify(result), /hostile|script\.js/)
    assert.equal(tools.has(name), false)
  }
})

test('断网和拒绝分开显示，撤权、换目标和断开均清除缓存，再配对不能沿用旧工具', async t => {
  const { beer, calls, mock, pair, refresh } = await setup(t)
  const { tools, execute } = host(t, beer)
  const link = await pair()
  await refresh()
  const first = tools.get(name)
  mock.catalog = () => { throw new Error('private') }
  assert.equal((await refresh()).state, 'unknown')
  assert.equal(tools.has(name), false)
  mock.catalog = () => document([ready])
  await refresh()
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  await assert.rejects(execute(first), /已停用/)
  mock.identity = () => Response.json({ ...identity, targets: [] })
  mock.catalog = () => document([])
  assert.equal((await refresh()).transcription.state, 'unauthorized')
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  assert.equal(tools.has(name), false)
  mock.identity = () => Response.json(identity)
  for (const status of [403, 401]) {
    mock.catalog = () => document([ready])
    await refresh()
    mock.catalog = () => new Response(null, { status })
    assert.equal((await refresh()).state, 'unauthorized')
    assert.equal(tools.has(name), false)
  }
  mock.catalog = () => document([ready])
  await refresh()
  const old = tools.get(name)
  assert.equal((await beer.api('POST', path + '/forget', link)).status, 200)
  assert.equal(tools.has(name), false)
  assert.equal((await beer.api('GET', '/home')).body.catalog.state, 'unset')
  await pair()
  await refresh()
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  await assert.rejects(execute(old), /已停用/)
  mock.identity = () => new Response(null, { status: 401 })
  assert.equal((await beer.api('POST', path + '/check', link)).status, 401)
  assert.equal(tools.has(name), false)
  assert.equal((await refresh()).state, 'unauthorized')
})

test('多面板合并在途刷新，首页不等网络，单项权限改变后旧工具不能用', { timeout: 3000 }, async t => {
  const { beer, mock, refresh, pair, calls } = await setup(t)
  const { tools, execute } = host(t, beer)
  await pair()
  await refresh()
  const old = tools.get(name)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  mock.catalog = () => { started.resolve(); return gate.promise }
  const first = refresh()
  await started.promise
  const second = beer.context.services.catalog.refresh()
  try {
    const page = await beer.api('GET', '/home')
    assert.equal(page.status, 200)
    assert.equal(page.body.catalog.transcription.state, 'ready')
  } finally {
    gate.resolve(document([{ ...ready, input: { ...ready.input, max_bytes: 2000 } }], '"new"'))
  }
  assert.deepEqual(await first, await second)
  assert.equal(calls.filter(r => r.url.endsWith('/capabilities')).length, 2)
  await assert.rejects(execute(old), /已停用/)
})

test('生产目录和 S03 样例一样拒绝无私有缓存约束、缺版本或非 JSON 的响应', async t => {
  const { beer, pair, refresh, mock } = await setup(t)
  const { tools } = host(t, beer)
  await pair()
  for (const header of ['etag', 'cache-control']) {
    mock.catalog = () => {
      const response = document([ready])
      response.headers.delete(header)
      return response
    }
    assert.equal((await refresh()).state, 'invalid')
    assert.equal(tools.has(name), false)
  }
  mock.catalog = () => new Response('<html>')
  assert.equal((await refresh()).state, 'invalid')
  mock.catalog = () => document([{ ...ready, title: undefined }])
  assert.equal((await refresh()).transcription.state, 'unsupported')
  assert.equal(tools.has(name), false)
})

test('重启后无需先打开面板，DSH 在后台重新发现转写，未配对则始终不探测', async t => {
  const { beer, calls, pair } = await setup(t)
  await pair()
  const restarted = await beer.restart()
  const { tools } = host(t, restarted)
  assert.equal(tools.has(name), false)
  await t.waitFor(() => assert.ok(tools.has(name)), { interval: 5, timeout: 500 })
  assert.equal(calls.at(-1).url, base + '/v1/capabilities')
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  const unpaired = await setup(t)
  host(t, unpaired.beer)
  await unpaired.beer.api('GET', '/home')
  assert.equal(unpaired.calls.length, 0)
})

test('同一身份的目录损坏后只保留已知转写名称，停用旧引用并要求完整重读', async t => {
  const { beer, mock, calls, pair, refresh } = await setup(t)
  const { tools, execute } = host(t, beer)
  const link = await pair()
  await refresh()
  const old = tools.get(name)
  assert.ok(old)
  const unavailable = { state: 'invalid', transcription: { state: 'invalid' } }
  mock.catalog = () => document([ready, ready])
  assert.deepEqual(await refresh(), unavailable)
  assert.equal(tools.has(name), false)
  await assert.rejects(execute(old), /已停用/)
  mock.catalog = () => new Response('<html>')
  assert.deepEqual(await refresh(), unavailable)
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  assert.deepEqual((await beer.api('GET', '/home')).body.catalog, unavailable)
  mock.catalog = () => document([ready])
  assert.equal((await refresh()).transcription.state, 'ready')
  assert.equal(calls.at(-1).headers.has('if-none-match'), false)
  assert.notEqual(tools.get(name), old)
  mock.identity = () => Response.json({ ...identity, targets: ['other'] })
  mock.catalog = () => document([ready, ready])
  assert.deepEqual(await refresh(), { state: 'invalid' })

  mock.identity = () => Response.json(identity)
  mock.catalog = () => document([ready])
  await refresh()
  assert.equal((await beer.api('POST', path + '/forget', link)).status, 200)
  await pair()
  mock.catalog = () => new Response('<html>')
  assert.deepEqual(await refresh(), { state: 'invalid' })
})

test('会议与单独转写分别授权，未知型号、角色和版本不能启动会议或影响转写', async t => {
  const { pair, mock, refresh, beer } = await setup(t)
  await pair()
  const meeting = { ...ready, id: 'meeting.minutes', title: '会议纪要', required_outputs: ['transcript.md', 'summary.md'],
    data_use: [...ready.data_use, { material: 'transcript.md', destination: 'OpenCode Go / Org/A:3.0_v1' }] }
  mock.catalog = () => document([meeting])
  const result = await refresh()
  assert.equal(result.minutes.state, 'ready')
  assert.equal(result.transcription.state, 'unauthorized')
  const offer = beer.context.services.catalog.get('minutes')
  assert.equal(offer.id, 'meeting.minutes')
  mock.catalog = () => document([ready, meeting], '"new"')
  await refresh()
  assert.equal(beer.context.services.catalog.minutes, offer)
  for (const bad of [{ major: 2 }, { required_outputs: ['transcript.md'] }, { optional_outputs: ['code.js'] },
    ...['sk-example', 'a.example.org', 'foo:123', 'bad<script>', '127.0.0.1'].map(model => ({
      data_use: [...ready.data_use, { material: 'transcript.md', destination: 'OpenCode Go / ' + model }],
    }))]) {
    mock.catalog = () => document([ready, { ...meeting, ...bad }])
    const view = await refresh()
    assert.equal(view.minutes.state, 'unsupported')
    assert.equal(view.transcription.state, 'ready')
    assert.equal(beer.context.services.catalog.minutes, undefined)
  }
})
