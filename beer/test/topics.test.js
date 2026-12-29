import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, listFiles } from './helpers/beer.js'

const MODEL_PATH = 'POST /inference/go/openai/v1/chat/completions'
const MATERIAL_MEETING = '内容库/素材/2026-11-04-周会'
const MATERIAL_FEEDBACK = '内容库/素材/2026-11-05-读者反馈'

const VAULT = {
  [`${MATERIAL_MEETING}/index.md`]: `---
类型: 录音
标签: [AI 工具, 写作]
状态: 可用
---
# 周会记录

每周二出选题简报；知乎、小红书先半自动跑一个月。
`,
  [`${MATERIAL_FEEDBACK}/index.md`]: `---
类型: 读者反馈
标签: [写作]
状态: 待整理
---
# 读者来信

读者问：你怎么安排写作时间？
`,
  '读书笔记/2026-11-03-卡片笔记.md': `# 卡片笔记

写作是把想法写下来再整理。` + '甲'.repeat(400) + '超过四百字的标记。\n',
  '内容库/素材/2025-01-01-旧素材/index.md': `---
类型: 文字
标签: [写作]
---
# 旧素材

不该出现的过期素材。
`,
  '.trash/2026-11-02-旧笔记/index.md': '# 旧笔记\n\n不该出现的回收站笔记。\n',
  '内容库/文章/2026-11-04-旧文/index.md': `---
标题: 旧文
状态: 草稿
日期: 2026-11-04
---

# 旧文

不该出现的文章正文。
`,
  '内容库/选题简报/2026-11-01.md': `---
日期: 2026-11-01
类型: 选题简报
状态: 已生成
---

# 2026-11-01 选题简报

不该出现的旧简报。
`,
}

const ANGLES = [
  {
    title: '小团队别先上自动化',
    why: '周会里反复提到流程比工具重要。',
    materials: [MATERIAL_MEETING],
  },
  {
    title: '会议纪要到底谁来写',
    why: '读者来信问到了写作分工。',
    materials: [MATERIAL_FEEDBACK],
  },
  {
    title: '半自动发布每月省多少时间',
    why: '半自动已经跑了一个月，有真实数据。',
    materials: [],
  },
]

/** 假模型：记录调用次数，默认回一份合法的角度 JSON。 */
async function startFakeModel(t, reply = () => JSON.stringify({ angles: ANGLES })) {
  let calls = 0
  const fake = await startFake(t, {
    [MODEL_PATH]: (_req, body) => {
      calls++
      const result = reply(calls, body)
      if (result && typeof result === 'object' && 'choices' in result) return result
      if (result && typeof result === 'object' && typeof result.status === 'number') return result
      return { choices: [{ message: { content: String(result) } }] }
    },
  })
  return Object.assign(fake, { calls: () => calls })
}

const newBeer = (t, model, more = {}) => startBeer(t, {
  vault: VAULT,
  config: { opencodeGoBase: model.url },
  secrets: { 'opencode-go-api-key': 'go-key' },
  now: () => new Date('2026-11-06T10:00:00Z'),
  ...more,
})

const vaultFiles = async beer => (await listFiles(beer.vault)).map(p => p.replaceAll('\\', '/'))

/** 按接口约定拆出 frontmatter 和正文（测试里的独立实现）。 */
function parseNote(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content)
  const meta = {}
  if (!m) return { meta, body: content }
  for (const line of m[1].split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at > 0) meta[line.slice(0, at).trim()] = line.slice(at + 1).trim()
  }
  return { meta, body: content.slice(m[0].length).replace(/^\r?\n/, '') }
}

