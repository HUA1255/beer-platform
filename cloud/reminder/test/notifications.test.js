// 通知测试：home 用自己的 token 发通知，当场发；失败存起来按提醒的节奏重试；连续失败记为 failed。
import test from 'node:test'
import assert from 'node:assert/strict'
import { setup, ENV, HOME_TOKEN } from './helpers.js'
import { MAX_ATTEMPTS } from '../src/service.js'

const SUMMARY = {
  subject: '视频已转写：1000个Claude组队，30小时全过程曝光！',
  markdown: '- 链接：https://xhslink.cn/o/Example123\n- 类型：视频\n- 来源：小红书\n\n## 一句话概括\n\n正文。\n',
  ref: 'rec-42',
}
const notify = (api, body = SUMMARY) => api('POST', '/notifications', body, HOME_TOKEN)

test('通知当场发出：回 201 和 sent；发件人「home 通知」，标题原样，html 和 text 都有', async () => {
  const { api, sent } = setup()
  const res = await notify(api, { ...SUMMARY, to: 'someone@else.com', from: 'evil@else.com' })
  assert.equal(res.status, 201)
  assert.equal(res.body.id, 'r1')
  assert.equal(res.body.status, 'sent')
  assert.equal(res.body.ref, 'rec-42')
  assert.equal(res.body.attempts, 1)
  assert.equal(res.body.sent_at, '2026-11-18T00:00:00.000Z')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].to, ENV.MAIL_TO, '收件人不能指定')
  assert.deepEqual(sent[0].from, { email: ENV.MAIL_FROM, name: 'home 通知' }, '发件人不能指定')
  assert.equal(sent[0].subject, SUMMARY.subject, '标题不加前缀')
  assert.equal(sent[0].text, SUMMARY.markdown, '纯文本就是 Markdown 原文，不加签名')
  assert.match(sent[0].html, /<h2 style="[^"]+">一句话概括<\/h2>/)
  assert.match(sent[0].html, /height:4px;background:#e5484d/)
})

test('当场发失败：回 201 和 pending，Cron 按 1、2 分钟重试，成功后记为 sent', async () => {
  const { api, service, clock, sent } = setup({ failTimes: 2 })
  const res = await notify(api)
  assert.equal(res.status, 201)
  assert.equal(res.body.status, 'pending')
  assert.equal(res.body.attempts, 1)
  assert.match(res.body.last_error, /E_DELIVERY_FAILED/)
  await service.tick() // 还没到 1 分钟，不试
  assert.equal((await api('GET', '/notifications/r1', undefined, HOME_TOKEN)).body.attempts, 1)
  clock.advance(1)
  await service.tick() // 第 2 次失败，2 分钟后再试
  clock.advance(1)
  await service.tick()
  assert.equal(sent.length, 0)
  clock.advance(1)
  await service.tick() // 成功
  const r = (await api('GET', '/notifications/r1', undefined, HOME_TOKEN)).body
  assert.equal(r.status, 'sent')
  assert.equal(r.attempts, 3)
  assert.equal(r.last_error, null)
  assert.equal(r.markdown, SUMMARY.markdown, '按 id 查一条时带正文')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].from.name, 'home 通知')
})

test(`连续失败 ${MAX_ATTEMPTS} 次记为 failed，原因写进 last_error，不再试`, async () => {
  const { api, service, clock, sent } = setup({ failTimes: 100 })
  await notify(api)
  for (let i = 0; i < 40; i++) {
    clock.advance(1)
    await service.tick()
  }
  const r = (await api('GET', '/notifications/r1', undefined, HOME_TOKEN)).body
  assert.equal(r.status, 'failed')
  assert.equal(r.attempts, MAX_ATTEMPTS)
  assert.match(r.last_error, /E_DELIVERY_FAILED: delivery failed/)
  assert.equal(sent.length, 0)
})

test('按 token 分权限：拿错 403，没有或不对 401；health 两个 token 都能用', async () => {
  const { api } = setup()
  let res = await api('POST', '/notifications', SUMMARY) // Beer 的 token
  assert.equal(res.status, 403)
  assert.equal(res.body.error.code, 'forbidden')
  assert.equal((await api('GET', '/notifications')).status, 403)
  res = await api('POST', '/reminders', { due_at: '2026-11-19T10:00:00+08:00', title: 't' }, HOME_TOKEN)
  assert.equal(res.status, 403)
  assert.equal((await api('GET', '/reminders', undefined, HOME_TOKEN)).status, 403)
  assert.equal((await api('POST', '/notifications', SUMMARY, 'wrong')).status, 401)
  assert.equal((await api('GET', '/notifications', undefined, '')).status, 401)
  assert.equal((await api('GET', '/health', undefined, HOME_TOKEN)).status, 200)
  assert.equal((await api('GET', '/health')).status, 200)
})

