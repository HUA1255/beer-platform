import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { keychainStore } from '../src/secrets.js'
import { startBeer, listFiles, fakeSecrets, makeTempDir } from './helpers/beer.js'

const { exchanges } = JSON.parse(await readFile(new URL('../../contracts/v1/pairing.json', import.meta.url)))
const base = 'https://home.example'
const path = '/settings/managed'
const { start, waiting, claim, refused } = exchanges

async function setup(t, { secrets = fakeSecrets(), respond = () => start.response } = {}) {
  const requests = []
  let time = Date.UTC(2026, 1, 1)
  const beer = await startBeer(t, {
    secrets, now: () => new Date(time),
    fetch: async (url, init) => {
      const req = { url, method: init.method, auth: new Headers(init.headers).get('authorization'),
        body: init.body && JSON.parse(init.body), redirect: init.redirect }
      requests.push(req)
      const { body, status, headers } = await respond(req, requests.length)
      return Response.json(body, { status, headers })
    },
  })
  return { beer, requests, advance: seconds => { time += seconds * 1000 } }
}

test('申请只发设备和应用，面板只见核对信息，不启用旧连接或写库', async t => {
  const { beer, requests } = await setup(t)
  const res = await beer.api('POST', path + '/start', { base })
  assert.equal(res.status, 200)
  assert.deepEqual(requests, [{ url: base + '/v1/pairings', method: 'POST', auth: null,
    body: { app: 'beer', device: 'Beer' }, redirect: 'error' }])
  assert.deepEqual(res.body, { state: 'pending', base, homeId: 'home-01', checkCode: '123-456',
    pairingId: 'p1', retryAfter: 5 })
  assert.equal((await beer.api('GET', '/capabilities')).body.home, undefined)
  assert.deepEqual(await listFiles(beer.vault), [])
})

test('仅允许明确的 HTTPS 根地址，拒绝重定向及损坏的申请响应，不回显远端错误', async t => {
  const { beer, requests } = await setup(t, { respond: (_, n) => {
    if (n === 1) return { status: 302, headers: { Location: 'https://other.example' }, body: { error: 'private' } }
    if (n === 2) return { status: 201, body: { ...start.response.body, home_id: 'home~secret' } }
    throw new Error('private')
  } })
  for (const bad of ['http://home.example', 'https://a@host', 'https://host/a', 'https://host/?x', 'https://host#x',
    'https://host/../', 'https://host\\other', 'https://@host', 'https:host', null]) {
    assert.equal((await beer.api('POST', path + '/start', { base: bad })).status, 400)
  }
  assert.equal(requests.length, 0)
  for (let i = 0; i < 3; i++) {
    const res = await beer.api('POST', path + '/start', { base })
    assert.equal(res.status, 502)
    assert.doesNotMatch(JSON.stringify(res.body), /private|secret|applicant/)
  }
})

async function apply(beer) {
  return (await beer.api('POST', path + '/start', { base })).body
}
const poll = (beer, pending) => beer.api('POST', path + '/poll', pending)

test('只为核对过的申请轮询，遵守间隔、慢速退避，拒绝后停止', async t => {
  const slow = { status: 429, headers: { 'retry-after': '12' }, body: { code: 'SLOW_DOWN', retryable: true } }
  const { beer, requests, advance } = await setup(t, { respond: (_, n) => [start.response, waiting.response, slow, refused.response][n - 1] })
  const pending = await apply(beer)
  for (const change of [{ homeId: 'other' }, { base: 'https://other.example' }, { pairingId: 'other' }]) {
    assert.equal((await poll(beer, { ...pending, ...change })).status, 409)
  }
  assert.equal((await poll(beer, pending)).body.retryAfter, 5)
  assert.equal(requests.length, 1)
  advance(5)
  assert.equal((await poll(beer, pending)).body.retryAfter, 5)
  assert.equal(requests[1].auth, 'Bearer applicant')
  assert.equal(requests[1].url, base + '/v1/pairings/p1/exchange')
  advance(5)
  assert.equal((await poll(beer, pending)).body.retryAfter, 12)
  advance(11)
  assert.equal((await poll(beer, pending)).body.retryAfter, 1)
  advance(1)
  assert.equal((await poll(beer, pending)).body.state, 'denied')
  assert.equal((await poll(beer, pending)).status, 409)
  assert.equal(requests.length, 4)
})

