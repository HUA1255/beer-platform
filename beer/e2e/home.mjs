// 在真实 Beer HTTP 服务和独立的托管 Home HTTPS 进程之间验收。
import test from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { appendFile, readFile } from 'node:fs/promises'
import { fakeSecrets, listFiles, startBeer } from '../test/helpers/beer.js'
import { startHome, wav } from './managed-home.mjs'

const history = JSON.parse(await readFile(new URL('../../contracts/v1/history.json', import.meta.url)))

const nas = JSON.parse(await readFile(new URL('../../contracts/v1/nas.json', import.meta.url)))

async function pair(t, home, observe = fetch) {
  const calls = []
  const beer = await startBeer(t, {
    secrets: fakeSecrets(),
    fetch: (url, init) => {
      const { origin, pathname } = new URL(url)
      calls.push([origin, pathname, init.method])
      if (origin !== home.base || !pathname.startsWith('/v1/')) throw Error('非托管请求')
      return observe(url, init)
    },
  })
  t.after(() => {
    for (const [origin, path] of calls) {
      assert.equal(origin, home.base)
      assert.match(path, /^\/v1\//, 'Beer 访问了旧入口')
    }
  })
  const pending = await beer.api('POST', '/settings/managed/start', { base: home.base })
  assert.equal(pending.status, 200)
  await home.approve(pending.body)
  const link = await beer.api('POST', '/settings/managed/poll', pending.body)
  assert.equal(link.body.state, 'paired')
  return { beer, deviceId: link.body.deviceId, calls }
}

test('配对后直接能看历史、看文字和播放录音，撤销一台不影响另一台', async t => {
  const home = await startHome()
  t.after(home.close)
  const { beer, deviceId } = await pair(t, home)
  const root = '/managed/history'
  const legacy = { headers: { authorization: 'Bearer synthetic-retired-key' }, redirect: 'error' }
  assert.equal((await fetch(home.base + '/v1/history', legacy)).status, 401)
  assert.equal((await fetch(home.base + '/recordings', { ...legacy, method: 'POST' })).status, 404)
  const other = await pair(t, home)
  assert.notEqual(deviceId, other.deviceId)
  for (const suffix of ['', '/old', '/old/audio']) {
    assert.equal((await fetch(other.beer.url + '/api/beer' + root + suffix)).status, 200)
  }
  assert.deepEqual((await beer.api('GET', root)).body, history.list)
  assert.deepEqual((await beer.api('GET', root + '/old')).body, history.detail)
  const audio = await fetch(beer.url + '/api/beer' + root + '/old/audio')
  assert.equal(audio.status, 200)
  assert.equal(audio.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await audio.arrayBuffer()), wav)
  assert.deepEqual(await listFiles(beer.vault), [])
  await home.admin('devices/' + deviceId + '/revoke', {})
  for (const path of [root, root + '/old', root + '/old/audio']) {
    assert.equal((await beer.api('GET', path)).status, 401)
  }
  assert.equal((await other.beer.api('GET', root)).status, 200)
})

test('NAS 移动回执和 Home 的 503 都丢失后自动按原号重传，交付回执丢失后重启，保留用户编辑且只写一次', async t => {
  const home = await startHome()
  t.after(home.close)
  await home.enableVoice()
  const uploads = [], lookups = [], receipts = [], failures = [], disclosures = []
  const { beer, calls } = await pair(t, home, async (url, init) => {
    if (url.endsWith('/v1/files')) uploads.push(init.headers['x-request-id'])
    const result = await fetch(url, init)
    if (url.endsWith('/v1/files') && !result.ok) {
      failures.push({ status: result.status, body: await result.json() })
      throw new TypeError('网关归档失败后断线')
    }
    if (url.includes('/v1/files?')) {
      lookups.push({ id: new URL(url).searchParams.get('request_id'), uploads: uploads.length,
        body: await result.clone().json() })
    }
    if (url.endsWith('/v1/plans')) disclosures.push((await result.clone().json()).disclosures)
    if (url.endsWith('/ack')) {
      receipts.push((await result.clone().json()).receipt_id)
      if (receipts.length === 1) throw new TypeError('确认完成后断线')
    }
    return result
  })
  const root = '/managed/transcriptions'
  home.node.dropMove = true
  const response = await fetch(beer.url + '/api/beer' + root + '/plan?target=work&subtitles=true', {
    method: 'POST', headers: { 'content-type': 'application/octet-stream', 'x-beer-filename': 'sample.wav' }, body: wav,
  })
  // 归档失败后自动用同一请求号重传，不用用户操作。
  const { run } = await response.json()
  assert.ok(run?.runId, JSON.stringify(run))
  assert.deepEqual(disclosures, [nas['audio.transcribe'].disclosures])
  assert.deepEqual(lookups[0], { id: uploads[0], uploads: 1, body: { files: [] } })
  assert.deepEqual(failures, [nas.upload_failure])
  assert.equal(uploads.length, 2)
  assert.ok(uploads[0] && uploads[0] === uploads[1])
  await home.completed(run.runId)
  assert.equal(home.node.puts, 1)
  assert.equal(home.node.jobs, 1)
  assert.match([...home.node.files.keys()][0], /^\/dav\/archive\/managed-v1\/[a-f0-9]{32}\.wav$/)
  assert.deepEqual([...home.node.files.values()], [wav])
  assert.equal(calls.filter(([, path, method]) => path === '/v1/runs' && method === 'POST').length, 1)

  const tasks = '/managed/tasks'
  async function receive(client, expected) {
    const { rows, targets } = (await client.api('GET', tasks)).body
    assert.equal(rows.length, 1)
    assert.equal(rows[0].runId, run.runId)
    assert.equal(rows[0].delivery, expected)
    return (await client.api('POST', tasks + '/receive', { ...targets[0], deliveryId: rows[0].deliveryId })).body
  }
  assert.deepEqual(await listFiles(beer.vault), [])
  const first = await receive(beer, 'pending')
  assert.equal(first.status, 'pending_ack')
  const index = join(beer.vault, first.path)
  assert.equal(await readFile(join(dirname(index), 'transcript.md'), 'utf8'), '# audio\n\n## `00:00:00`\n\n河岸观察记录\n')
  assert.equal(await readFile(join(dirname(index), 'subtitles.srt'), 'utf8'), '1\n00:00:00,000 --> 00:00:01,000\n河岸观察记录\n')
  await appendFile(index, '\n用户补充\n')
  const restarted = await beer.restart()
  const second = await receive(restarted, 'acknowledged')
  assert.equal(second.status, 'acknowledged')
  assert.equal(second.path, first.path)
  assert.deepEqual((await listFiles(beer.vault)).filter(path => path.endsWith('/index.md')), [first.path])
  assert.match(await readFile(index, 'utf8'), /用户补充/)
  assert.equal(receipts.length, 2)
  assert.ok(receipts[0] && receipts[0] === receipts[1])
})
