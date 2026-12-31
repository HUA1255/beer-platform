// 视频、图文、录音和摘要在真实网关上走完提交、入库和写回。
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fakeSecrets, startBeer } from '../test/helpers/beer.js'
import { runEssays } from '../src/modules/daily-essay.js'
import { runSummaries } from '../src/modules/managed-summaries.js'
import { startHome, wav } from './managed-home.mjs'

async function setup(t, observe = fetch, options = {}) {
  const home = await startHome()
  t.after(home.close)
  await home.enableVoice()
  await home.enableLinks()
  const beer = await startBeer(t, { secrets: fakeSecrets(), fetch: observe, ...options })
  const pending = await beer.api('POST', '/settings/managed/start', { base: home.base })
  await home.approve(pending.body)
  assert.equal((await beer.api('POST', '/settings/managed/poll', pending.body)).body.state, 'paired')
  const catalog = (await beer.api('POST', '/settings/managed/catalog', {})).body
  for (const name of ['video', 'article', 'transcription', 'summary', 'essay']) assert.equal(catalog[name].state, 'ready', name)
  return { home, beer, catalog }
}

const tasks = async beer => (await beer.api('GET', '/managed/tasks')).body
async function until(beer, id, done, path = '/managed/links/', seconds = 20) {
  let last
  for (let i = 0; i < seconds * 5; i++) {
    const { status, body } = await beer.api('GET', path + id)
    assert.equal(status, 200, JSON.stringify(body))
    if (done(body)) return body
    last = body
    await delay(200)
  }
  assert.fail('等待超时 ' + JSON.stringify(last))
}
async function receive(beer, id) {
  const { rows, targets } = await tasks(beer)
  const row = rows.find(r => r.id === id)
  const result = await beer.api('POST', '/managed/tasks/receive', { ...targets[0], deliveryId: row.deliveryId })
  assert.equal(result.body.status, 'acknowledged', JSON.stringify(result.body))
  return result.body
}
async function summarized(beer, id) {
  for (let i = 0; i < 50; i++) {
    await runSummaries(beer.context)
    const row = (await tasks(beer)).rows.find(r => r.id === id)
    if (row.summary?.received) return row
    await delay(200)
  }
  assert.fail('摘要超时 ' + JSON.stringify((await tasks(beer)).rows))
}

