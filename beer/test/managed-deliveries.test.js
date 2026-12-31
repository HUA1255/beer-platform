import { createHash } from 'node:crypto'
import test from 'node:test'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { fakeSecrets, listFiles, makeTempDir, startBeer } from './helpers/beer.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const row = { run_id: '1'.repeat(32), delivery_id: '2'.repeat(32), manifest_version: 1, target: 'work', status: 'pending' }
const fileId = '3'.repeat(32)
const original = { id: '4'.repeat(32), role: 'original', media_type: 'application/octet-stream', bytes: 8,
  sha256: '0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5' }
const ack = { delivery_id: row.delivery_id, target: row.target, manifest_version: 1 }

async function setup(t, options = {}) {
  const mock = {
    writers: [], rows: [row], calls: [], acks: [], data: { [original.id]: 'original' },
    identity: { home_id: 'home-01', device_id: 'd1', role: 'device', app: 'beer', targets: ['work'] },
    result: { ...ack, run_id: row.run_id, expires_at: '2030-01-08T00:00:00Z',
      artifacts: [{ ...original }], missing: [], source: { kind: 'file', file_id: fileId } },
  }
  const credentials = {}
  let time = Date.UTC(2030, 0, 2)
  const beer = await startBeer(t, { ...options, secrets: options.secrets ?? fakeSecrets(credentials, options.config), now: () => new Date(time), fetch: async (url, init) => {
    assert.ok(url.startsWith(base))
    if (mock.offline) throw Error('offline')
    const path = url.slice(base.length)
    if (path === '/v1/identity') return Response.json(mock.identity, { status: mock.identityStatus ?? 200 })
    const example = exchanges[{ '/v1/pairings': 'start', '/v1/pairings/p1/exchange': 'claim' }[path]]?.response
    if (example) return Response.json(example.body, { status: example.status })
    mock.calls.push(path)
    if (mock.reject === path) return new Response(null, { status: mock.status })
    if (path === '/v1/deliveries/writer') {
      const { action, grant_id, target } = JSON.parse(init.body)
      mock.writers.push({ action, grant_id, target })
      if (mock.writer) return mock.writer(action, grant_id, target)
      return Response.json({ state: action === 'release' ? 'released' : 'active', grant_id, target })
    }
    if (path === '/v1/capabilities') return Response.json({
      document: 'app.catalog', protocol: 1, home_id: 'home-01', refresh_after_seconds: 30, operations: [],
    }, { headers: { etag: '"one"', 'cache-control': 'private, no-cache' } })
    if (path.startsWith('/v1/deliveries?target=')) return Response.json({ deliveries: mock.perTarget?.[new URL(url).searchParams.get('target')] ?? mock.rows })
    if (path === '/v1/deliveries/' + mock.result.delivery_id + '/result') return Response.json(mock.result)
    if (path === '/v1/deliveries/' + mock.result.delivery_id + '/ack') {
      assert.equal(init.method, 'POST')
      const sent = JSON.parse(init.body)
      mock.acks.push(sent)
      if (mock.ack) return mock.ack()
      return Response.json({ ...sent, receipt_id: '5'.repeat(32) })
    }
    if (path.startsWith('/v1/artifacts/')) {
      await mock.beforeDownload?.()
      const bytes = mock.data[path.split('/')[3]]
      return new Response(new ReadableStream({
        async pull(controller) {
          await mock.duringDownload?.()
          controller.enqueue(Buffer.from(bytes))
          controller.close()
        },
      }))
    }
    throw new Error(path)
  } })
  const { body } = await beer.api('POST', '/settings/managed/start', { base })
  time += 5000
  const result = await beer.api('POST', '/settings/managed/poll', body)
  assert.equal(result.body.state, 'paired')
  return { beer, mock, credentials, service: beer.context.services.deliveries }
}

test('列表只读，不取得写库权限或领取附件，未授权目标不发请求', async t => {
  const { beer, mock, service } = await setup(t)
  const { deliveries, scope } = await service.list('work')
  assert.deepEqual(deliveries, [row])
  assert.ok(scope)
  await assert.rejects(service.list('other'))
  assert.deepEqual(mock.calls, ['/v1/deliveries?target=work'])
  assert.deepEqual(await readdir(beer.vault), [])
  const unset = await setup(t, { vault: false })
  assert.equal((await unset.service.list('work')).scope, null)
})

test('原样投递保存可打开素材和原始字节，只向对应交付发送最小回执', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  const received = await service.receive(scope, row)
  assert.equal(received.status, 'acknowledged')
  const { body } = await beer.api('GET', '/materials')
  assert.deepEqual(body.entries.map(e => e.path), [received.path])
  assert.equal(await readFile(join(beer.vault, dirname(received.path), 'original.bin'), 'utf8'), 'original')
  assert.deepEqual(mock.acks, [ack])
  assert.deepEqual(mock.calls, ['/v1/deliveries?target=work', '/v1/deliveries/' + row.delivery_id + '/result',
    '/v1/artifacts/' + original.id + '/content', '/v1/deliveries/' + row.delivery_id + '/ack'])
})