/** frontmatter 里的 `素材:` 块（只给断言用）。 */
function materialLines(content) {
  const { meta } = parseNote(content)
  assert.equal('素材' in meta, true, 'index.md 开头要有 素材: 字段')
  return content
    .split(/\r?\n/)
    .filter(line => /^\s*-\s+.*\[\[/.test(line))
    .map(line => /\[\[([^\]]+)\]\]/.exec(line)?.[1])
    .filter(Boolean)
}

test('选角度建选题：新建状态为「选题」的文章，正文是 # 标题加「为什么值得写」引用，frontmatter 带素材链接', async t => {
  const model = await startFakeModel(t)
  const beer = await newBeer(t, model)
  await beer.api('GET', '/topics?ensure=1')

  const res = await beer.api('POST', '/topics/articles', {
    title: '小团队别先上自动化',
    why: '周会里反复提到流程比工具重要。',
    materials: [MATERIAL_MEETING, MATERIAL_FEEDBACK + '/index.md'],
  })

  assert.equal(res.status, 201)
  assert.equal(res.body.title, '小团队别先上自动化')
  assert.equal(res.body.status, '选题')
  assert.deepEqual(res.body.materials, [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  assert.deepEqual(res.body.skipped, [])
  assert.match(res.body.path, /^内容库\/文章\/2026-11-06-小团队别先上自动化\/index\.md$/)

  const content = await readFile(join(beer.vault, res.body.path), 'utf8')
  const { meta, body } = parseNote(content)
  assert.equal(meta['标题'], '小团队别先上自动化')
  assert.equal(meta['状态'], '选题')
  assert.equal(meta['日期'], '2026-11-06')
  assert.deepEqual(materialLines(content), [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  assert.equal(body, '# 小团队别先上自动化\n\n> 为什么值得写：周会里反复提到流程比工具重要。\n')

  // 选题分页同时列出状态为「选题」的文章。
  const topics = await beer.api('GET', '/topics?ensure=1')
  assert.deepEqual(topics.body.topics.map(a => [a.path, a.status]), [[res.body.path, '选题']])
  const articles = await beer.api('GET', '/articles?status=选题')
  assert.deepEqual(articles.body.articles.map(a => a.path), [res.body.path])
})

test('选角度建选题：素材也能按标题认出来；不存在的素材回 400 且不建文章', async t => {
  const model = await startFakeModel(t)
  const beer = await newBeer(t, model)

  const byTitle = await beer.api('POST', '/topics/articles', {
    title: '会议纪要到底谁来写',
    materials: ['读者来信'],
  })
  assert.equal(byTitle.status, 201)
  assert.deepEqual(byTitle.body.materials, [MATERIAL_FEEDBACK])

  const before = await vaultFiles(beer)
  const missing = await beer.api('POST', '/topics/articles', {
    title: '不存在的素材',
    materials: ['内容库/素材/2026-11-05-没有这条'],
  })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'material_missing')
  assert.deepEqual(await vaultFiles(beer), before)
})

test('选角度建选题：skipMissing 时跳过笔记路径和不存在的素材，照样建并列出 skipped', async t => {
  const model = await startFakeModel(t)
  const beer = await newBeer(t, model)

  const res = await beer.api('POST', '/topics/articles', {
    title: '笔记混进了素材引用',
    materials: [MATERIAL_MEETING, '读书笔记/2026-11-03-卡片笔记', '没有这个标题', '读者来信'],
    skipMissing: true,
  })
  assert.equal(res.status, 201)
  assert.deepEqual(res.body.materials, [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  assert.deepEqual(res.body.skipped, ['读书笔记/2026-11-03-卡片笔记', '没有这个标题'])
  const content = await readFile(join(beer.vault, res.body.path), 'utf8')
  assert.deepEqual(materialLines(content), [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  assert.equal(parseNote(content).body, '# 笔记混进了素材引用\n')

  // 全部对不上时也照样建，只是没有 素材: 字段。
  const none = await beer.api('POST', '/topics/articles', {
    title: '全是笔记', materials: ['读书笔记/2026-11-03-卡片笔记'], skipMissing: true,
  })
  assert.equal(none.status, 201)
  assert.deepEqual(none.body.materials, [])
  assert.deepEqual(none.body.skipped, ['读书笔记/2026-11-03-卡片笔记'])
  assert.equal(await readFile(join(beer.vault, none.body.path), 'utf8'),
    '---\n标题: 全是笔记\n状态: 选题\n日期: 2026-11-06\n---\n\n# 全是笔记\n')
})

test('多选素材放进选题：合并去重，正文和其余 frontmatter 逐字不变，素材一侧不写反向记录', async t => {
  const model = await startFakeModel(t)
  const beer = await newBeer(t, model)
  const created = await beer.api('POST', '/topics/articles', {
    title: '把素材放进选题',
    materials: [MATERIAL_MEETING],
  })
  const path = created.body.path
  const before = await readFile(join(beer.vault, path), 'utf8')
  const meetingBefore = await readFile(join(beer.vault, MATERIAL_MEETING, 'index.md'), 'utf8')
  const feedbackBefore = await readFile(join(beer.vault, MATERIAL_FEEDBACK, 'index.md'), 'utf8')

  const res = await beer.api('POST', '/topics/materials', {
    path,
    materials: [MATERIAL_FEEDBACK, MATERIAL_MEETING, MATERIAL_MEETING + '/index.md'],
  })

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.materials, [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  const after = await readFile(join(beer.vault, path), 'utf8')
  assert.deepEqual(materialLines(after), [MATERIAL_MEETING, MATERIAL_FEEDBACK])
  // 正文逐字不变；frontmatter 里除 素材: 外逐字不变。
  assert.equal(parseNote(after).body, parseNote(before).body)
  assert.equal(
    after.replace(/\n素材:\r?\n(?:\s*-\s+.*\r?\n)+/, '\n').replace(/\r\n/g, '\n'),
    before.replace(/\n素材:\r?\n(?:\s*-\s+.*\r?\n)+/, '\n').replace(/\r\n/g, '\n'),
  )
  // 素材一侧没有任何反向记录。
  assert.equal(await readFile(join(beer.vault, MATERIAL_MEETING, 'index.md'), 'utf8'), meetingBefore)
  assert.equal(await readFile(join(beer.vault, MATERIAL_FEEDBACK, 'index.md'), 'utf8'), feedbackBefore)
})

test('多选素材放进选题：只接受状态为「选题」的文章，也不接受不存在的素材', async t => {
  const model = await startFakeModel(t)
  const beer = await newBeer(t, model)
  const draftPath = '内容库/文章/2026-11-04-旧文/index.md'
  const before = await readFile(join(beer.vault, draftPath), 'utf8')

  const notTopic = await beer.api('POST', '/topics/materials', {
    path: draftPath,
    materials: [MATERIAL_MEETING],
  })
  assert.equal(notTopic.status, 409)
  assert.equal(notTopic.body.error.code, 'article_not_topic')
  assert.equal(await readFile(join(beer.vault, draftPath), 'utf8'), before)

  const created = await beer.api('POST', '/topics/articles', { title: '素材校验' })
  const missing = await beer.api('POST', '/topics/materials', {
    path: created.body.path,
    materials: ['内容库/素材/2026-11-05-没有这条'],
  })
  assert.equal(missing.status, 400)
  assert.equal(missing.body.error.code, 'material_missing')
  assert.equal(await readFile(join(beer.vault, created.body.path), 'utf8'), `---\n标题: 素材校验\n状态: 选题\n日期: 2026-11-06\n---\n\n# 素材校验\n`)
})

test('选题分页不再生成简报（#92）：GET /topics 只列选题文章，不调模型、不写文件，旧简报原样保留', async t => {
  const model = await startFakeModel(t)
  const oldBrief = '---\n类型: 选题简报\n---\n\n# 2026-11-01 选题简报\n\n旧角度\n'
  const beer = await newBeer(t, model, { vault: { ...VAULT, '内容库/选题简报/2026-11-01.md': oldBrief } })
  const before = await vaultFiles(beer)

  const res = await beer.api('GET', '/topics?ensure=1')

  assert.equal(res.status, 200)
  assert.deepEqual(Object.keys(res.body), ['topics'])
  assert.equal(model.calls(), 0)
  assert.deepEqual(await vaultFiles(beer), before)
  assert.equal(await readFile(join(beer.vault, '内容库/选题简报/2026-11-01.md'), 'utf8'), oldBrief)
  assert.equal((await beer.api('POST', '/topics/brief/regenerate')).status, 404)
  assert.equal((await beer.api('GET', '/topics/discuss?angle=x')).status, 404)
  assert.equal((await beer.api('POST', '/home/brief/regenerate')).status, 404)

  // 搜索仍能搜到旧简报
  const search = await beer.api('GET', '/search?q=' + encodeURIComponent('旧角度'))
  assert.deepEqual(search.body.groups.flatMap(g => g.hits.map(hit => hit.path)), ['内容库/选题简报/2026-11-01.md'])
})