test('一段混贴文字里的视频和图文一步提交，坏链接单独说明，摘要写回原素材，手改不被覆盖', async t => {
  const { home, beer } = await setup(t)
  const video = 'https://www.bilibili.com/video/BV1xx411c7mD'
  const hidden = 'https://www.youtube.com/watch?v=private1'
  const article = 'https://mp.weixin.qq.com/s/wetland'
  home.node.refuse[hidden] = 'VIDEO_LOGIN_REQUIRED'
  const result = await beer.api('POST', '/managed/links/submit', { target: 'work', preferSubtitles: true, summary: 'auto',
    text: '看看 ' + video + ' 再看 ' + video + '，' + article + ' ' + hidden + ' https://example.com/a' })
  assert.equal(result.status, 200, JSON.stringify(result.body))
  const { rows, skipped, duplicates } = result.body
  assert.deepEqual([rows.length, duplicates, skipped.map(s => s.url)], [3, 1, ['https://example.com/a']])
  const find = url => rows.find(r => r.url === url).id
  const failed = await until(beer, find(hidden), r => r.status === 'failed')
  assert.equal(failed.reason, 'login_required')
  for (const url of [video, article]) await until(beer, find(url), r => r.status === 'succeeded')

  const local = await receive(beer, find(video))
  assert.equal(local.operation, 'video.transcribe')
  const index = join(beer.vault, local.path)
  const note = await readFile(index, 'utf8')
  for (const piece of ['类型: 视频', '平台: "B 站"', '作者: "观鸟人"', '时长: "00:01:01"', '文字来源: "平台字幕"', '候鸟迁徙', '白鹳飞过湿地']) assert.ok(note.includes(piece), piece)
  await appendFile(index, '\n我的批注\n')
  const row = await summarized(beer, find(video))
  assert.equal(row.summary.type, null)
  const merged = await readFile(index, 'utf8')
  assert.match(merged, /## 摘要\n\n要点：第 1 份摘要/)
  assert.match(merged, /我的批注/)
  assert.deepEqual(home.node.summaries[0].background, { title: '候鸟迁徙', author: '观鸟人' })
  assert.deepEqual(home.node.summaries[0].materials.map(m => m.kind), ['transcript'])

  // 手改摘要后重做，只另存新文件。
  const file = join(dirname(index), 'summary.md')
  await writeFile(file, '我改过的摘要')
  const again = await beer.api('POST', '/managed/summaries', { path: local.path, type: '会议' })
  assert.equal(again.status, 200, JSON.stringify(again.body))
  for (let i = 0; i < 50 && !(await beer.context.state.get('summary-' + again.body.id)).received; i++) {
    await delay(200)
    await runSummaries(beer.context)
  }
  assert.equal((await beer.context.state.get('summary-' + again.body.id)).received, true)
  assert.equal(await readFile(file, 'utf8'), '我改过的摘要')
  assert.equal(home.node.summaries[1].type, '会议')

  const saved = await receive(beer, find(article))
  assert.match(saved.path, /-湿地手记\/index\.md$/)
  assert.match(await readFile(join(beer.vault, saved.path), 'utf8'), /^发布时间: "2026-12-01"$/m)
  await summarized(beer, find(article))
  assert.equal(home.node.summaries[2].materials[0].kind, 'text')
  assert.equal(home.node.videos.size, 2)
})

test('多个录音依次一步提交，摘要各自写回素材', async t => {
  const { home, beer } = await setup(t)
  const upload = async name => {
    const query = new URLSearchParams({ target: 'work', subtitles: 'true', summary: '会议', upload: randomUUID() })
    const response = await fetch(beer.url + '/api/beer/managed/transcriptions/plan?' + query, { method: 'POST', body: wav,
      headers: { 'content-type': 'application/octet-stream', 'x-beer-filename': encodeURIComponent(name) } })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await upload('说明.txt')).status, 400)
  const ids = []
  for (const name of ['周会.wav', '访谈.wav']) {
    const { body } = await upload(name)
    assert.equal(body.run?.name, name, JSON.stringify(body))
    ids.push(body.run.id)
  }
  for (const id of ids) {
    await until(beer, id, r => r.status === 'succeeded', '/managed/transcriptions/')
    const local = await receive(beer, id)
    assert.match(local.path, /-(周会|访谈)\/index\.md$/)
    const row = await summarized(beer, id)
    assert.equal(row.summary.type, '会议')
    assert.match(await readFile(join(beer.vault, local.path), 'utf8'), /## 摘要\n\n要点/)
  }
  assert.equal(home.node.jobs, 2)
  assert.deepEqual((await beer.api('GET', '/managed/transcriptions')).body.uploads, [])
})

test('录音失败后原任务重试，不能重试的从 Home 取回原件重新提交，取消和断线自动恢复都走通，原件可分段播放', async t => {
  const { home, beer } = await setup(t)
  const { node } = home
  const path = '/managed/transcriptions/'
  const post = async (id, action, body = {}) => {
    const result = await beer.api('POST', path + id + '/' + action, body)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const upload = async name => {
    const query = new URLSearchParams({ target: 'work', subtitles: 'true', upload: randomUUID() })
    const response = await fetch(beer.url + '/api/beer/managed/transcriptions/plan?' + query, { method: 'POST', body: wav,
      headers: { 'content-type': 'application/octet-stream', 'x-beer-filename': encodeURIComponent(name) } })
    const body = await response.json()
    assert.ok(body.run?.runId, JSON.stringify(body))
    return body.run
  }
  const settle = (id, ...status) => until(beer, id, r => status.includes(r.status), path)
  // 显示处理中时可能还在传文件，等节点收到第 n 个任务再继续。
  const dispatched = async n => {
    for (let i = 0; i < 100 && node.jobs < n; i++) await delay(100)
    assert.equal(node.jobs, n)
  }

  // 能重试：沿用原任务，不再上传。
  node.outcomes.push({ status: 'failed', error_code: 'X', retryable: true })
  const first = await upload('重试.wav')
  assert.equal((await settle(first.id, 'failed')).retryable, true)
  assert.equal((await post(first.id, 'retry', { attempt: 1 })).attempt, 2)
  await settle(first.id, 'succeeded')
  assert.deepEqual([node.jobs, node.puts], [1, 1])

  // 标题和归档位置写进素材。
  const local = await receive(beer, first.id)
  const note = await readFile(join(beer.vault, local.path), 'utf8')
  assert.match(local.path, /-重试\/index\.md$/)
  assert.match(note, /^原件归档: "NAS managed-v1\/[a-f0-9]{32}\.wav"$/m)

  // 原件分段播放，越界返回 416。
  const audio = beer.url + '/api/beer/managed/originals/' + first.runId
  const part = await fetch(audio, { headers: { range: 'bytes=0-3' } })
  assert.deepEqual([part.status, part.headers.get('content-type'), part.headers.get('content-range')], [206, 'audio/wav', 'bytes 0-3/' + wav.length])
  assert.equal(await part.text(), 'RIFF')
  assert.deepEqual(Buffer.from(await (await fetch(audio)).arrayBuffer()), wav)
  assert.equal((await fetch(audio, { headers: { range: 'bytes=99999999-' } })).status, 416)

  // 不能重试：重新提交是一项新任务，内容相同。
  node.outcomes.push({ status: 'failed', error_code: 'X', retryable: false })
  const second = await upload('重交.wav')
  assert.equal((await settle(second.id, 'failed')).retryable, false)
  assert.equal((await beer.api('POST', path + second.id + '/retry', { attempt: 1 })).status, 409)
  const { run } = await post(second.id, 'resubmit')
  assert.equal(run.name, '重交.wav')
  assert.notEqual(run.runId, second.runId)
  await settle(run.id, 'succeeded')
  assert.equal(node.jobs, 3)

  // 处理中取消。远端可能仍在处理，本机不再当作未完成。
  node.outcomes.push({ status: 'running' })
  const third = await upload('取消.wav')
  await settle(third.id, 'running')
  await dispatched(4)
  assert.equal((await post(third.id, 'cancel')).status, 'cancelled')

  // 节点给的结果不能用：写明失败，重试时重新派单。
  node.outcomes.push({ status: 'running' })
  const fourth = await upload('坏结果.wav')
  await settle(fourth.id, 'running')
  await dispatched(5)
  node.voice.get('job-46').kind = '异常'
  const bad = await settle(fourth.id, 'failed')
  assert.deepEqual([bad.reason, bad.retryable], ['result_invalid', true])
  await post(fourth.id, 'retry', { attempt: bad.attempt })
  await settle(fourth.id, 'succeeded')
  assert.equal(node.jobs, 6)

  // 节点断线时等着，恢复后 Home 自动接着做，不重新派单。
  node.outcomes.push({ status: 'running' })
  const fifth = await upload('断线.wav')
  await settle(fifth.id, 'running')
  await dispatched(7)
  node.online = false
  assert.equal((await until(beer, fifth.id, r => r.status === 'waiting', path, 150)).reason, 'node_unverified')
  node.voice.get('job-48').status = 'succeeded'
  node.online = true
  await until(beer, fifth.id, r => r.status === 'succeeded', path, 90)
  assert.equal(node.jobs, 7)
})

test('未知之境一步提交写回当天文件，失败可重试，重写会覆盖，每日自动写只在打开开关后每天一次', async t => {
  const { home, beer } = await setup(t)
  const { essays, essayOutcomes } = home.node
  const page = async () => {
    await runEssays(beer.context)
    return (await beer.api('GET', '/unknown')).body
  }
  const settled = async done => {
    for (let i = 0; i < 100; i++) {
      const view = await page()
      if (done(view)) return view
      await delay(200)
    }
    assert.fail('等待超时 ' + JSON.stringify((await page()).run))
  }
  const run = async () => (await beer.api('POST', '/unknown/daily/run', {})).body.submitted
  const input = { target: 'work' }
  assert.equal((await page()).daily.enabled, false)
  assert.equal(await run(), false)
  assert.equal(essays.length, 0)

  essayOutcomes.push({ status: 'failed', retryable: true })
  assert.equal((await beer.api('POST', '/unknown/write', { ...input, prompt: '候鸟' })).status, 200)
  const failed = await settled(view => view.run.status === 'failed')
  assert.equal((await beer.api('POST', '/managed/essays/' + failed.run.id + '/retry', { attempt: failed.run.attempt })).status, 200)
  const first = await settled(view => view.run.received)
  assert.equal(first.run.received, first.path)
  assert.equal(first.essay.title, '第 1 篇湿地随笔')
  assert.match(first.essay.content, /\[1\] 迁徙志\. 示例\. <https:\/\/example\.org\/birds>/)

  assert.equal((await beer.api('POST', '/unknown/write', { ...input, prompt: '' })).status, 409)
  await delay(5)
  assert.equal((await beer.api('POST', '/unknown/write', { ...input, prompt: '', replace: true })).status, 200)
  assert.equal((await settled(view => view.run.received)).essay.title, '第 2 篇湿地随笔')
  assert.deepEqual(essays[1].body.avoid_titles, ['第 1 篇湿地随笔'])

  // 换一天：打开开关后自动写一次，关闭后不再提交。
  const { now } = beer.context
  const later = days => { beer.context.now = () => new Date(now().getTime() + days * 86400_000) }
  assert.equal((await beer.api('PUT', '/unknown/daily', { ...input, enabled: true })).body.daily.enabled, true)
  assert.equal(await run(), false)
  later(1)
  assert.equal(await run(), true)
  assert.equal(await run(), false)
  const next = await settled(view => view.run?.received)
  assert.equal(next.essay.title, '第 3 篇湿地随笔')
  assert.notEqual(next.path, first.path)
  await beer.api('PUT', '/unknown/daily', { enabled: false })
  later(2)
  assert.equal(await run(), false)
  assert.equal(essays.length, 3)
})

test('配对二十年后重启 Beer 仍可直接使用，管理员撤销后立即失效', async t => {
  let skew = 0
  const { home, beer } = await setup(t, fetch, { now: () => new Date(Date.now() + skew) })
  const { managed } = (await beer.api('GET', '/settings')).body
  home.age(20 * 365 * 86400)
  skew = 20 * 365 * 86400_000
  const check = target => target.api('POST', '/settings/managed/check', managed)
  const restarted = await beer.restart()
  assert.equal((await check(restarted)).body.state, 'paired')
  const device = (await home.admin('pairings')).devices.find(d => d.device_id === managed.deviceId)
  assert.equal(device.state, 'active')
  assert.equal((await home.admin('devices/' + managed.deviceId + '/revoke', {})).state, 'revoked')
  assert.equal((await check(restarted)).status, 401)
})