const identity = { status: 200, body: { home_id: 'home-01', role: 'device', app: 'beer', device_id: 'd1', targets: ['inbox'] } }
const paired = { state: 'paired', base, homeId: 'home-01', deviceId: 'd1', targets: ['inbox'] }
const approved = req => {
  if (req.url.endsWith('/pairings')) return start.response
  if (req.url.endsWith('/exchange')) return claim.response
  if (req.url.endsWith('/identity')) return identity
  throw new Error('unexpected')
}
const check = beer => beer.api('POST', path + '/check', paired)
async function pair({ beer, advance }) {
  const pending = await apply(beer)
  advance(5)
  return poll(beer, pending)
}

test('批准后用会话复核安装与目标，重启免密继续，普通存储与面板没有凭据', async t => {
  const env = await setup(t, { respond: approved })
  assert.deepEqual((await pair(env)).body, paired)
  assert.equal(env.requests[2].auth, 'Bearer session-1')
  assert.equal(env.requests[2].method, 'GET')
  const beer = await env.beer.restart()
  const settings = (await beer.api('GET', '/settings')).body
  assert.deepEqual(settings.managed, { state: 'saved', base, homeId: 'home-01', deviceId: 'd1' })
  assert.deepEqual((await check(beer)).body, paired)
  assert.equal(env.requests.at(-1).auth, 'Bearer session-1')
  assert.equal(settings.capabilities.home, undefined)
  assert.equal(settings.capabilities.autoSyncRecordings, undefined)
  assert.doesNotMatch(JSON.stringify(settings), /applicant|session-1/)
  for (const file of await listFiles(beer.dataDir)) {
    assert.doesNotMatch(await readFile(join(beer.dataDir, file), 'utf8'), /applicant|session-1/)
  }
})

test('配对一次长期有效，多年后重启、断网恢复和多窗口都用原凭证', async t => {
  let offline = false
  const secrets = fakeSecrets()
  const env = await setup(t, { secrets, respond: req => {
    if (offline) throw new Error('private')
    return approved(req)
  } })
  await pair(env)
  env.advance(20 * 365 * 86400)
  offline = true
  const beer = await env.beer.restart()
  assert.equal((await check(beer)).body.error.code, 'managed_unavailable')
  offline = false
  const other = await startBeer(t, { vault: false, dataDir: beer.dataDir, secrets,
    now: beer.context.now, fetch: beer.context.fetch })
  const results = await Promise.all([check(beer), check(other), check(beer)])
  for (const r of results) assert.deepEqual(r.body, paired)
  assert.deepEqual([...new Set(env.requests.slice(2).map(r => r.url + ' ' + r.auth))], [base + '/v1/identity Bearer session-1'])
})

test('旧版留下的中断登录提示重新配对，断开后可重新申请', async t => {
  const values = {}
  const env = await setup(t, { secrets: fakeSecrets(values), respond: approved })
  await pair(env)
  const name = Object.keys(values).find(key => values[key].includes('session-1'))
  values[name] = JSON.stringify({ state: 'interrupted' })
  const count = env.requests.length
  const r = await check(env.beer)
  assert.equal(r.status, 401)
  assert.match(r.body.error.message, /断开并重新配对/)
  assert.equal(env.requests.length, count)
  assert.deepEqual((await env.beer.api('POST', path + '/forget', paired)).body, { state: 'unset' })
  assert.deepEqual((await pair(env)).body, paired)
})

test('撤权后停用本机凭据，不再访问 Home；安装、应用、实例或目标不匹配均拒绝', async t => {
  for (const change of [null, { role: 'admin' }, { home_id: 'other' }, { device_id: 'd2' },
    { app: 'other' }, { targets: ['home~private'] }]) {
    let revoke = false
    const env = await setup(t, { respond: req => {
      if (revoke && req.url.endsWith('/identity')) {
        return change ? { status: 200, body: { ...identity.body, ...change } } : exchanges.blockedRead.response
      }
      return approved(req)
    } })
    await pair(env)
    revoke = true
    const r = await check(env.beer)
    assert.equal(r.status, change ? 502 : 401)
    assert.doesNotMatch(JSON.stringify(r.body), /private|session-1/)
    const count = env.requests.length
    env.advance(1000)
    assert.notEqual((await check(await env.beer.restart())).status, 200)
    assert.equal(env.requests.length, count)
  }
})

test('切换地址要先断开，旧窗口不能复用或覆盖新连接，重启未完成的申请须重来', async t => {
  const env = await setup(t, { respond: approved })
  const { beer, requests } = env
  await pair(env)
  const next = { base: 'https://other.example' }
  assert.equal((await beer.api('POST', path + '/start', next)).status, 409)
  assert.equal((await beer.api('POST', path + '/forget', next)).status, 409)
  assert.equal(requests.length, 3)
  assert.deepEqual((await beer.api('POST', path + '/forget', paired)).body, { state: 'unset' })
  const pending = (await beer.api('POST', path + '/start', next)).body
  assert.equal(pending.state, 'pending')
  assert.equal(requests.at(-1).auth, null)
  assert.equal((await check(beer)).status, 409)
  const restarted = await beer.restart()
  assert.equal((await poll(restarted, pending)).status, 409)
  assert.equal((await check(restarted)).status, 409)
  assert.equal(requests.length, 4)
})

