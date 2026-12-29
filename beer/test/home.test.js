// 首页的接口测试（#23）：只通过 /api/beer/ 验证汇总结果——待发布文章、今天的未知之境（#92）、编辑冲突、
// 录音进度、本周产出和规则积累；家里服务、模型都用 startFake 代替。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, deadUrl, listFiles, makeTempDir } from './helpers/beer.js'

const MODEL_PATH = 'POST /inference/go/openai/v1/chat/completions'
const TODAY = '2026-11-06'
const UNKNOWN_PATH = `内容库/未知之境/${TODAY}.md`
const MAIN = '内容库/文章/2026-11-02-本周成稿/index.md'
const CONFIRMED = '内容库/文章/2026-11-03-待确认/index.md'
const OLD_DRAFT = '内容库/文章/2026-10-10-旧成稿/index.md'
const PUBLISHED = '内容库/文章/2026-11-04-已发布/index.md'
const DRAFT = '内容库/文章/2026-11-05-草稿/index.md'
const TOPIC = '内容库/文章/2026-11-06-新选题/index.md'

const note = (title, status, date, body = '') => `---
标题: ${title}
状态: ${status}
日期: ${date}
---

# ${title}

${body}`

/** 带 状态时间 的文章开头（#48：改状态时写进 frontmatter）。 */
const noteWithStatusTime = (title, status, date, statusTime, body = '') => `---
标题: ${title}
状态: ${status}
状态时间: ${statusTime}
日期: ${date}
---

# ${title}

${body}`

const material = (title) => `---
类型: 文字
标签: [写作]
状态: 可用
---

# ${title}

素材正文。
`

const UNKNOWN = `---
日期: ${TODAY}
类型: 未知之境
标题: 深海里的鲸落
提示词:
生成时间: 2026-11-06T01:00:00.000Z
---

# 深海里的鲸落

正文 [1]。

## 参考文献

[1] Whale fall. Wikipedia. <https://en.wikipedia.org/wiki/Whale_fall>（访问于 ${TODAY}）
`

const VAULT = {
  [MAIN]: note('本周成稿', '成稿', '2026-11-02'),
  [CONFIRMED]: note('待确认', '已确认', '2026-11-03'),
  [OLD_DRAFT]: note('旧成稿', '成稿', '2026-10-10'),
  [PUBLISHED]: note('已发布', '已发布', '2026-11-04'),
  [DRAFT]: note('草稿', '草稿', '2026-11-05'),
  [TOPIC]: note('新选题', '选题', '2026-11-06'),
  '内容库/素材/2026-11-02-周会/index.md': material('周会'),
  '内容库/素材/2026-11-01-周日素材/index.md': material('周日素材'),
  '内容库/素材/2026-10-05-旧素材/index.md': material('旧素材'),
  '内容库/素材/随手笔记/index.md': material('随手笔记'),
  [UNKNOWN_PATH]: UNKNOWN,
  '内容库/未知之境/2026-11-01.md': UNKNOWN.replaceAll(TODAY, '2026-11-01'),
  '内容库/规则/硬规则.md': '# 我的硬规则\n\n- 硬规则一\n- 硬规则二\n',
  '内容库/规则/软规则.md': '# 我的软规则\n\n- 软规则一\n',
}

/** 用注入的本地时间改文件修改时间（周统计看修改时间）。 */
async function setMtime(beer, path, localIso) {
  const when = new Date(localIso)
  await utimes(join(beer.vault, path), when, when)
}

/** 起一个连得上、但没有录音的家里服务。 */
async function emptyHome(t) {
  return startFake(t, { 'GET /recordings': () => ({ recordings: [] }) })
}

