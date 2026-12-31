// 契约样例能被识别、对话工具只列清单、旧说明自动更新。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { modelDestination } from '../src/managed-catalog.js'
import { videoOf } from '../src/managed-video.js'
import { summaryOf, withSummary, summaryBlock } from '../src/managed-summary.js'
import { linkTools, taskTools } from '../src/task-tools.js'
import { startBeer } from './helpers/beer.js'

const operations = JSON.parse(await readFile(new URL('../../contracts/v1/operations.json', import.meta.url)))
const offers = Object.entries(operations).map(([id, item]) => ({ id, major: 1, ...item, state: 'ready', approval: 'per_run',
  offer_revision: 'a'.repeat(64), delivery_targets: ['work'] }))

/** 目录直接用契约样例，不连 Home。 */
async function setup(t) {
  const beer = await startBeer(t)
  const { catalog } = beer.context.services
  const known = { video: videoOf(offers, ['work']).offer, summary: summaryOf(offers, ['work'], modelDestination).offer }
  t.mock.method(catalog, 'get', name => known[name])
  t.mock.method(catalog, 'refresh', async () => {})
  t.mock.method(beer.context.services.managed, 'binding', async () =>
    ({ base: 'https://home.example', homeId: 'h', deviceId: 'd', generation: 'g', targets: ['work'] }))
  return beer
}

test('契约里的视频和摘要操作可用，任一去向变动都不再识别', () => {
  assert.equal(videoOf(offers, ['work']).summary.state, 'ready')
  assert.equal(summaryOf(offers, ['work'], modelDestination).summary.state, 'ready')
  const changed = structuredClone(offers)
  for (const item of changed) item.data_use.push({ material: 'x', destination: 'elsewhere' })
  assert.equal(videoOf(changed, ['work']).summary.state, 'unsupported')
  assert.equal(summaryOf(changed, ['work'], modelDestination).summary.state, 'unsupported')
})

test('视频平台的长短链都能提交，主页和伪装网址不能', async t => {
  const beer = await setup(t)
  const links = ['https://www.bilibili.com/video/BV1xx411c7mD', 'https://b23.tv/abc123', 'https://www.youtube.com/watch?v=a1',
    'https://youtu.be/a1', 'https://www.zhihu.com/zvideo/123']
  const bad = ['https://www.youtube.com/', 'https://user@www.youtube.com/watch?v=1', 'https://www.youtube.com:444/watch?v=1',
    'https://www.zhihu.com/question/1']
  const { body } = await beer.api('POST', '/managed/links/inspect', { text: [...links, ...bad].join('\n'), target: 'work' })
  assert.deepEqual(body.items.filter(i => i.operation === 'video.transcribe').map(i => i.url), links)
  assert.ok(body.items.filter(i => bad.includes(i.url)).every(i => i.reason))
})

test('对话里调用后直接提交，不支持的逐条说明，没有可提交的就报原因', async t => {
  const beer = await setup(t)
  const [tool] = linkTools(beer.context)
  await assert.rejects(tool.execute({ text: 'https://example.com/a' }, {}), /暂不支持这个网站/)
  const sent = []
  t.mock.method(beer.context.services.managed, 'request', async (_binding, path, options) => {
    sent.push(path)
    if (path === '/v1/plans') return { status: 200, body: { ...options.json, plan_id: '1'.repeat(32), plan_digest: '2'.repeat(64),
      outputs: ['source.json', 'transcript.md'], retention: 'until_manual_removal', expires_in_seconds: 300, disclosures: [] } }
    if (path.endsWith('/confirm')) return { status: 200, body: { state: 'confirmed' } }
    await options.guard()
    return { status: 202, body: { run_id: '3'.repeat(32), status_url: '/v1/runs/' + '3'.repeat(32), status: 'queued',
      step: 'transcription', attempt: 1, retryable: false } }
  })
  const { text } = await tool.execute({ text: '帮我存 https://youtu.be/a1 和 https://example.com/a', summary: '不生成' }, {})
  assert.match(text, /已提交 1 条/)
  assert.match(text, /没有提交 · https:\/\/example\.com\/a · 暂不支持这个网站/)
  assert.equal(sent.filter(path => path === '/v1/runs').length, 1)
})