test('拒绝串单、无来源、未知角色、非法大小的清单，无下载无回执', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  const result = mock.result
  for (const patch of [{ run_id: fileId }, { manifest_version: 2 }, { target: 'other' }, { source: {} },
    { source: { kind: 'file', file_id: row.run_id } }, { missing: ['original'] },
    { artifacts: [original, original] }, { artifacts: [{ ...original, role: '../index.md' }] },
    { artifacts: [{ ...original, bytes: 1e12 }] }]) {
    mock.result = { ...result, ...patch }
    await assert.rejects(service.receive(scope, row, { fileId }))
  }
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.ok(!mock.calls.some(p => p.endsWith('/content')))
  assert.deepEqual(mock.acks, [])
})

test('超长、截断、同长度替换均不发布暂存目录或确认', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  for (const text of ['original!', 'origin', 'ORIGINAL']) {
    mock.data[original.id] = text
    await assert.rejects(service.receive(scope, row))
    assert.deepEqual(await listFiles(beer.vault), [])
  }
  assert.deepEqual(mock.acks, [])
})

for (const subtitles of ['present', 'missing', 'unrequested']) {
  test('托管转写按角色落盘，字幕 ' + subtitles, async t => {
    const { beer, mock, service } = await setup(t)
    const { scope } = await service.list('work')
    const text = { id: '6'.repeat(32), role: 'transcript.md', media_type: 'text/markdown', bytes: 10,
      sha256: '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' }
    mock.result.source.kind = 'audio.file'
    mock.result.artifacts = [text]
    mock.data[text.id] = 'transcript'
    if (subtitles === 'present') mock.result.artifacts.push({ ...original, role: 'subtitles.srt', media_type: 'application/x-subrip' })
    if (subtitles === 'missing') mock.result.missing = ['subtitles.srt']
    const result = await service.receive(scope, row, { fileId })
    const dir = join(beer.vault, dirname(result.path))
    assert.equal(await readFile(join(dir, 'transcript.md'), 'utf8'), 'transcript')
    assert.deepEqual(result.missing, mock.result.missing)
    assert.equal((await readdir(dir)).includes('subtitles.srt'), subtitles === 'present')
    assert.deepEqual(mock.acks, [ack])
  })
}

test('回执丢失后改名和手改，重启只补回执，重复领取不重复写入或确认', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  mock.ack = () => { throw new Error('lost response') }
  const first = await service.receive(scope, row)
  assert.equal(first.status, 'pending_ack')
  const dir = join(beer.vault, '内容库/素材/改名')
  await rename(join(beer.vault, dirname(first.path)), dir)
  await writeFile(join(dir, 'index.md'), '用户改写')
  const next = (await beer.restart()).context.services.deliveries
  mock.ack = null
  mock.rows = [{ ...row, status: 'acknowledged' }]
  const { deliveries } = await next.list('work')
  assert.equal(deliveries[0].local.status, 'pending_ack')
  const saved = await next.receive(scope, deliveries[0])
  assert.equal(saved.status, 'acknowledged')
  assert.equal(saved.path, '内容库/素材/改名/index.md')
  assert.deepEqual(await next.receive(scope, row), saved)
  assert.equal(await readFile(join(beer.vault, saved.path), 'utf8'), '用户改写')
  assert.equal(mock.calls.filter(p => p.endsWith('/content')).length, 1)
  assert.equal(mock.calls.filter(p => p.endsWith('/result')).length, 1)
  assert.deepEqual(mock.acks, [ack, ack])
})

for (const action of ['换库又切回', '撤销目标', '取消']) {
  test('下载中途' + action + '，中止发布和回执', async t => {
    const { beer, mock, service } = await setup(t, { config: { homeApiBase: 'https://legacy.example' } })
    const other = await makeTempDir(t, 'beer-other-')
    const { scope } = await service.list('work')
    const controller = new AbortController()
    mock.beforeDownload = async () => {
      if (action === '换库又切回') {
        await beer.api('PUT', '/vault', { path: other })
        await beer.api('PUT', '/vault', { path: beer.vault })
      }
      if (action === '撤销目标') mock.identity.targets = []
      if (action === '取消') controller.abort()
    }
    await assert.rejects(service.receive(scope, row, { signal: controller.signal }))
    assert.deepEqual(await listFiles(beer.vault), [])
    assert.deepEqual(await listFiles(other), [])
    assert.deepEqual(mock.acks, [])
  })
}

test('同库并发领取，只有一方下载和发布，另一方可重试核对', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  mock.beforeDownload = async () => {
    mock.beforeDownload = undefined
    entered.resolve()
    await resume.promise
  }
  const first = service.receive(scope, row)
  await entered.promise
  const concurrent = service.receive(scope, row)
  resume.resolve()
  const results = await Promise.allSettled([first, concurrent])
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(mock.calls.filter(p => p.endsWith('/content')).length, 1)
  assert.equal((await listFiles(beer.vault)).filter(p => p.endsWith('/index.md')).length, 1)
  assert.deepEqual(mock.acks, [ack])
})

