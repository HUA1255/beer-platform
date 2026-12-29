// 已结束的事件（#60）：过了结束时间的事件离开「今天」、不计入未完成数字，出现在「已完成」里；
// 普通事件不写回 日程.md；重复事件结束后自动写回完成并生成下一次（错过多次只补一条）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { rollOverEndedRecurring } from '../src/modules/schedule.js'
import { listScheduleItems } from '../src/modules/schedule-tools.js'
import { startBeer, startFake } from './helpers/beer.js'

const SCHEDULE = '日程.md'
const lines = (...rows) => rows.join('\n') + '\n'
const readSchedule = beer => readFile(join(beer.vault, SCHEDULE), 'utf8')
const rowsOf = async beer => (await readSchedule(beer)).split('\n').filter(Boolean)

test('issue 复现：已结束的事件不占「今天」、不计数，进已完成；每周例会推进到下一次', async t => {
  // 2026-11-18 是周三；11-22 周日是本周最后一天。
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 09:30–12:00 五天前的活动 %%beer id=old%% 📅 2026-11-13',
        '- [ ] 09:00–10:00 每周例会 %%beer id=weekly%% 🔁 every week on Wednesday 📅 2026-11-04',
        '- [ ] 写记录 %%beer id=note%% ⏳ 2026-11-18',
      ),
    },
    now: () => new Date('2026-11-18T10:30:00'),
  })

  await rollOverEndedRecurring(beer.context)
  const body = (await beer.api('GET', '/schedule')).body

  assert.equal(body.summary.today, 1)
  const today = body.groups.find(group => group.key === 'today')
  assert.deepEqual(today.items.map(item => item.title), ['写记录'])
  assert.deepEqual(body.items.map(item => item.title).sort(), ['写记录', '每周例会'].sort())
  assert.equal(body.items.find(item => item.title === '每周例会').group, 'later')

  // 已完成：五天前的活动（已结束、没写回）和推进时标完成的旧例会。
  const old = body.done.find(item => item.id === 'old')
  assert.equal(old.ended, true)
  assert.equal(old.done, false)
  assert.equal(old.endedAt, '2026-11-13 12:00')
  const weeklyDone = body.done.find(item => item.id === 'weekly')
  assert.equal(weeklyDone.done, true)
  assert.equal(weeklyDone.completedAt, '2026-11-04')

  // 文件：普通事件不改；例会旧行写成完成，紧跟其后只补一条（11-11、11-18 都已错过 → 11-25）。
  const rows = await rowsOf(beer)
  assert.equal(rows.length, 4)
  assert.equal(rows[0], '- [ ] 09:30–12:00 五天前的活动 %%beer id=old%% 📅 2026-11-13')
  assert.equal(rows[1], '- [x] 09:00–10:00 每周例会 %%beer id=weekly%% 🔁 every week on Wednesday 📅 2026-11-04 ✅ 2026-11-04')
  assert.match(rows[2], /^- \[ \] 09:00–10:00 每周例会 %%beer id=[0-9a-f]{10}%% 🔁 every week on Wednesday 📅 2026-11-25$/)
  assert.equal(rows[3], '- [ ] 写记录 %%beer id=note%% ⏳ 2026-11-18')

  // 再读一次不重复推进，文件不再变。
  const before = await readSchedule(beer)
  await rollOverEndedRecurring(beer.context)
  await beer.api('GET', '/schedule')
  assert.equal(await readSchedule(beer), before)
})

test('今天已结束的重复事件：下一次落在还没结束的那天（当天稍晚结束的不算错过）', async t => {
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 08:00–09:00 晨会 %%beer id=daily%% 🔁 every day 📅 2026-11-10',
      ),
    },
    now: () => new Date('2026-11-12T08:30:00'),
  })

  await rollOverEndedRecurring(beer.context)
  const body = (await beer.api('GET', '/schedule')).body

  // 11-10、11-11 已结束；11-12 08:00–09:00 正在进行 → 下一次就是今天这条，留在「今天」。
  const rows = await rowsOf(beer)
  assert.equal(rows.length, 2)
  assert.match(rows[0], /^- \[x\] .*📅 2026-11-10 ✅ 2026-11-10$/)
  assert.match(rows[1], /📅 2026-11-12$/)
  assert.equal(body.summary.today, 1)
  assert.equal(body.groups.find(group => group.key === 'today').items[0].title, '晨会')
})

test('自动推进的下一条沿用提醒偏好，并建好云端提醒、写回编号', async t => {
  const store = []
  const cloud = await startFake(t, {
    'POST /reminders': (_req, body) => {
      const r = { id: `r${store.length + 1}`, status: 'pending', ...body }
      store.push(r)
      return { status: 201, body: r }
    },
  })
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 15:00–16:00 选题会 %%beer id=meet remind=30m reminder=old-1%% 🔁 every week on Thursday 📅 2026-11-05',
      ),
    },
    config: { reminderApiBase: cloud.url },
    secrets: { 'reminder-api-key': 'k' },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  await rollOverEndedRecurring(beer.context)
  const body = (await beer.api('GET', '/schedule')).body

  const rows = await rowsOf(beer)
  // 旧行保留旧编号（那封已经发过），新一条带 remind=30m 和新建的编号。
  assert.match(rows[0], /^- \[x\] .*remind=30m reminder=old-1%%/)
  assert.match(rows[1], /^- \[ \] 15:00–16:00 选题会 %%beer id=[0-9a-f]{10} remind=30m reminder=r1%% 🔁 every week on Thursday 📅 2026-11-12$/)
  assert.equal(store.length, 1)
  const fresh = body.items.find(item => item.title === '选题会')
  assert.equal(fresh.reminderError, null)
  assert.equal(fresh.reminderLabel, '提前 30 分钟')
})

