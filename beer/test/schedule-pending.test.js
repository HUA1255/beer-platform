// 首页「识别到日程」卡片（#55）的 HTTP 接口：
//   GET  /schedule/pending          列出当前库的待确认识别结果
//   POST /schedule/pending/accept   整批写进 日程.md 并清掉待确认
//   POST /schedule/pending/dismiss  只清掉待确认，不写文件
// 只通过 HTTP 调用，状态由 #53 的建日程预览写入（schedule-pending）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  createScheduleItems,
  SCHEDULE_PENDING_KEY,
} from '../src/modules/schedule-tools.js'
import { startBeer } from './helpers/beer.js'

const SCHEDULE = '日程.md'
// 2026-11-12（周四）10:00；11-18 周三，11-20 周五。
const NOW = () => new Date('2026-11-12T10:00:00')

const INTERVIEWS = [
  {
    title: '某公司终面',
    due: '2026-11-20',
    time: '10:00',
    endTime: '11:00',
    tags: ['面试'],
  },
  {
    title: '另一家公司一面',
    due: '2026-11-18',
    time: '14:00',
    endTime: '15:00',
    tags: ['面试'],
  },
]

async function exists(path) {
  try {
    await readFile(path)
    return true
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}

async function pendingEntries(beer) {
  const res = await beer.api('GET', '/schedule/pending')
  assert.equal(res.status, 200)
  return res.body.entries
}

test('待确认日程：没有识别结果或还没选库时返回空列表', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  assert.deepEqual(await pendingEntries(beer), [])

  const noVault = await startBeer(t, { vault: false, now: NOW })
  assert.deepEqual(await pendingEntries(noVault), [])
})

test('待确认日程：只列当前库的条目，条目形状和 #53 写入的一致', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: INTERVIEWS })

  const entries = await pendingEntries(beer)
  assert.equal(entries.length, 1)
  const entry = entries[0]
  assert.deepEqual(Object.keys(entry).sort(), ['createdAt', 'id', 'items', 'source', 'vault'])
  assert.match(entry.id, /^sp-[0-9a-f]+$/)
  assert.equal(entry.vault, beer.vault)
  assert.equal(entry.source, '对话')
  assert.equal(entry.createdAt, NOW().toISOString())
  assert.deepEqual(entry.items.map(item => item.title), ['某公司终面', '另一家公司一面'])
  assert.equal(entry.items[0].due, '2026-11-20')
  assert.equal(entry.items[0].time, '10:00')
  assert.equal(entry.items[0].endTime, '11:00')

  // 数据目录里的状态是跨库共享的：别的库的条目不能出现在当前库的卡片里。
  await beer.context.state.set(SCHEDULE_PENDING_KEY, {
    entries: [
      ...entries,
      {
        id: 'sp-other-vault',
        items: [{ title: '别的库的日程', source: '对话' }],
        source: '对话',
        createdAt: NOW().toISOString(),
        vault: 'C:\\另一个库',
      },
    ],
  })
  assert.deepEqual((await pendingEntries(beer)).map(item => item.id), [entry.id])
})

test('加入日程：一次接受把整批条目写进 日程.md，来源是对话，并清掉待确认', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)

  const res = await beer.api('POST', '/schedule/pending/accept', { id: entry.id })
  assert.equal(res.status, 200)
  assert.equal(res.body.entryId, entry.id)
  assert.equal(res.body.source, '对话')
  assert.deepEqual(res.body.created.map(item => item.title), ['某公司终面', '另一家公司一面'])
  assert.match(res.body.created[0].id, /^[0-9a-f]{10}$/)
  assert.equal(res.body.created[0].source, '对话')

  const content = await readFile(join(beer.vault, SCHEDULE), 'utf8')
  const rows = content.trimEnd().split('\n')
  assert.equal(rows.length, 2)
  // #56：接受流程复用 schedule.createItem，有时刻的条目未配置发信服务时默认不提醒。
  assert.match(rows[0], /^- \[ \] 10:00–11:00 某公司终面 #面试 %%beer id=[0-9a-f]{10} src=对话 remind=off%% 📅 2026-11-20$/)
  assert.match(rows[1], /^- \[ \] 14:00–15:00 另一家公司一面 #面试 %%beer id=[0-9a-f]{10} src=对话 remind=off%% 📅 2026-11-18$/)

  assert.deepEqual(await pendingEntries(beer), [], '接受成功后卡片里这条消失')
})