for (const point of ['发布后', '确认中']) {
  test(point + '进程退出，恢复只补回执，编辑保留', { timeout: 5000 }, async t => {
    const { beer, mock, service, credentials } = await setup(t)
    const { scope } = await service.list('work')
    const worker = fork(new URL('helpers/managed-import.js', import.meta.url))
    t.after(() => { if (worker.exitCode == null) worker.kill() })
    const exit = once(worker, 'exit')
    worker.send({ root: beer.dataDir, credentials, mock, scope, row, point })
    assert.equal((await exit)[0], 70)
    const index = (await listFiles(beer.vault)).find(p => p.endsWith('/index.md'))
    await writeFile(join(beer.vault, index), '保留这行')
    assert.equal((await service.receive(scope, row)).path, index)
    assert.equal(mock.calls.filter(p => p.endsWith('/content')).length, 0)
    assert.equal(await readFile(join(beer.vault, index), 'utf8'), '保留这行')
    assert.deepEqual(mock.acks, [ack])
  })
}

test('回执目标不符仍保留待确认记录，附件被替换后阻止重发', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  mock.ack = () => Response.json({ ...ack, target: 'other', receipt_id: '5'.repeat(32) })
  await assert.rejects(service.receive(scope, row))
  const [{ local }] = (await service.list('work')).deliveries
  assert.equal(local.status, 'pending_ack')
  const originalFile = join(beer.vault, dirname(local.path), 'original.bin')
  await writeFile(originalFile, 'ORIGINAL')
  mock.ack = null
  await assert.rejects(service.receive(scope, row))
  assert.deepEqual(mock.acks, [ack])
  assert.equal(await readFile(originalFile, 'utf8'), 'ORIGINAL')
})

test('同一运行获准再交付，只复用核验通过的条目并单独确认', async t => {
  const { beer, mock, service } = await setup(t)
  mock.identity.targets = ['work', 'archive']
  const { scope } = await service.list('work')
  const first = await service.receive(scope, row)
  const second = { ...row, delivery_id: '8'.repeat(32), target: 'archive' }
  mock.rows = [second]
  mock.result.target = second.target
  mock.result.delivery_id = second.delivery_id
  mock.result.artifacts[0].id = '9'.repeat(32)
  const archive = await service.list('archive')
  await assert.rejects(service.receive(scope, second))
  assert.equal((await service.receive(archive.scope, second)).path, first.path)
  assert.equal(mock.calls.filter(p => p.endsWith('/content')).length, 1)
  assert.deepEqual(mock.acks, [ack, { ...ack, target: second.target, delivery_id: second.delivery_id }])
  assert.equal((await listFiles(beer.vault)).filter(p => p.endsWith('/index.md')).length, 1)
})

test('旧范围、跨库和未绑定调用均不启动下载', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(null, row))
  await assert.rejects(service.receive(scope, { ...row, target: 'other' }))
  const other = await makeTempDir(t, 'beer-other-')
  await beer.api('PUT', '/vault', { path: other })
  await assert.rejects(service.receive(scope, row))
  assert.deepEqual(mock.calls, ['/v1/deliveries?target=work'])
  assert.deepEqual(await readdir(other), [])
})

test('本地转写来源不能降级为同编号的原件交付', async t => {
  const { mock, service } = await setup(t)
  const { scope } = await service.list('work')
  await assert.rejects(service.receive(scope, row, { fileId, kind: 'audio.file' }))
  assert.ok(!mock.calls.some(p => p.endsWith('/content')))
  assert.deepEqual(mock.acks, [])
})

test('新增另一个目标后旧授权失效，重新确认可给原目标补回执', async t => {
  const { mock, service } = await setup(t)
  const { scope } = await service.list('work')
  mock.ack = () => { throw new Error('lost response') }
  await service.receive(scope, row)
  mock.identity.targets.push('archive')
  mock.ack = null
  await assert.rejects(service.receive(scope, row))
  const { scope: renewed, deliveries } = await service.list('work')
  assert.equal(deliveries[0].local.status, 'pending_ack')
  assert.equal((await service.receive(renewed, row)).status, 'acknowledged')
  assert.deepEqual(mock.acks, [ack, ack])
})

const history = async beer => (await beer.api('GET', '/managed/tasks')).body
test('任务中心不依赖转写目录，未启用自动领取时只列举获准的交付，手动领取后可打开', async t => {
  const { beer, mock } = await setup(t)
  const tasks = await history(beer)
  assert.equal(tasks.rows?.[0].deliveryId, row.delivery_id)
  assert.equal(tasks.rows[0].runId, row.run_id)
  assert.equal(tasks.rows[0].delivery, 'pending')
  assert.deepEqual(mock.calls, ['/v1/deliveries?target=work'])
  assert.deepEqual(await readdir(beer.vault), [])
  const [{ target, scope }] = tasks.targets
  const payload = { target, scope, deliveryId: row.delivery_id }
  const receive = body => beer.api('POST', '/managed/tasks/receive', body)
  assert.equal((await receive({ ...payload, scope: 'bad' })).status, 409)
  assert.equal((await receive({ ...payload, deliveryId: fileId })).status, 409)
  const { body } = await receive(payload)
  assert.equal(body.status, 'acknowledged')
  assert.deepEqual(mock.acks, [ack])
  assert.equal((await history(beer)).rows[0].local.path, body.path)
  assert.equal((await beer.api('GET', '/materials')).body.entries[0].path, body.path)
})