test('GET /home：汇总待确认发布、正在写、今天的未知之境、本周产出和规则积累', async t => {
  const home = await emptyHome(t)
  const beer = await startBeer(t, {
    vault: VAULT,
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })
  await beer.api('PUT', '/rules/settings', { enabled: true })
  await setMtime(beer, MAIN, '2026-11-02T12:00:00')
  await setMtime(beer, CONFIRMED, '2026-11-03T12:00:00')
  await setMtime(beer, OLD_DRAFT, '2026-10-10T12:00:00')
  await setMtime(beer, PUBLISHED, '2026-11-04T12:00:00')
  await setMtime(beer, DRAFT, '2026-11-05T12:00:00')
  await setMtime(beer, TOPIC, '2026-11-06T12:00:00')
  await setMtime(beer, '内容库/素材/随手笔记/index.md', '2026-11-02T12:00:00')

  const res = await beer.api('GET', '/home')

  assert.equal(res.status, 200)
  assert.equal(res.body.date, TODAY)
  assert.deepEqual(res.body.tasks.publishPending, [
    {
      path: CONFIRMED,
      title: '待确认',
      status: '已确认',
      statusTime: new Date('2026-11-03T12:00:00').toISOString(),
      statusTimeSource: 'mtime',
      waitedDays: 3,
      waitedLong: true,
      words: 4,
      platforms: [{ platform: '知乎', state: '未生成' }, { platform: '小红书', state: '未生成' }],
      action: 'publish',
    },
    {
      path: MAIN,
      title: '本周成稿',
      status: '成稿',
      statusTime: new Date('2026-11-02T12:00:00').toISOString(),
      statusTimeSource: 'mtime',
      waitedDays: 4,
      waitedLong: true,
      words: 5,
      platforms: [{ platform: '知乎', state: '未生成' }, { platform: '小红书', state: '未生成' }],
      action: 'confirm',
    },
    {
      path: OLD_DRAFT,
      title: '旧成稿',
      status: '成稿',
      statusTime: new Date('2026-10-10T12:00:00').toISOString(),
      statusTimeSource: 'mtime',
      waitedDays: 27,
      waitedLong: true,
      words: 4,
      platforms: [{ platform: '知乎', state: '未生成' }, { platform: '小红书', state: '未生成' }],
      action: 'confirm',
    },
  ])
  // 「正在写」只列选题和草稿，按最近改过的在前。
  assert.deepEqual(res.body.tasks.writing, [
    { path: TOPIC, title: '新选题', status: '选题', progress: 15 },
    { path: DRAFT, title: '草稿', status: '草稿', progress: 50 },
  ])
  assert.deepEqual(res.body.tasks.unknown, {
    path: UNKNOWN_PATH, exists: true, title: '深海里的鲸落', status: 'ready',
  })
  assert.deepEqual(res.body.tasks.editConflicts, [])
  assert.equal('recordings' in res.body, false)
  assert.equal(home.requests.length, 0, '首屏不访问家里')
  // 本周从周一 2026-11-02 起算：周日的素材不算；没有日期前缀的素材按修改时间算。
  assert.deepEqual(res.body.week, { since: '2026-11-02', materials: 2, drafts: 1, published: 1 })
  assert.deepEqual(res.body.rules, { enabled: true, hard: 2, soft: 1, pending: 0 })
})