test('加入日程：连点两次只写一份（并发也只成功一次），第二次报 404', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)

  const clicks = await Promise.all([
    beer.api('POST', '/schedule/pending/accept', { id: entry.id }),
    beer.api('POST', '/schedule/pending/accept', { id: entry.id }),
  ])
  assert.deepEqual(clicks.map(res => res.status).sort(), [200, 404])
  const failed = clicks.find(res => res.status === 404)
  assert.equal(failed.body.error.code, 'schedule_pending_missing')
  assert.match(failed.body.error.message, /已经|不存在|处理过/)

  const content = await readFile(join(beer.vault, SCHEDULE), 'utf8')
  assert.equal(content.trimEnd().split('\n').length, 2, '两条日程各写了一次，没有重复')

  const again = await beer.api('POST', '/schedule/pending/accept', { id: entry.id })
  assert.equal(again.status, 404)
  assert.equal(await readFile(join(beer.vault, SCHEDULE), 'utf8'), content)
})

test('忽略：只清掉待确认状态，不写 日程.md', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)

  const res = await beer.api('POST', '/schedule/pending/dismiss', { id: entry.id })
  assert.equal(res.status, 200)
  assert.equal(res.body.removed, true)
  assert.equal(res.body.entry.id, entry.id)
  assert.equal(await exists(join(beer.vault, SCHEDULE)), false, '忽略不能写日程文件')
  assert.deepEqual(await pendingEntries(beer), [], '忽略后卡片里这条消失')
})

test('未知或缺少 id：接受和忽略都给出明确错误', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })

  const acceptMissing = await beer.api('POST', '/schedule/pending/accept', { id: 'sp-missing' })
  assert.equal(acceptMissing.status, 404)
  assert.equal(acceptMissing.body.error.code, 'schedule_pending_missing')
  assert.match(acceptMissing.body.error.message, /处理过|不存在/)

  const dismissMissing = await beer.api('POST', '/schedule/pending/dismiss', { id: 'sp-missing' })
  assert.equal(dismissMissing.status, 404)
  assert.equal(dismissMissing.body.error.code, 'schedule_pending_missing')

  const acceptNoId = await beer.api('POST', '/schedule/pending/accept', {})
  assert.equal(acceptNoId.status, 400)
  assert.equal(acceptNoId.body.error.code, 'id_invalid')

  const dismissNoId = await beer.api('POST', '/schedule/pending/dismiss', { id: '' })
  assert.equal(dismissNoId.status, 400)
  assert.equal(dismissNoId.body.error.code, 'id_invalid')

  assert.equal(await exists(join(beer.vault, SCHEDULE)), false)
})

// ---- #87：卡片和对话两条确认路共用一次确认 ----

const BLOG = { title: '读这几天积累的素材，整理后发到博客', tags: ['博客'] }

async function scheduleRows(beer) {
  if (!(await exists(join(beer.vault, SCHEDULE)))) return []
  return (await readFile(join(beer.vault, SCHEDULE), 'utf8')).trimEnd().split('\n').filter(Boolean)
}

test('#87 先点卡片加入，再在对话里带确认码确认：不写第二份，告诉 AI 已经加入过', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const preview = await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)

  const accepted = await beer.api('POST', '/schedule/pending/accept', { id: entry.id })
  assert.equal(accepted.status, 200)
  const ids = accepted.body.created.map(item => item.id)

  const chat = await createScheduleItems(beer.context, { items: INTERVIEWS, confirmToken: preview.confirmToken })
  assert.equal(chat.alreadyCreated, true)
  assert.deepEqual(chat.created.map(item => item.id), ids)
  assert.match(chat.text, /已经加入过/)
  for (const id of ids) assert.match(chat.text, new RegExp(id))
  assert.equal((await scheduleRows(beer)).length, 2, '日程.md 里只有一份')
})