const automate = (beer, input) => beer.api('PUT', '/managed/tasks/automatic', input)
test('按目标授权自动领取，重启后补回执且保留手改，停用后重启不访问 Home', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  const enable = { ...target, enabled: true }
  assert.equal((await automate(beer, { ...enable, scope: 'bad' })).status, 409)
  assert.equal((await automate(beer, { ...enable })).status, 200)
  mock.ack = () => { throw new Error('丢确认') }
  const first = await beer.restart()
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const tick = async context => {
    const { ready, stop } = startManagedReceiving(context)
    await ready
    await stop()
  }
  await tick(first.context)
  const tasks = await history(first)
  assert.equal(tasks.automatic, row.target)
  assert.equal(tasks.rows[0].local.status, 'pending_ack')
  const path = join(beer.vault, tasks.rows[0].local.path)
  await writeFile(path, '保留手改')
  mock.ack = null
  mock.rows = [{ ...row, status: 'acknowledged' }]
  const next = await first.restart()
  await tick(next.context)
  assert.deepEqual(mock.acks, [ack, ack])
  assert.equal(await readFile(path, 'utf8'), '保留手改')
  assert.equal(mock.calls.filter(p => p.endsWith('/content')).length, 1)
  assert.equal((await automate(next, { enabled: false })).status, 200)
  mock.calls = []
  await tick((await next.restart()).context)
  assert.deepEqual(mock.calls, [])
})

test('旧自动取回不能再启用，跨窗口停用能拦截下载中的写入', async t => {
  const config = { homeApiBase: 'https://legacy.example' }
  const { beer, mock } = await setup(t, { config })
  const other = await startBeer(t, { config, dataDir: beer.dataDir, vault: false })
  const legacy = enabled => other.api('PUT', '/settings/services/autoSyncRecordings', { enabled })
  const input = { ...(await history(beer)).targets[0], enabled: true }
  assert.equal((await legacy(true)).status, 404)
  assert.equal((await automate(beer, input)).status, 200)
  assert.equal((await legacy(true)).status, 404)
  mock.duringDownload = () => automate(other, { enabled: false })
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  await ready
  await stop()
  assert.ok(mock.calls.some(path => path.endsWith('/content')))
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(mock.acks, [])
  assert.equal((await legacy(true)).status, 404)
})

test('断网仍能停用，重选原库、目标范围变更后恢复或重新配对均须重新授权', async t => {
  const { beer, mock } = await setup(t)
  const automatic = async () => {
    const [target] = (await history(beer)).targets
    assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
  }
  await automatic()
  mock.offline = true
  const unavailable = await history(beer)
  assert.equal(unavailable.automatic, 'work')
  assert.match(unavailable.warning, /核验/)
  assert.deepEqual(unavailable.targets, [])
  assert.equal((await automate(beer, { enabled: false })).status, 200)
  mock.offline = false
  await automatic()
  await beer.api('PUT', '/vault', { path: beer.vault })
  assert.equal((await history(beer)).automatic, undefined)
  await automatic()
  mock.identity.targets = []
  assert.equal((await history(beer)).automatic, undefined)
  mock.identity.targets = ['work']
  assert.equal((await history(beer)).automatic, undefined)
  await automatic()
  const { managed } = (await beer.api('GET', '/settings')).body
  await beer.api('POST', '/settings/managed/forget', managed)
  const second = await setup(t, { dataDir: beer.dataDir, vault: false })
  assert.equal((await history(second.beer)).automatic, undefined)
  assert.deepEqual(mock.acks, [])
})

test('另行交付独立展示，有多个目标时等用户选，打开后马上执行，只检查一个目标', { timeout: 3000 }, async t => {
  const { beer, mock } = await setup(t)
  mock.identity.targets.push('archive')
  const extra = { ...row, delivery_id: '7'.repeat(32), target: 'archive' }
  mock.perTarget = { work: [row], archive: [extra] }
  const { rows, targets } = await history(beer)
  assert.deepEqual(rows.map(r => r.deliveryId).sort(), [row.delivery_id, extra.delivery_id])
  const work = targets.find(r => r.target === 'work')
  const archive = targets.find(r => r.target === 'archive')
  assert.equal((await beer.api('POST', '/managed/tasks/receive', { ...work, deliveryId: extra.delivery_id })).status, 409)
  assert.equal((await automate(beer, { ...work, scope: archive.scope, enabled: true })).status, 409)
  const acknowledged = Promise.withResolvers()
  mock.ack = () => {
    acknowledged.resolve()
    return Response.json({ ...ack, receipt_id: '5'.repeat(32) })
  }
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  t.after(stop)
  await ready
  assert.equal((await history(beer)).automatic, undefined)
  mock.calls = []
  assert.equal((await automate(beer, { ...work, enabled: true })).status, 200)
  await acknowledged.promise
  await stop()
  assert.deepEqual(mock.acks, [ack])
  assert.ok(!mock.calls.some(p => p.includes('archive')))
})