test('GET /home：等你处理带状态时间、等了几天、字数和各平台版本状态', async t => {
  const home = await emptyHome(t)
  const FINAL = '内容库/文章/2026-11-01-成稿带平台/index.md'
  const CONFIRMED = '内容库/文章/2026-11-05-已确认带平台/index.md'
  const LEGACY = '内容库/文章/2026-10-01-旧成稿无状态时间/index.md'
  const finalTime = new Date(2026, 10, 3, 9, 0, 0).toISOString()
  const confirmedTime = new Date(2026, 10, 5, 21, 40, 0).toISOString()
  const beer = await startBeer(t, {
    vault: {
      [FINAL]: noteWithStatusTime('成稿带平台', '成稿', '2026-11-01', finalTime, '一二三'),
      [FINAL.replace('/index.md', '/知乎.md')]: '知乎版本',
      [CONFIRMED]: noteWithStatusTime('已确认带平台', '已确认', '2026-11-05', confirmedTime, '正文'),
      [CONFIRMED.replace('/index.md', '/知乎.md')]: '知乎版本',
      [LEGACY]: note('旧成稿无状态时间', '成稿', '2026-10-01', '正文'),
    },
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date(2026, 10, 6, 10, 0, 0),
  })
  await setMtime(beer, FINAL, '2026-11-01T09:00:00')
  await setMtime(beer, CONFIRMED, '2026-11-05T21:40:00')
  await setMtime(beer, LEGACY, '2026-11-02T09:00:00')

  const res = await beer.api('GET', '/home')
  assert.equal(res.status, 200)
  const byPath = Object.fromEntries(res.body.tasks.publishPending.map(item => [item.path, item]))

  // 成稿：状态时间来自 frontmatter；按本机日历日算 3 天，超过 2 天标红；平台文件只生成了一部分。
  assert.deepEqual(byPath[FINAL], {
    path: FINAL,
    title: '成稿带平台',
    status: '成稿',
    statusTime: finalTime,
    statusTimeSource: 'frontmatter',
    waitedDays: 3,
    waitedLong: true,
    words: 9, // 「#」+「成稿带平台」5 字 +「一二三」3 字
    platforms: [{ platform: '知乎', state: '已生成' }, { platform: '小红书', state: '未生成' }],
    action: 'confirm',
  })

  // 已确认：同样的平台文件显示「待发」；确认时间是状态时间，不算标红。
  assert.deepEqual(byPath[CONFIRMED], {
    path: CONFIRMED,
    title: '已确认带平台',
    status: '已确认',
    statusTime: confirmedTime,
    statusTimeSource: 'frontmatter',
    waitedDays: 1,
    waitedLong: false,
    words: 9, // 「#」+「已确认带平台」6 字 +「正文」2 字
    platforms: [{ platform: '知乎', state: '待发' }, { platform: '小红书', state: '未生成' }],
    action: 'publish',
  })

  // 旧文章没有 状态时间：退回文件修改时间，并标明来源。
  assert.deepEqual(byPath[LEGACY], {
    path: LEGACY,
    title: '旧成稿无状态时间',
    status: '成稿',
    statusTime: new Date('2026-11-02T09:00:00').toISOString(),
    statusTimeSource: 'mtime',
    waitedDays: 4,
    waitedLong: true,
    words: 11, // 「#」+「旧成稿无状态时间」8 字 +「正文」2 字
    platforms: [{ platform: '知乎', state: '未生成' }, { platform: '小红书', state: '未生成' }],
    action: 'confirm',
  })
})

test('GET /home：改状态后按 状态时间 算等了几天，不用文件修改时间；超过 2 天标红', async t => {
  const home = await emptyHome(t)
  const path = '内容库/文章/2026-10-20-后来成稿/index.md'
  let now = new Date(2026, 10, 6, 10, 0, 0)
  const beer = await startBeer(t, {
    vault: { [path]: `---\n标题: 后来成稿\n状态: 草稿\n日期: 2026-10-20\n---\n\n# 后来成稿\n\n正文。\n` },
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => now,
  })
  // 文件很久没动过（修改时间是 10 天前）；改状态后应该只看 状态时间。
  await setMtime(beer, path, '2026-10-27T09:00:00')

  assert.equal((await beer.api('POST', '/articles/status', { path, status: '成稿' })).status, 200)
  const itemAt = async () => (await beer.api('GET', '/home')).body.tasks.publishPending[0]

  const sameDay = await itemAt()
  assert.equal(sameDay.statusTime, now.toISOString())
  assert.equal(sameDay.statusTimeSource, 'frontmatter')
  assert.equal(sameDay.waitedDays, 0)
  assert.equal(sameDay.waitedLong, false)

  now = new Date(2026, 10, 8, 10, 0, 0)
  const twoDays = await itemAt()
  assert.equal(twoDays.waitedDays, 2)
  assert.equal(twoDays.waitedLong, false, '2 天还不算「超过 2 天」')

  now = new Date(2026, 10, 9, 10, 0, 0)
  const threeDays = await itemAt()
  assert.equal(threeDays.waitedDays, 3)
  assert.equal(threeDays.waitedLong, true, '第 3 天起标红')
  assert.equal(threeDays.statusTime, new Date(2026, 10, 6, 10, 0, 0).toISOString(), '状态时间不随查看时间变化')
})

/** 家里返回的一条录音视图（字段和 home/README.md 一致）。 */
function recView(over = {}) {
  return {
    id: 'rec-1',
    filename: '周会.m4a',
    status: 'processing',
    progress: 20,
    steps: [
      { key: 'upload', name: '上传', status: 'done' },
      { key: 'queue', name: '排队', status: 'done' },
      { key: 'transcribe', name: '转写', status: 'running' },
      { key: 'summarize', name: '摘要', status: 'pending' },
      { key: 'store', name: '入库', status: 'pending' },
    ],
    ...over,
  }
}

