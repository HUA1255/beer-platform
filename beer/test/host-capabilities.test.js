// 通过面板的公开设置接口开关服务。只替换宿主注册表、钥匙串和外部 HTTP。
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerTools } from '../src/tools.js'
import { startBeer, startFake } from './helpers/beer.js'

test('面板切换服务时同步更新官方工具，停用与卸载后旧引用也不可执行', async t => {
  const remote = await startFake(t, { 'GET /reminders': () => ({ reminders: [] }) })
  const beer = await startBeer(t)
  const exec = { agent: { session: { header: { cwd: beer.vault } } }, signal: new AbortController().signal }
  const tools = new Map()
  const effects = []
  const scope = {
    tools: { register(tool) {
      assert.ok(!tools.has(tool.name))
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } },
    workingDirectory: { get: session => session.header.cwd, host: () => undefined },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    effect: start => effects.push(start()),
    on: () => {},
  }
  registerTools(scope, beer.context)
  assert.equal(tools.size, 6)
  const enable = async name => {
    const base = remote.url
    const before = tools.size
    assert.equal((await beer.api('PUT', '/settings/services/' + name, { enabled: true, base })).status, 200)
    assert.equal(tools.size, before, '凭据尚未设置')
    assert.equal((await beer.api('PUT', '/settings/secrets/' + name + '-api-key', { base, value: 'fixture' })).status, 200)
  }
  await enable('reminder')
  assert.equal(tools.size, 9)
  const list = tools.get('beer_reminder_list')
  assert.deepEqual((await list.execute({}, exec)).reminders, [])
  await enable('home')
  assert.equal(tools.size, 12)
  for (const action of ['submit', 'status', 'result']) {
    assert.deepEqual(tools.get('beer_transcribe_' + action).parameters.type, 'object')
  }
  await beer.api('PUT', '/settings/services/reminder', { enabled: false })
  assert.equal(tools.size, 9)
  await assert.rejects(list.execute({}, exec), /已停用/)
  assert.equal(remote.requests.length, 1)
  const status = tools.get('beer_transcribe_status')
  for (const dispose of effects.reverse()) await dispose()
  assert.equal(tools.size, 0)
  await assert.rejects(status.execute({ id: 'demo' }, exec), /已停用/)
  assert.equal(remote.requests.length, 1)
  await beer.api('PUT', '/settings/services/reminder', { enabled: true })
  assert.equal(tools.size, 0)
})

test('关闭邮件后，查询、改日程预览和旧待确认卡片都不会承诺发送邮件', async t => {
  const remote = await startFake(t)
  const beer = await startBeer(t, {
    vault: { '日程.md': '- [ ] 09:00 讨论 %%beer id=meet remind=30m%% 📅 2026-11-16\n' },
    now: () => new Date('2026-11-12T10:00:00'),
    config: { reminderApiBase: remote.url },
    secrets: { 'reminder-api-key': 'fixture' },
  })
  const { createScheduleItems, listScheduleItems, updateScheduleItem } = await import('../src/modules/schedule-tools.js')
  await createScheduleItems(beer.context, { items: [{ title: '会后沟通', time: '11:00', due: '2026-11-16' }] })
  const card = async () => (await beer.api('GET', '/schedule/pending')).body.entries[0].items[0]
  assert.match((await card()).reminderLabel, /邮件提醒/)
  await beer.api('PUT', '/settings/services/reminder', { enabled: false })
  assert.equal((await card()).reminderLabel, null)
  const list = await listScheduleItems(beer.context)
  const edit = await updateScheduleItem(beer.context, { id: 'meet', changes: { title: '方案讨论' } })
  assert.doesNotMatch(list.text + edit.text, /邮件提醒：提前/)
  assert.equal(remote.requests.length, 0)
})