test('设备身份失效立即撤销自动领取授权，不发送确认', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  await automate(beer, { ...target, enabled: true })
  mock.identity = { ...mock.identity, home_id: 'other' }
  const result = await history(beer)
  assert.match(result.warning, /身份/)
  assert.equal(result.automatic, undefined)
  assert.deepEqual(mock.acks, [])
})

for (const path of ['/v1/capabilities', '/v1/deliveries?target=work']) {
  test(path + ' 返回 401 即撤回本代授权，恢复和重启也不自动接管', async t => {
    const { beer, mock } = await setup(t)
    const [target] = (await history(beer)).targets
    assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
    mock.reject = path
    mock.status = 403
    const refresh = () => path.endsWith('capabilities') ? beer.context.services.catalog.refresh() : history(beer)
    await refresh()
    assert.equal((await history(beer)).automatic, 'work')
    if (path.includes('deliveries')) assert.equal(beer.context.services.catalog.canQueryTranscriptions, true)
    mock.status = 401
    await refresh()
    mock.reject = null
    await refresh()
    assert.equal((await history(await beer.restart())).automatic, undefined)
  })
}

async function sweep(beer) {
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  await ready
  await stop()
}

test('旧版或另一台已接管的 Home 只允许手动领取', async t => {
  let { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  for (const status of [404, 409]) {
    mock.writer = () => new Response(null, { status })
    assert.equal((await automate(beer, { ...target, enabled: true })).status, 409)
    beer = await beer.restart()
    await sweep(beer)
    assert.equal((await history(beer)).automatic, undefined)
    assert.equal((await history(beer)).releasePending, undefined)
    assert.deepEqual(mock.acks, [])
  }
  assert.equal((await beer.api('POST', '/managed/tasks/receive',
    { ...target, deliveryId: row.delivery_id })).body.status, 'acknowledged')
})

test('重启只复核原授权，下载后丢失资格不发布，停用释放原编号', async t => {
  const { beer, mock } = await setup(t)
  const input = { ...(await history(beer)).targets[0], enabled: true }
  assert.equal((await automate(beer, input)).status, 200)
  const first = mock.writers[0]
  assert.equal(first.action, 'acquire')
  assert.match(first.grant_id, /^[0-9a-f]{32}$/)
  const next = await beer.restart()
  mock.beforeDownload = () => {
    mock.writer = () => new Response(null, { status: 409 })
  }
  await sweep(next)
  assert.deepEqual(mock.writers.slice(0, 3).map(r => r.action), ['acquire', 'check', 'check'])
  assert.ok(mock.writers.every(item => item.grant_id === first.grant_id))
  assert.equal((await history(next)).automatic, undefined)
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(mock.acks, [])
  mock.writer = null
  assert.equal((await automate(next, input)).status, 200)
  const second = mock.writers.at(-1)
  assert.equal(second.action, 'acquire')
  assert.notEqual(second.grant_id, first.grant_id)
  assert.equal((await automate(next, { enabled: false })).status, 200)
  assert.deepEqual(mock.writers.at(-1), { ...second, action: 'release' })
})

test('待补回执的原件被改写时只搁置这一条，不再确认且保留本地版本', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
  mock.ack = () => { throw Error('lost') }
  await sweep(beer)
  const { local } = (await history(beer)).rows[0]
  const file = join(beer.vault, dirname(local.path), 'original.bin')
  await writeFile(file, 'modified')
  mock.ack = null
  await sweep(beer)
  const next = await beer.restart()
  await sweep(next)
  const tasks = await history(next)
  assert.equal(tasks.automatic, 'work')
  assert.equal(tasks.warning, undefined)
  assert.equal(tasks.rows[0].local.status, 'pending_ack')
  assert.equal(await readFile(file, 'utf8'), 'modified')
  assert.deepEqual(mock.acks, [ack])
})

test('离线停用后能在重启时单独重试释放，无须重新批准写入', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
  mock.offline = true
  assert.equal((await automate(beer, { enabled: false })).status, 200)
  const next = await beer.restart()
  mock.offline = false
  const stopped = await history(next)
  assert.equal(stopped.automatic, undefined)
  assert.equal(stopped.releasePending, 'work')
  assert.equal((await automate(next, { enabled: false })).status, 200)
  assert.equal((await history(next)).releasePending, undefined)
  assert.deepEqual(mock.writers.map(item => item.action), ['acquire', 'release'])
  assert.deepEqual(mock.acks, [])
})