test('只配了 Beer 的 token 时，home 的 token 不认（401），Beer 照常用', async () => {
  const { api } = setup({ env: { ...ENV, HOME_NOTIFY_TOKEN: undefined } })
  assert.equal((await notify(api)).status, 401)
  assert.equal((await api('GET', '/reminders')).status, 200)
})

test('正文上限：通知 markdown 最多 10 万字，提醒 body 仍是 5000 字；标题、正文必填', async () => {
  const { api } = setup()
  assert.equal((await notify(api, { subject: '长', markdown: '字'.repeat(100_000) })).status, 201)
  let res = await notify(api, { subject: '太长', markdown: '字'.repeat(100_001) })
  assert.equal(res.status, 400)
  assert.match(res.body.error.message, /markdown 太长（最多 100000 字）/)
  assert.equal((await notify(api, { subject: '', markdown: 'x' })).status, 400)
  assert.equal((await notify(api, { subject: 'x' })).status, 400)
  assert.equal((await notify(api, '不是 JSON')).status, 400)
  res = await api('POST', '/reminders', { due_at: '2026-11-19T10:00:00+08:00', title: 't', body: '字'.repeat(5001) })
  assert.equal(res.status, 400)
  assert.match(res.body.error.message, /body 太长（最多 5000 字）/)
})

test('列出通知：新的在前，可以按状态和 ref 筛，列表不带正文；/reminders 只列提醒；没有取消', async () => {
  const { api, clock } = setup({ failTimes: 1 })
  await notify(api, { ...SUMMARY, ref: 'a' }) // 当场失败，pending
  clock.advance(1)
  await notify(api, { ...SUMMARY, ref: 'b' }) // 当场成功
  let res = await api('GET', '/notifications', undefined, HOME_TOKEN)
  assert.deepEqual(res.body.notifications.map(n => [n.id, n.status]), [['r2', 'sent'], ['r1', 'pending']])
  assert.equal(res.body.notifications[0].markdown, undefined)
  res = await api('GET', '/notifications?status=pending', undefined, HOME_TOKEN)
  assert.deepEqual(res.body.notifications.map(n => n.id), ['r1'])
  res = await api('GET', '/notifications?ref=b&limit=1', undefined, HOME_TOKEN)
  assert.deepEqual(res.body.notifications.map(n => n.id), ['r2'])
  assert.equal((await api('GET', '/notifications?status=cancelled', undefined, HOME_TOKEN)).status, 400)
  assert.equal((await api('GET', '/notifications/nope', undefined, HOME_TOKEN)).status, 404)
  assert.equal((await api('DELETE', '/notifications/r1', undefined, HOME_TOKEN)).status, 405)
  assert.deepEqual((await api('GET', '/reminders')).body.reminders, [])
})

test('没配发信地址时通知不收', async () => {
  const { api } = setup({ env: { HOME_NOTIFY_TOKEN: HOME_TOKEN } })
  const res = await notify(api)
  assert.equal(res.status, 503)
  assert.equal(res.body.error.code, 'mail_not_configured')
})

test('提醒邮件也有 html 和 text 两部分，发件人「Beer 提醒」，纯文本跟原来一样', async () => {
  const { api, service, clock, sent } = setup()
  await api('POST', '/reminders', { due_at: '2026-11-18T13:30:00+08:00', title: '一面', body: '记得提前进会议室' })
  clock.set('2026-11-18T05:30:00Z')
  await service.tick()
  assert.equal(sent[0].from.name, 'Beer 提醒')
  assert.equal(sent[0].text, '一面\n\n提醒时间：2026 年 11 月 18 日（周三）13:30\n\n记得提前进会议室\n\n—— Beer 提醒')
  assert.match(sent[0].html, /">提醒时间<\/td><td style="[^"]+">2026 年 11 月 18 日（周三）13:30<\/td>/)
  assert.match(sent[0].html, /记得提前进会议室/)
})