test('GET /home/recordings：录音只取处理中 / 失败摘要，并带家里的密钥请求列表', async t => {
  const home = await startFake(t, {
    'GET /recordings': () => ({
      recordings: [
        recView({ id: 'rec-1', filename: '周会.m4a', status: 'processing', progress: 62 }),
        recView({ id: 'rec-2', filename: '课程.m4a', status: 'failed', progress: 40 }),
        recView({ id: 'rec-3', filename: '旧录音.m4a', status: 'stored', progress: 100 }),
        recView({ id: 'rec-4', filename: '就绪.m4a', status: 'ready', progress: 90 }),
      ],
    }),
  })
  const beer = await startBeer(t, {
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })

  const res = await beer.api('GET', '/home/recordings')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body, {
    online: true,
    processing: [{ id: 'rec-1', filename: '周会.m4a', title: '周会.m4a', kind: 'recording', progress: 62, step: '转写' }],
    failedCount: 1,
  })
  assert.equal(home.requests.length, 1)
  assert.equal(home.requests[0].method, 'GET')
  assert.equal(home.requests[0].path, '/recordings')
  assert.equal(home.requests[0].headers.authorization, 'Bearer home-key')
})

test('GET /home/recordings：家里连不上时 online=false，接口仍是 200', async t => {
  const beer = await startBeer(t, {
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })

  const res = await beer.api('GET', '/home/recordings')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body, {
    online: false,
    processing: [],
    failedCount: 0,
    error: '家里暂时连不上',
  })
})

test('GET /home/recordings：没启用家里时不发请求', async t => {
  const beer = await startBeer(t, { now: () => new Date('2026-11-06T10:00:00Z') })
  const res = await beer.api('GET', '/home/recordings')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { enabled: false, processing: [], failedCount: 0 })
})

test('GET /home：家里不回应时照常返回，正在写的未知之境也只读本地记录', { timeout: 10_000 }, async t => {
  let hang = false
  let release
  const released = new Promise(resolve => { release = resolve })
  let asked
  const waiting = new Promise(resolve => { asked = resolve })
  const home = await startFake(t, {
    'POST /essays': () => ({ status: 201, body: { id: 'e1', status: 'running' } }),
    'GET /essays/e1': async () => {
      if (hang) { asked(); await released }
      return { id: 'e1', status: 'running' }
    },
  })
  const beer = await startBeer(t, {
    vault: {},
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })
  await beer.api('GET', '/home?ensure=1')
  hang = true
  const ensuring = beer.api('GET', '/home?ensure=1')
  await waiting
  const before = home.requests.length

  const res = await beer.api('GET', '/home')

  assert.equal(res.status, 200)
  assert.equal(res.body.tasks.unknown.status, 'running')
  assert.equal(home.requests.length, before, '首屏不访问家里')
  release()
  assert.equal((await ensuring).status, 200)
})

test('编辑冲突：冲突后首页出现，同一文件只留最新一条，保存成功后消失', async t => {
  const path = '内容库/文章/2026-11-02-本周成稿/index.md'
  const beer = await startBeer(t, {
    vault: { [path]: '# 原文\n' },
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })
  const read = () => beer.api('GET', '/library/file?path=' + encodeURIComponent(path))
  const save = baseVersion => beer.api('PUT', '/library/file', {
    path, content: '# 原文\n\nBeer 里改过\n', baseVersion,
  })

  const first = await read()
  await writeFile(join(beer.vault, path), '# 原文\n\nObsidian 里改过\n')
  const conflicted = await save(first.body.version)
  assert.equal(conflicted.status, 409)

  let home = await beer.api('GET', '/home')
  assert.deepEqual(home.body.tasks.editConflicts, [{ path, detectedAt: '2026-11-06T10:00:00.000Z' }])

  // 再冲突一次：同一路径只保留最新的一条。
  const second = await read()
  await writeFile(join(beer.vault, path), '# 原文\n\nObsidian 又改过\n')
  assert.equal((await save(second.body.version)).status, 409)
  home = await beer.api('GET', '/home')
  assert.equal(home.body.tasks.editConflicts.length, 1)
  assert.equal(home.body.tasks.editConflicts[0].path, path)

  // 读最新版本后保存成功：这条记录被清掉。
  const latest = await read()
  const saved = await save(latest.body.version)
  assert.equal(saved.status, 200)
  assert.equal(await readFile(join(beer.vault, path), 'utf8'), '# 原文\n\nBeer 里改过\n')
  home = await beer.api('GET', '/home')
  assert.deepEqual(home.body.tasks.editConflicts, [])
})