test('申请响应丢失时先释放原编号，重启后换新编号自动打开', async t => {
  const { beer, mock } = await setup(t)
  const input = { ...(await history(beer)).targets[0], enabled: true }
  mock.writer = () => { throw Error('lost') }
  assert.equal((await automate(beer, input)).status, 502)
  const next = await beer.restart()
  mock.writer = null
  await sweep(next)
  assert.equal((await history(next)).automatic, 'work')
  assert.deepEqual(mock.acks, [ack])
  const original = mock.writers[0]
  const at = mock.writers.findLastIndex(item => item.action === 'acquire')
  const [retry, current] = mock.writers.slice(at - 1)
  assert.deepEqual(retry, { ...original, action: 'release' })
  assert.equal(current.action, 'acquire')
  assert.notEqual(current.grant_id, original.grant_id)
})

for (const path of ['/v1/capabilities', '/v1/deliveries?target=work']) {
  test(path + ' 返回 401 时另一宿主持有设置锁，恢复后不沿用旧编号，换新编号自动打开', { timeout: 5000 }, async t => {
    const { beer, mock } = await setup(t)
    const input = { ...(await history(beer)).targets[0], enabled: true }
    assert.equal((await automate(beer, input)).status, 200)
    const resume = await holdSettings(t, beer)
    mock.reject = path
    mock.status = 401
    if (path.endsWith('capabilities')) await beer.context.services.catalog.refresh()
    else await history(beer)
    mock.reject = null
    await resume()
    const next = await beer.restart()
    assert.equal((await history(next)).automatic, undefined)
    await sweep(next)
    assert.equal((await history(next)).automatic, 'work')
    assert.notEqual(mock.writers.at(-1).grant_id, mock.writers[0].grant_id)
    assert.deepEqual(mock.acks, [ack])
  })
}

test('申请超时后释放返回 409 仍保留编号，核对完整回执后才允许重新申请', async t => {
  const { beer, mock } = await setup(t)
  const input = { ...(await history(beer)).targets[0], enabled: true }
  mock.writer = action => {
    if (action === 'acquire') throw Error('timeout')
    return new Response(null, { status: 409 })
  }
  assert.equal((await automate(beer, input)).status, 502)
  const next = await beer.restart()
  assert.equal((await history(next)).releasePending, 'work')
  assert.equal((await automate(next, input)).status, 409)
  mock.writer = () => Response.json({ state: 'released', target: 'work', grant_id: fileId })
  await automate(next, { enabled: false })
  assert.equal((await history(next)).releasePending, 'work')
  mock.writer = null
  await automate(next, { enabled: false })
  assert.equal((await history(next)).releasePending, undefined)
  const [grant, ...attempts] = mock.writers
  assert.deepEqual(attempts, Array(4).fill({ ...grant, action: 'release' }))
  assert.equal((await automate(next, input)).status, 200)
  assert.notEqual(mock.writers.at(-1).grant_id, grant.grant_id)
})

async function holdSettings(t, beer) {
  const worker = fork(new URL('helpers/hold-services-lock.js', import.meta.url))
  t.after(() => { if (worker.exitCode == null) worker.kill() })
  const locked = once(worker, 'message')
  worker.send(beer.dataDir)
  assert.equal((await locked)[0], 'locked')
  return async () => {
    const exit = once(worker, 'exit')
    worker.send('resume')
    assert.equal((await exit)[0], 0)
  }
}

test('手动停用遇到设置锁也要停写，重启后仍保持关闭', { timeout: 5000 }, async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
  const resume = await holdSettings(t, beer)
  assert.equal((await automate(beer, { enabled: false })).status, 200)
  await resume()
  const next = await beer.restart()
  await sweep(next)
  assert.deepEqual(mock.acks, [])
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.equal((await history(next)).automatic, undefined)
})

test('一条冲突只搁置这一条并写明原因，其余照常入库，手动领取冲突也不停', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  const disputed = { ...row, run_id: '6'.repeat(32), delivery_id: '7'.repeat(32) }
  mock.rows = [disputed, row]
  mock.reject = '/v1/deliveries/' + disputed.delivery_id + '/result'
  mock.status = 409
  const result = await beer.api('POST', '/managed/tasks/receive', { ...target, deliveryId: disputed.delivery_id })
  assert.equal(result.body.error.code, 'delivery_conflict')
  const { startManagedReceiving } = await import('../src/modules/managed-tasks.js')
  const { ready, stop } = startManagedReceiving(beer.context)
  await ready
  await stop()
  const { automatic, rows } = await history(beer)
  assert.equal(automatic, 'work')
  assert.deepEqual(mock.acks, [ack])
  assert.ok(rows.find(r => r.deliveryId === disputed.delivery_id).problem)
  assert.equal(rows.find(r => r.deliveryId === row.delivery_id).problem, undefined)
})

test('写入资格被另一台设备拿走时停写，不抢回来', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  assert.equal((await automate(beer, { ...target, enabled: true })).status, 200)
  mock.writer = () => new Response(null, { status: 409 })
  await sweep(beer)
  const next = await beer.restart()
  await sweep(next)
  assert.equal((await history(next)).automatic, undefined)
  assert.deepEqual(mock.acks, [])
  assert.deepEqual(await listFiles(beer.vault), [])
})