test('任务工具说明失败原因，按段读出文字稿，不能读到素材以外的文件', async t => {
  const beer = await setup(t)
  const folder = '内容库/素材/2026-12-31-视频'
  await mkdir(join(beer.vault, folder), { recursive: true })
  await writeFile(join(beer.vault, folder, 'transcript.md'), '字'.repeat(20_001))
  const vault = (await beer.context.state.get('vault')).path
  const binding = { base: 'https://home.example', homeId: 'h', deviceId: 'd', generation: 'g', targets: ['work'] }
  await beer.context.state.set('managed', binding)
  const row = (id, patch) => beer.context.state.set('link-run-' + id, { id, vault, binding, created: 1, index: 0, batchId: 'b',
    operation: 'video.transcribe', target: 'work', url: 'https://youtu.be/a1', ...patch })
  const [bad, good] = ['1', '2'].map(n => n.repeat(8) + '-0000-0000-0000-000000000000')
  await row(bad, { status: 'failed', reason: 'login_required' })
  await row(good, { status: 'succeeded', runId: '3'.repeat(32) })
  t.mock.method(beer.context.services.deliveries, 'list', async () => ({ scope: 's', deliveries: [{ run_id: '3'.repeat(32),
    delivery_id: '4'.repeat(32), status: 'acknowledged', local: { path: folder + '/index.md', status: 'acknowledged', operation: 'video.transcribe' } }] }))
  const [list, read] = taskTools(beer.context)
  const { text } = await list.execute({}, {})
  assert.match(text, /失败，网站要求登录/)
  assert.match(text, /已入库 内容库\/素材\/2026-12-31-视频/)
  const first = (await read.execute({ id: good, part: '文字稿' }, {})).text
  assert.match(first, /offset 20000/)
  assert.equal((await read.execute({ id: good, part: '文字稿', offset: 20_000 }, {})).text, '字')
  await assert.rejects(read.execute({ id: good, part: '摘要' }, {}), /没有摘要/)
  await assert.rejects(read.execute({ id: good, part: '../../index.md' }, {}), /选择/)
  await assert.rejects(read.execute({ id: bad, part: '文字稿' }, {}), /还没有入库/)
})

test('没改过的旧版素材说明自动换新，改过的保留并提示', async t => {
  const beer = await startBeer(t)
  const path = join(beer.vault, '内容库/素材/说明.md')
  await beer.api('POST', '/materials/init', {})
  const current = await readFile(path, 'utf8')
  await writeFile(path, await readFile(new URL('./fixtures/guide-v0.2.1.md', import.meta.url)))
  assert.equal((await beer.api('GET', '/materials')).body.notice, undefined)
  assert.equal(await readFile(path, 'utf8'), current)
  const edited = current + '\n平台链接仅保存网址。\n'
  await writeFile(path, edited)
  assert.match((await beer.api('GET', '/materials')).body.notice, /没有自动更新/)
  assert.equal(await readFile(path, 'utf8'), edited)
  await writeFile(path, current)
  assert.equal((await beer.api('GET', '/materials')).body.notice, undefined)
})

test('摘要段可替换，手改或删除后不再写回，模型输出不能带进外链图片', () => {
  const note = '---\n标题: a\n---\n# 标题\n\n正文\n'
  const first = withSummary(note, '第一版')
  assert.match(first, /# 标题\n\n<!-- beer-summary -->\n## 摘要\n\n第一版/)
  assert.match(withSummary(first, '第二版', '第一版'), /第二版/)
  assert.equal(withSummary(first.replace('第一版', '我改的'), '第二版', '第一版'), undefined)
  assert.equal(withSummary(note, '第二版', '第一版'), undefined)
  const block = summaryBlock('![x](https://example.invalid/a) !![y](https://example.invalid/b) <img src="https://example.invalid/c"> <!-<!---- /beer-summary --> <https://example.com>')
  assert.doesNotMatch(block, /!\[|<img/)
  assert.equal(block.match(/<!--/g).length, 2)
  assert.match(block, /<https:\/\/example.com>/)
})