test('跨零点的事件真正结束后才算结束', async t => {
  let now = new Date('2026-11-12T00:30:00')
  const beer = await startBeer(t, {
    vault: { [SCHEDULE]: lines('- [ ] 23:00–01:00 夜间直播 %%beer id=late%% 📅 2026-11-11') },
    now: () => now,
  })

  let body = (await beer.api('GET', '/schedule')).body
  assert.equal(body.items[0].id, 'late')
  assert.equal(body.items[0].group, 'today')
  assert.equal(body.items[0].ended, false)
  assert.equal(body.summary.today, 1)

  now = new Date('2026-11-12T01:30:00')
  body = (await beer.api('GET', '/schedule')).body
  assert.equal(body.items.length, 0)
  assert.equal(body.done[0].id, 'late')
  assert.equal(body.done[0].endedAt, '2026-11-12 01:00')
})

test('待办不受影响；带时刻和截止日的事件结束后不算逾期；没写结束时间按预估时长', async t => {
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 计划日过了的待办 %%beer id=plan%% ⏳ 2026-11-10',
        '- [ ] 截止日过了的待办 %%beer id=due%% 📅 2026-11-11',
        '- [ ] 09:00 带截止日的事件 %%beer id=ev%% 📅 2026-11-11',
        '- [ ] 08:00 写两小时 %%beer id=long%% 📅 2026-11-12 ⏱ 2h',
      ),
    },
    now: () => new Date('2026-11-12T09:30:00'),
  })

  const body = (await beer.api('GET', '/schedule')).body
  const byId = Object.fromEntries(body.items.map(item => [item.id, item]))
  assert.equal(byId.plan.group, 'today')
  assert.equal(byId.due.group, 'overdue')
  assert.equal(byId.due.overdue, true)
  // 08:00 + 2h 到 10:00 才结束，现在还在进行。
  assert.equal(byId.long.group, 'today')
  assert.equal(byId.long.ended, false)
  assert.equal(byId.ev, undefined)
  const ev = body.done.find(item => item.id === 'ev')
  assert.equal(ev.ended, true)
  assert.equal(ev.overdue, false)
  assert.deepEqual(body.summary, { today: 2, overdue: 1, dueThisWeek: 0, unscheduled: 0 })
})

test('月历：已结束的事件那天照常画橘点，不算逾期', async t => {
  const beer = await startBeer(t, {
    vault: { [SCHEDULE]: lines('- [ ] 14:00–15:00 某公司一面 %%beer id=a1%% 📅 2026-11-11') },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const body = (await beer.api('GET', '/schedule')).body
  const day = body.calendar.days.find(entry => entry.date === '2026-11-11')
  assert.equal(day.event, true)
  assert.equal(day.overdue, false)
})

test('排了日期的子步骤事件结束后同样离开「今天」，父事项不受影响', async t => {
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 准备面试 %%beer id=p%% 📅 2026-11-20',
        '    - [ ] 09:00–09:30 模拟面试 %%beer id=s1%% ⏳ 2026-11-11',
      ),
    },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const body = (await beer.api('GET', '/schedule')).body
  assert.equal(body.summary.today, 0)
  assert.deepEqual(body.items.map(item => item.id), ['p'])
  assert.equal(body.done.find(item => item.id === 's1').ended, true)
})

test('AI「查日程」和首页口径一致：已结束的事件只在 done 里，标「已结束」', async t => {
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 14:00–15:00 昨天的一面 %%beer id=y%% 📅 2026-11-11',
        '- [ ] 写记录 %%beer id=n%% ⏳ 2026-11-12',
      ),
    },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const today = await listScheduleItems(beer.context, { group: 'today' })
  assert.deepEqual(today.items.map(item => item.id), ['n'])
  const all = await listScheduleItems(beer.context, { group: 'all' })
  assert.deepEqual(all.items.map(item => item.id), ['n'])
  const done = await listScheduleItems(beer.context, { group: 'done' })
  assert.deepEqual(done.done.map(item => item.id), ['y'])
  assert.match(done.text, /昨天的一面.*已结束/)
})

test('首页汇总里的「今天」不含已结束事件', async t => {
  const beer = await startBeer(t, {
    vault: {
      [SCHEDULE]: lines(
        '- [ ] 09:00–09:30 早会 %%beer id=m%% 📅 2026-11-12',
        '- [ ] 写记录 %%beer id=n%% ⏳ 2026-11-12',
      ),
    },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const home = (await beer.api('GET', '/home')).body
  assert.equal(home.schedule.summary.today, 1)
})

test('查询重复事件不写日程、不同步邮件，首页和 AI 都能看见尚未推进的事项', async t => {
  const cloud = await startFake(t)
  const original = '- [ ] 15:00–16:00 选题会 %%beer id=meet remind=30m%% 🔁 every week on Thursday 📅 2026-11-05\n'
  const beer = await startBeer(t, {
    vault: { [SCHEDULE]: original },
    config: { reminderApiBase: cloud.url },
    secrets: { 'reminder-api-key': 'fixture' },
    now: () => new Date('2026-11-12T10:00:00'),
  })
  const view = (await beer.api('GET', '/schedule')).body
  await beer.api('GET', '/home')
  const list = await listScheduleItems(beer.context)
  assert.equal(await readSchedule(beer), original)
  assert.equal(cloud.requests.length, 0)
  assert.deepEqual(view.pendingRecurrences.map(item => item.id), ['meet'])
  assert.match(list.text, /待推进.*选题会/)
})