for (const source of ['身份 401', '身份 403', '设备不符']) {
  test(source + '且钥匙串失效标记写入失败，恢复后不沿用旧编号', async t => {
    const secrets = fakeSecrets()
    const save = secrets.set
    let failed = false
    secrets.set = async (name, value) => {
      if (!failed && JSON.parse(value).state === 'invalid') {
        failed = true
        throw Error('一次写入失败')
      }
      await save(name, value)
    }
    const { beer, mock } = await setup(t, { secrets })
    const [target] = (await history(beer)).targets
    await automate(beer, { ...target, enabled: true })
    const device = mock.identity.device_id
    if (source === '设备不符') mock.identity.device_id = 'another'
    else mock.identityStatus = Number(source.slice(-3))
    const session = await beer.restart()
    const rejected = await history(session)
    assert.match(rejected.warning, /钥匙串保存失败/)
    assert.equal(failed, true)
    mock.identity.device_id = device
    mock.identityStatus = 200
    const next = await session.restart()
    await sweep(next)
    const tasks = await history(next)
    assert.equal(tasks.automatic, 'work')
    assert.notEqual(tasks.grantId, mock.writers[0].grant_id)
    assert.equal(tasks.deviceId, device)
    assert.deepEqual(mock.acks, [ack])
  })
}

test('旧面板迟到的重试释放不能停用新授权，也不能清掉新授权的待释放状态', async t => {
  const { beer, mock } = await setup(t)
  const input = { ...(await history(beer)).targets[0], enabled: true }
  await automate(beer, input)
  mock.offline = true
  await automate(beer, { enabled: false })
  const previous = await history(beer)
  assert.equal(previous.releasePending, 'work')
  mock.offline = false
  const next = await beer.restart()
  await automate(next, input)
  const stale = { enabled: false, grantId: previous.grantId }
  assert.equal((await automate(next, stale)).status, 409)
  const active = await history(next)
  assert.equal(active.automatic, 'work')
  assert.notEqual(active.grantId, previous.grantId)
  mock.offline = true
  await automate(next, { enabled: false, grantId: active.grantId })
  mock.offline = false
  assert.equal((await automate(next, stale)).status, 409)
  assert.equal((await history(next)).releasePending, 'work')
  assert.deepEqual(mock.writers.map(r => r.action), ['acquire', 'release', 'acquire'])
})

test('手动领取核对清单时冲突，不影响之后自动存入', async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  await automate(beer, { ...target, enabled: true })
  mock.reject = '/v1/deliveries?target=work'
  mock.status = 409
  const result = await beer.api('POST', '/managed/tasks/receive', { ...target, deliveryId: row.delivery_id })
  assert.equal(result.body.error.code, 'delivery_conflict')
  mock.reject = null
  const next = await beer.restart()
  await sweep(next)
  assert.deepEqual(mock.acks, [ack])
})

test('旧窗口下载后才发现冲突，不可覆盖新编号的停写或释放新资格', { timeout: 5000 }, async t => {
  const { beer, mock } = await setup(t)
  const [target] = (await history(beer)).targets
  const input = { ...target, enabled: true }
  await automate(beer, input)
  const download = Promise.withResolvers()
  const resume = Promise.withResolvers()
  mock.duringDownload = () => { download.resolve(); return resume.promise }
  mock.data[original.id] = 'modified'
  const late = beer.api('POST', '/managed/tasks/receive', { ...target, deliveryId: row.delivery_id })
  await download.promise
  await automate(beer, { enabled: false })
  assert.equal((await automate(beer, input)).status, 200)
  mock.offline = true
  await automate(beer, { enabled: false })
  mock.offline = false
  resume.resolve()
  assert.equal((await late).body.error.code, 'delivery_conflict')
  const next = await beer.restart()
  await sweep(next)
  const tasks = await history(next)
  assert.equal(tasks.automatic, undefined)
  assert.equal(tasks.releasePending, 'work')
  assert.equal(tasks.warning, undefined)
  assert.deepEqual(mock.writers.map(r => r.action), ['acquire', 'release', 'acquire'])
  assert.deepEqual(mock.acks, [])
})

test('另行交付的纪要保留原版与手改摘要供对照，待确认时停写，查看不会再次领取或确认', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  mock.result.source.kind = 'audio.file'
  mock.result.artifacts = [{ ...original, role: 'summary.md', media_type: 'text/markdown' },
    { id: '6'.repeat(32), role: 'transcript.md', media_type: 'text/markdown', bytes: 10,
      sha256: '54e6289e14c7b0e7ad9acc2dfc4c1e3d027d0eef7f5c4c3fe7c292761d0e06a6' }]
  mock.data['6'.repeat(32)] = 'transcript'
  mock.ack = () => { throw Error('lost') }
  const result = await service.receive(scope, row)
  assert.equal(result.status, 'pending_ack')
  const dir = join(beer.vault, dirname(result.path))
  const local = join(dir, 'summary.md')
  await writeFile(local, '手改摘要')
  await assert.rejects(service.receive(scope, row), { code: 'delivery_conflict' })
  const open = scope => beer.api('POST', '/managed/tasks/minutes', { scope, target: 'work', deliveryId: row.delivery_id })
  assert.equal((await open('other')).status, 409)
  const before = mock.calls.length
  assert.deepEqual((await open(scope)).body, { version: 1, transcript: 'transcript', summary: '手改摘要', original: 'original' })
  assert.ok(!mock.calls.slice(before).some(p => p.endsWith('/content') || p.endsWith('/ack')))
  assert.equal(await readFile(local, 'utf8'), '手改摘要')
  assert.equal(mock.acks.length, 1)
})

