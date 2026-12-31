import test from 'node:test'
import assert from 'node:assert/strict'
import { startBeer } from './helpers/beer.js'
import { referenceLine } from '../src/managed-notes.js'

const TODAY = '2026-11-06'
const PATH = `内容库/未知之境/${TODAY}.md`

const unknownFile = (date, title) => `---\n日期: ${date}\n类型: 未知之境\n标题: ${title}\n提示词:\n生成时间: ${date}T01:00:00.000Z\n---\n\n# ${title}\n\n正文。\n`
test('只读本地文章，未创建时返回空列表', async t => {
  const beer = await startBeer(t)

  const res = await beer.api('GET', '/unknown')

  assert.equal(res.status, 200)
  assert.equal(res.body.exists, false)
  assert.deepEqual(res.body.entries, [])
})

test('往期：列表按日期倒序，GET /unknown/entry 读一篇；不是未知之境的路径 400', async t => {
  const beer = await startBeer(t, {
    vault: {
      '内容库/未知之境/2026-11-01.md': unknownFile('2026-11-01', '十一月一日'),
      '内容库/未知之境/2026-11-03.md': unknownFile('2026-11-03', '十一月三日'),
    },
  })

  const list = await beer.api('GET', '/unknown')
  assert.deepEqual(list.body.entries.map(e => e.date), ['2026-11-03', '2026-11-01'])

  const entry = await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/未知之境/2026-11-01.md'))
  assert.equal(entry.status, 200)
  assert.equal(entry.body.essay.title, '十一月一日')
  assert.match(entry.body.essay.content, /# 十一月一日/)

  assert.equal((await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/文章/a.md'))).status, 400)
  assert.equal((await beer.api('GET', '/unknown/entry?path=' + encodeURIComponent('内容库/未知之境/2026-10-01.md'))).status, 404)
})

test('参考文献一行：没有的字段省略', () => {
  assert.equal(referenceLine({ n: 3, url: 'https://x.example/a', accessed_at: '2026-11-06' }),
    '[3] <https://x.example/a>（访问于 2026-11-06）')
  assert.equal(referenceLine({ n: 4, title: 'T', site: 'S', url: 'https://x.example/b' }),
    '[4] T. S. <https://x.example/b>')
})

test('未知之境的文件能在搜索里搜到，归到「未知之境」分页', async t => {
  const beer = await startBeer(t, { vault: { [PATH]: unknownFile(TODAY, '可以搜到的一篇') } })

  const res = await beer.api('GET', '/search?q=' + encodeURIComponent('可以搜到'))

  assert.deepEqual(res.body.groups.map(g => g.tabId), ['unknown'])
  assert.equal(res.body.groups[0].hits[0].kind, 'unknown')
})