test('#87 先在对话里确认，再点卡片：卡片回 404「已经加入过」，列表带上最近确认时间', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const preview = await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)
  const before = await beer.api('GET', '/schedule/pending')
  assert.equal(before.body.confirmedAt, null)

  await createScheduleItems(beer.context, { items: INTERVIEWS, confirmToken: preview.confirmToken })
  const after = await beer.api('GET', '/schedule/pending')
  assert.deepEqual(after.body.entries, [])
  assert.equal(after.body.confirmedAt, NOW().toISOString())

  const card = await beer.api('POST', '/schedule/pending/accept', { id: entry.id })
  assert.equal(card.status, 404)
  assert.match(card.body.error.message, /已经加入过|处理过/)
  assert.equal((await scheduleRows(beer)).length, 2)
})

test('#87 对话里重复确认同一个确认码：第二次不再写', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const preview = await createScheduleItems(beer.context, { items: INTERVIEWS })
  const first = await createScheduleItems(beer.context, { items: INTERVIEWS, confirmToken: preview.confirmToken })
  assert.notEqual(first.alreadyCreated, true)
  const second = await createScheduleItems(beer.context, { items: INTERVIEWS, confirmToken: preview.confirmToken })
  assert.equal(second.alreadyCreated, true)
  assert.equal((await scheduleRows(beer)).length, 2)
})

test('#87 卡片和对话同时确认：只写一份', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const preview = await createScheduleItems(beer.context, { items: INTERVIEWS })
  const [entry] = await pendingEntries(beer)

  const [card, chat] = await Promise.allSettled([
    beer.api('POST', '/schedule/pending/accept', { id: entry.id }),
    createScheduleItems(beer.context, { items: INTERVIEWS, confirmToken: preview.confirmToken }),
  ])
  assert.equal(card.status, 'fulfilled')
  assert.equal(chat.status, 'fulfilled')
  const cardWrote = card.value.status === 200
  const chatWrote = chat.value.alreadyCreated !== true
  assert.equal(cardWrote !== chatWrote, true, '恰好一边写入')
  assert.equal((await scheduleRows(beer)).length, 2)
})

test('#87 已经加入过之后重新复述同一批：用户想再加一遍时仍然可以', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const preview = await createScheduleItems(beer.context, { items: [BLOG] })
  await createScheduleItems(beer.context, { items: [BLOG], confirmToken: preview.confirmToken })

  const again = await createScheduleItems(beer.context, { items: [BLOG] })
  const result = await createScheduleItems(beer.context, { items: [BLOG], confirmToken: again.confirmToken })
  assert.notEqual(result.alreadyCreated, true)
  assert.equal((await scheduleRows(beer)).length, 2)
})

test('#87 改过再复述（带 replacesConfirmToken）：旧版本从卡片消失，确认后待确认清空', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  const first = await createScheduleItems(beer.context, { items: [{ title: '复盘这周的文章' }] })
  const revised = { title: '复盘本周文章并记进 Less', scheduled: '2026-11-12', duration: '1.5h' }
  const second = await createScheduleItems(beer.context, { items: [revised], replacesConfirmToken: first.confirmToken })

  const entries = await pendingEntries(beer)
  assert.deepEqual(entries.map(entry => entry.items[0].title), ['复盘本周文章并记进 Less'])

  await createScheduleItems(beer.context, { items: [revised], confirmToken: second.confirmToken })
  assert.deepEqual(await pendingEntries(beer), [])
  assert.equal((await scheduleRows(beer)).length, 1)
})

test('#87 改过再复述但 AI 没带旧确认码：标题相同的旧版本也被替换', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: [BLOG] })
  const revised = { ...BLOG, scheduled: '2026-11-12', duration: '1.5h' }
  const second = await createScheduleItems(beer.context, { items: [revised] })

  const entries = await pendingEntries(beer)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].items[0].scheduled, '2026-11-12')

  await createScheduleItems(beer.context, { items: [revised], confirmToken: second.confirmToken })
  assert.deepEqual(await pendingEntries(beer), [], '截图里那种「确认后卡片还挂着旧版本」不再出现')
})

test('#87 标题不同的两批待确认互不影响', async t => {
  const beer = await startBeer(t, { vault: {}, now: NOW })
  await createScheduleItems(beer.context, { items: [BLOG] })
  await createScheduleItems(beer.context, { items: [INTERVIEWS[0]] })
  assert.equal((await pendingEntries(beer)).length, 2)
})