test('会议 Markdown 字节摘要匹配但不是有效 UTF-8 时不发布也不确认', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  mock.result.source.kind = 'audio.file'
  mock.result.artifacts = [{ ...original, role: 'transcript.md', media_type: 'text/markdown' },
    { id: '6'.repeat(32), role: 'summary.md', media_type: 'text/markdown', bytes: 1,
      sha256: 'a8100ae6aa1940d0b663bb31cd466142ebbdbd5187131b92d93818987832eb89' }]
  mock.data['6'.repeat(32)] = Buffer.from([255])
  await assert.rejects(service.receive(scope, row), { code: 'delivery_conflict' })
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(mock.acks, [])
})

function meetingResult(mock, summary, transcript) {
  mock.result.source.kind = 'audio.file'
  mock.result.artifacts = [summary, transcript].map((text, index) => {
    const id = String(index + 4).repeat(32)
    mock.data[id] = text
    return { id, role: index ? 'transcript.md' : 'summary.md', media_type: 'text/markdown',
      bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') }
  })
}

test('长纪要与文字稿完整领取，只预览开头并识别预览外的手改摘要', async t => {
  const { beer, mock, service } = await setup(t)
  const { scope } = await service.list('work')
  const prefix = 'a\n'.repeat(32768)
  meetingResult(mock, prefix + '原版', prefix + '文字稿')
  const result = await service.receive(scope, row)
  const dir = join(beer.vault, dirname(result.path))
  assert.equal(await readFile(join(dir, 'transcript.md'), 'utf8'), prefix + '文字稿')
  assert.deepEqual(mock.acks, [ack])
  await writeFile(join(dir, 'summary.md'), prefix + '手改')
  const view = await service.minutes(scope, row)
  assert.deepEqual(view.truncated, ['original', 'summary', 'transcript'])
  assert.equal(view.summaryChanged, true)
  for (const part of view.truncated) assert.equal(view[part], prefix)
  await writeFile(join(dir, '.beer-summary-v1.txt'), prefix + '伪造')
  await assert.rejects(service.minutes(scope, row), { code: 'delivery_conflict' })
})

test('纪要发布后日志写入前退出，手改只恢复对照，原版损坏时拒绝恢复', { timeout: 5000 }, async t => {
  const { beer, mock, service, credentials } = await setup(t)
  const { scope } = await service.list('work')
  meetingResult(mock, '原稿', '原稿')
  const worker = fork(new URL('helpers/managed-import.js', import.meta.url))
  t.after(() => { if (worker.exitCode == null) worker.kill() })
  const exit = once(worker, 'exit')
  worker.send({ root: beer.dataDir, credentials, mock, scope, row, point: '发布后' })
  assert.equal((await exit)[0], 70)
  const index = (await listFiles(beer.vault)).find(p => p.endsWith('/index.md'))
  const dir = join(beer.vault, dirname(index))
  const baseline = join(dir, '.beer-summary-v1.txt')
  const summary = join(dir, 'summary.md')
  await writeFile(summary, '本地改稿')
  const input = { target: 'work', scope, deliveryId: row.delivery_id }
  const receive = () => beer.api('POST', '/managed/tasks/receive', input)
  const open = () => beer.api('POST', '/managed/tasks/minutes', input)
  await writeFile(baseline, '伪造')
  assert.equal((await receive()).status, 409)
  assert.equal((await open()).status, 409)
  assert.equal((await history(beer)).rows[0].local, undefined)
  await writeFile(baseline, '原稿')
  assert.equal((await receive()).status, 409)
  const { local } = (await history(beer)).rows[0]
  assert.equal(local?.operation, 'meeting.minutes')
  assert.equal(local.status, 'conflict')
  assert.equal(local.path, index)
  const marker = join(dir, (await readdir(dir)).find(name => /^\.beer-.*\.json$/.test(name)))
  const valid = await readFile(marker, 'utf8')
  await writeFile(marker, JSON.stringify({ ...JSON.parse(valid), baseline: '0'.repeat(64) }))
  assert.equal((await open()).status, 409)
  await writeFile(marker, valid)
  assert.deepEqual((await open()).body, { version: 1, transcript: '原稿', original: '原稿', summary: '本地改稿' })
  assert.equal((await receive()).status, 409)
  assert.equal(await readFile(summary, 'utf8'), '本地改稿')
  assert.deepEqual(mock.acks, [])
  assert.ok(!mock.calls.some(path => path.endsWith('/content')))
  await writeFile(summary, '原稿')
  assert.equal((await receive()).body.status, 'acknowledged')
  assert.deepEqual(mock.acks, [ack])
})