test('GET /home：换了库之后，旧库留下的编辑冲突不再显示', async t => {
  const path = '内容库/文章/2026-11-06-冲突/index.md'
  const beer = await startBeer(t, {
    vault: { [path]: '# 原文\n' },
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
  })
  const first = await beer.api('GET', '/library/file?path=' + encodeURIComponent(path))
  await writeFile(join(beer.vault, path), '# 别处改过\n')
  const res = await beer.api('PUT', '/library/file', { path, content: '# Beer 改\n', baseVersion: first.body.version })
  assert.equal(res.status, 409)
  assert.equal((await beer.api('GET', '/home')).body.tasks.editConflicts.length, 1)

  // 换到另一个库，哪怕里面碰巧有同名路径，也不算这个库的冲突
  const other = await makeTempDir(t, 'beer-vault-2-', { [path]: '# 另一个库\n' })
  assert.equal((await beer.api('PUT', '/vault', { path: other })).status, 200)
  assert.deepEqual((await beer.api('GET', '/home')).body.tasks.editConflicts, [])

  // 换回来，记录还在
  assert.equal((await beer.api('PUT', '/vault', { path: beer.vault })).status, 200)
  assert.equal((await beer.api('GET', '/home')).body.tasks.editConflicts.length, 1)
})

test('GET /home：待转正的规则计入规则积累', async t => {
  const articlePath = '内容库/文章/2026-11-06-规则测试/index.md'
  const zhihuPath = '内容库/文章/2026-11-06-规则测试/知乎.md'
  const rule = '开头要直接给结论'
  const model = await startFake(t, {
    [MODEL_PATH]: (_req, body) => {
      const system = String(body?.messages?.[0]?.content ?? '')
      if (system.includes('写作规则归纳')) {
        return { choices: [{ message: { content: JSON.stringify({ rules: [{ rule, evidence: '补了结论' }] }) } }] }
      }
      return { choices: [{ message: { content: '知乎改写版\n\n这是给知乎的正文。' } }] }
    },
  })
  const beer = await startBeer(t, {
    vault: { [articlePath]: note('规则测试', '成稿', '2026-11-06', '第一段正文。') },
    config: { homeApiBase: await deadUrl(t), opencodeGoBase: model.url },
    secrets: { 'home-api-key': 'home-key', 'opencode-go-api-key': 'go-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })
  await beer.api('PUT', '/rules/settings', { enabled: true })
  const generated = await beer.api('POST', '/articles/versions/generate', { path: articlePath, platforms: ['知乎'] })
  assert.equal(generated.status, 200)

  // 用户在 Obsidian 里改过知乎版，观察三次后这条规则进入待转正。
  await writeFile(join(beer.vault, zhihuPath), (await readFile(join(beer.vault, zhihuPath), 'utf8')) + '\n补了一句结论。\n')
  for (let i = 0; i < 3; i++) {
    assert.equal((await beer.api('POST', '/rules/observe', { path: zhihuPath, platform: '知乎' })).status, 200)
  }

  const home = await beer.api('GET', '/home')

  assert.equal(home.status, 200)
  assert.deepEqual(home.body.rules, { enabled: true, hard: 0, soft: 0, pending: 1 })
})

test('GET /home：带上日程汇总（今天几件 / 几件逾期 / 本周还有几件到期），完整列表在 /schedule', async t => {
  const beer = await startBeer(t, {
    vault: {
      '日程.md': [
        '- [ ] 14:00–15:00 某公司一面 #面试 %%beer id=a1 src=对话%% 📅 2026-11-12',
        '- [ ] 旧稿改完 %%beer id=late src=对话%% 📅 2026-11-11',
        '- [ ] 交专栏稿 %%beer id=week src=快速添加%% 📅 2026-11-13',
        '- [ ] 下周再说 %%beer id=later src=对话%% 📅 2026-11-20',
      ].join('\n') + '\n',
    },
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const res = await beer.api('GET', '/home')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.schedule, {
    path: '日程.md',
    exists: true,
    summary: { today: 1, overdue: 1, dueThisWeek: 1, unscheduled: 0 },
  })
  // 日程栏的完整数据仍由 /schedule 提供，两边口径一致。
  const list = await beer.api('GET', '/schedule')
  assert.deepEqual(list.body.summary, res.body.schedule.summary)
})

test('GET /home：还没有 日程.md 时日程汇总是 0，不建文件', async t => {
  const beer = await startBeer(t, {
    vault: {},
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-12T10:00:00'),
  })

  const res = await beer.api('GET', '/home')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.schedule, {
    path: '日程.md',
    exists: false,
    summary: { today: 0, overdue: 0, dueThisWeek: 0, unscheduled: 0 },
  })
  assert.deepEqual(await listFiles(beer.vault), [])
})

// ---- 今天的未知之境（#92）：首页只汇总状态，详细流程在 unknown.test.js ----

test('GET /home：今天还没有未知之境、也没开始写时 status 是 none，不提交', async t => {
  const home = await emptyHome(t)
  const beer = await startBeer(t, {
    vault: { '内容库/未知之境/2026-11-05.md': UNKNOWN.replaceAll(TODAY, '2026-11-05') },
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })

  const res = await beer.api('GET', '/home')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.tasks.unknown, { path: UNKNOWN_PATH, exists: false, title: null, status: 'none' })
  assert.equal(home.requests.filter(r => r.path.startsWith('/essays')).length, 0)
})

test('GET /home?ensure=1：今天没有就向家里提交一篇，状态 running；写好后变 ready', async t => {
  let essay = { id: 'e1', status: 'running' }
  const home = await startFake(t, {
    'GET /recordings': () => ({ recordings: [] }),
    'POST /essays': () => ({ status: 201, body: { id: 'e1', status: 'running' } }),
    'GET /essays/e1': () => essay,
    'DELETE /essays/e1': () => ({ status: 204, body: undefined }),
  })
  const beer = await startBeer(t, {
    vault: {},
    config: { homeApiBase: home.url },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })

  const first = await beer.api('GET', '/home?ensure=1')

  assert.equal(first.status, 200)
  assert.deepEqual(first.body.tasks.unknown, { path: UNKNOWN_PATH, exists: false, title: null, status: 'running' })
  assert.equal(home.requests.filter(r => r.method === 'POST' && r.path === '/essays').length, 1)

  essay = { id: 'e1', status: 'succeeded', result: { kind: 'essay', title: '首页上的文章', markdown: '正文 [1]。',
    references: [{ n: 1, title: 'A', url: 'https://a.example', site: 'A', accessed_at: '2026-11-06' }] } }
  const second = await beer.api('GET', '/home?ensure=1')

  assert.deepEqual(second.body.tasks.unknown, { path: UNKNOWN_PATH, exists: true, title: '首页上的文章', status: 'ready' })
  assert.equal(home.requests.filter(r => r.method === 'POST' && r.path === '/essays').length, 1, '同一天不重复提交')
  assert.match(await readFile(join(beer.vault, UNKNOWN_PATH), 'utf8'), /# 首页上的文章/)
})

test('GET /home?ensure=1：家里连不上时首页仍 200，tasks.unknown 是 failed 带原因，不写文件', async t => {
  const beer = await startBeer(t, {
    vault: {},
    config: { homeApiBase: await deadUrl(t) },
    secrets: { 'home-api-key': 'home-key' },
    now: () => new Date('2026-11-06T10:00:00Z'),
  })

  const res = await beer.api('GET', '/home?ensure=1')

  assert.equal(res.status, 200)
  assert.equal(res.body.tasks.unknown.status, 'failed')
  assert.equal(res.body.tasks.unknown.exists, false)
  assert.match(res.body.tasks.unknown.error, /家里暂时连不上/)
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(res.body.tasks.publishPending, [])
})