test('重新打开设置可继续未过期的申请；中断、过期或重复领取后不能继续', async t => {
  const env = await setup(t, { respond: req => req.url.endsWith('/exchange') ? exchanges.replay.response : approved(req) })
  const { beer, advance } = env
  const pending = await apply(beer)
  assert.deepEqual((await beer.api('GET', '/settings')).body.managed, pending)
  advance(300)
  assert.equal((await poll(beer, pending)).body.state, 'expired')
  assert.equal(env.requests.length, 1)
  const second = await apply(beer)
  advance(5)
  assert.notEqual((await poll(beer, second)).status, 200)
  assert.equal((await poll(beer, second)).status, 409)
  assert.equal(env.requests.length, 3)
})

test('钥匙串不可用不申请、不领取；保存失败不产生可复用身份，旧连接互不干扰', async t => {
  let fail = 'read'
  const store = fakeSecrets()
  const secrets = {
    get(key) { if (fail === 'read') throw new Error('sensitive'); return store.get(key) },
    set(key, value) { if (fail === 'write') throw new Error('sensitive'); return store.set(key, value) },
  }
  const env = await setup(t, { secrets, respond: approved })
  const { beer, requests } = env
  assert.equal((await beer.api('POST', path + '/start', { base })).status, 503)
  assert.equal(requests.length, 0)
  fail = ''
  const pending = await apply(beer)
  env.advance(5)
  fail = 'read'
  assert.equal((await poll(beer, pending)).status, 503)
  assert.equal(requests.length, 1)
  fail = 'write'
  const failed = await pair(env)
  assert.equal(failed.status, 503)
  assert.doesNotMatch(JSON.stringify(failed.body), /sensitive|session-1|applicant/)
  fail = ''
  const restarted = await beer.restart()
  assert.equal((await check(restarted)).status, 409)
  assert.equal((await restarted.api('GET', '/vault')).body.status, 'ready')
})

test('伪造的应用、实例、凭据回显或领取丢包都不能成为绑定，重复轮询不重放', async t => {
  for (const change of [{ app: 'other' }, { home_id: 'other' }, { device_id: 'session-1' }, { session: '' }, null]) {
    const env = await setup(t, { respond: req => {
      if (!req.url.endsWith('/exchange')) return approved(req)
      if (!change) throw new Error('private')
      return { status: 200, body: { ...claim.response.body, ...change } }
    } })
    const pending = await apply(env.beer)
    env.advance(5)
    const r = await poll(env.beer, pending)
    assert.equal(r.status, 502)
    assert.doesNotMatch(JSON.stringify(r.body), /private|session-1|applicant/)
    assert.equal((await poll(env.beer, pending)).status, 409)
    assert.equal(env.requests.length, 2)
  }
})

test('独立进程核验时断开不能提前成功，核验完成后或进程崩溃后可继续使用并清除凭据', { timeout: 10000 }, async t => {
  const file = join(await makeTempDir(t, 'beer-shared-'), 'fake.json')
  process.env.BEER_E2E_KEYCHAIN = file
  await import('../e2e/fake-keychain.mjs')
  for (const crash of [false, true]) {
    const env = await setup(t, { secrets: keychainStore('beer-test'), respond: approved })
    const { beer } = env
    assert.deepEqual((await pair(env)).body, paired)
    const worker = fork(new URL('helpers/managed-check.js', import.meta.url))
    t.after(() => { if (worker.exitCode == null && !worker.signalCode) worker.kill() })
    const done = once(worker, 'exit')
    const ready = once(worker, 'message')
    worker.send({ root: beer.dataDir, time: beer.context.now().getTime(), view: paired, identity: identity.body })
    assert.equal((await Promise.race([ready, done]))[0], 'identity')
    const early = await beer.api('POST', path + '/forget', paired)
    if (crash) worker.kill()
    else worker.send('continue')
    const [code, signal] = await done
    assert.equal(crash ? signal : code, crash ? 'SIGTERM' : 0)
    assert.equal(early.status, 409)
    assert.equal(early.body.error.code, 'managed_busy')
    assert.deepEqual((await check(beer)).body, paired)
    assert.deepEqual((await beer.api('POST', path + '/forget', paired)).body, { state: 'unset' })
    assert.doesNotMatch(await readFile(file, 'utf8'), /session-/)
    assert.equal((await check(await beer.restart())).status, 409)
  }
})
