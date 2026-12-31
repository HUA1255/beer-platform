// 搜索基准：建一个临时资料库，走 HTTP 接口测耗时，结束后删除。不碰真实资料库。
//   node scripts/bench-search.mjs [素材数，默认 3000]
// 命中数逐条和直接扫库对照，对不上或 p95 超过 200 ms 时以失败退出。
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { startBeer } from '../test/helpers/beer.js'
import { scanSearch } from '../src/modules/search.js'

const COUNT = Number(process.argv[2] ?? 3000)
const ROUNDS = 5
const TARGET_MS = 200
if (!Number.isInteger(COUNT) || COUNT < 1) throw new Error('素材数必须是正整数')

const WORDS = '今天整理录音素材文章笔记电脑同步资料方法记录观察讨论项目时间问题结果分享工具流程内容选题读者反馈计划复盘'
let seed = 42
const random = n => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
function body(i) {
  const lines = []
  for (let line = 0; line < 20; line++) {
    let text = ''
    while (text.length < 50) text += WORDS[random(WORDS.length)]
    lines.push(text + '。')
  }
  if (i % 100 === 0) lines[10] += '湖边飞过一只白鹭。'
  if (i % 7 === 0) lines[15] += '用 Syncthing 同步 #效率'
  return lines.join('\n\n')
}
const pathOf = i => `内容库/素材/2026-11-${String(i % 28 + 1).padStart(2, '0')}-笔记${i}/index.md`
const vault = {}
for (let i = 0; i < COUNT; i++) {
  vault[pathOf(i)] = `---\n标签: [${i % 3 ? '生活' : '写作'}, 测试]\n状态: ${i % 4 ? '草稿' : '成稿'}\n类型: ${i % 5 ? '笔记' : '链接'}\n---\n# 笔记 ${i}\n\n${body(i)}\n`
}

const QUERIES = [
  ['中文词', '白鹭'], ['跨词子串', '飞过一只'], ['单字', '鹭'], ['英文大小写', 'SYNCTHING'], ['多词', '白鹭 syncthing'],
  ['无命中', '完全不存在的词'], ['标签', '#效率'], ['标签+状态+类型', '#写作 状态:成稿 类型:链接'], ['状态+关键词', '状态:成稿 白鹭'],
  ['只搜素材页', '白鹭', '&scope=materials'], ['含回收站', '白鹭', '&includeTrash=1'], ['全部命中', '笔记'],
]

const cleanups = []
const t = { after: fn => cleanups.push(fn) }
const percentile = (list, p) => [...list].sort((a, b) => a - b)[Math.ceil(list.length * p) - 1]
const ms = value => value.toFixed(1).padStart(8)
setFlagsFromString('--expose-gc')
const gc = runInNewContext('gc')
const heapMb = () => { gc(); gc(); return process.memoryUsage().heapUsed / 1024 / 1024 }

async function timed(action) {
  const startedAt = performance.now()
  const result = await action()
  return { result, ms: performance.now() - startedAt }
}
async function find(beer, query, more = '') {
  const { result, ms } = await timed(() => beer.api('GET', '/search?q=' + encodeURIComponent(query) + more))
  assert.equal(result.status, 200)
  return { body: result.body, ms }
}

try {
  let beer = await startBeer(t, { vault })
  await new Promise(resolve => setTimeout(resolve, 200))
  console.log(`Node ${process.version}，${cpus()[0]?.model}，${COUNT} 条素材，每条约 1000 个中文字\n`)

  const before = heapMb()
  const first = await find(beer, '白鹭')
  console.log(`首次建缓存并搜索   ${ms(first.ms)} ms`)
  console.log(`缓存占用内存       ${ms(heapMb() - before)} MB（磁盘 0）`)

  const rows = QUERIES.map(([label, query, more]) => ({ label, query, more, times: [] }))
  for (const row of rows) await find(beer, row.query, row.more) // 预热
  for (let round = 0; round < ROUNDS; round++) {
    for (const row of rows) {
      const { body, ms } = await find(beer, row.query, row.more)
      row.times.push(ms)
      row.body = body
    }
  }
  for (const row of rows) {
    const { result, ms } = await timed(() => scanSearch(beer.context, new URLSearchParams('q=' + encodeURIComponent(row.query) + (row.more ?? ''))))
    row.scan = ms
    assert.equal(JSON.stringify(row.body), JSON.stringify(result), `「${row.query}」和直接扫库不一致`)
  }
  console.log('\n     命中    p50 ms    p95 ms   直接扫库 ms   查询')
  for (const row of rows) {
    console.log(`${String(row.body.total).padStart(9)}  ${ms(percentile(row.times, 0.5))}  ${ms(percentile(row.times, 0.95))}  ${ms(row.scan)}       ${row.label}：${row.query}${row.more ?? ''}`)
  }
  const all = rows.flatMap(row => row.times)
  const p95 = percentile(all, 0.95)
  console.log(`\n共 ${all.length} 次：p50 ${percentile(all, 0.5).toFixed(1)} ms，p95 ${p95.toFixed(1)} ms，最慢 ${Math.max(...all).toFixed(1)} ms；命中内容全部和直接扫库一致`)

  const changes = []
  for (let i = 0; i < 10; i++) {
    const mark = `变更标记${i}号`
    const { ms } = await timed(async () => {
      await writeFile(join(beer.vault, pathOf(i)), `# 改过\n\n${mark}\n`)
      assert.equal((await find(beer, mark)).body.total, 1)
    })
    changes.push(ms)
  }
  console.log(`改一篇到搜到       p50 ${percentile(changes, 0.5).toFixed(1)} ms，最慢 ${Math.max(...changes).toFixed(1)} ms（10 次）`)

  beer = await beer.restart()
  console.log(`重启后首次搜索     ${ms((await find(beer, '白鹭')).ms)} ms`)
  const rebuilt = await beer.api('POST', '/search/rebuild')
  assert.equal(rebuilt.body.files, COUNT)
  console.log(`手动重建           ${ms(rebuilt.body.ms)} ms，${rebuilt.body.files} 个文件`)

  if (p95 > TARGET_MS) {
    console.error(`p95 超过目标 ${TARGET_MS} ms`)
    process.exitCode = 1
  }
} finally {
  for (const fn of cleanups.reverse()) await fn()
}
