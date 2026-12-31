// 面板的页面缓存（client/beer-client.js 的 createPageStore）：先显示上次的内容，但写入之后绝不拿出写入前的内容。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const code = await readFile(new URL('../client/beer-client.js', import.meta.url), 'utf8')
let factory
vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })

function open(scope = '甲') {
  const pages = factory.createPageStore()
  pages.use(scope)
  return pages
}
/** 手动控制何时返回的读取。 */
function slow() {
  const calls = []
  return { calls, read: () => new Promise((resolve, reject) => calls.push({ resolve, reject })) }
}
const tick = () => new Promise(resolve => setImmediate(resolve))

test('页面缓存：读过的内容能取回，再读会更新；读失败保留上次的内容', async () => {
  const pages = open()
  assert.equal(pages.peek('/topics'), undefined)
  await pages.get('/topics', async () => 1)
  assert.equal(pages.peek('/topics'), 1)
  await pages.get('/topics', async () => 2)
  assert.equal(pages.peek('/topics'), 2)
  await assert.rejects(pages.get('/topics', async () => { throw Error('断网') }), /断网/)
  assert.equal(pages.peek('/topics'), 2)
  assert.equal(await pages.get('/topics', async () => 3), 3, '失败后还能再读')
})

test('页面缓存：同一地址的请求不重叠，后来的等同一个结果', async () => {
  const pages = open()
  const { calls, read } = slow()
  const both = [pages.get('/materials', read), pages.get('/materials', read)]
  assert.equal(calls.length, 1)
  calls[0].resolve('列表')
  assert.deepEqual(await Promise.all(both), ['列表', '列表'])
  pages.get('/materials', read)
  assert.equal(calls.length, 2, '上一次结束后才发下一次')
})

test('页面缓存：带 ensure 的请求存进同一格，但不会被普通请求顶替', async () => {
  const pages = open()
  const { calls, read } = slow()
  const plain = pages.get('/unknown', read)
  const ensured = pages.get('/unknown?ensure=1', read, '/unknown')
  assert.equal(calls.length, 2)
  calls[0].resolve('没有')
  await plain
  calls[1].resolve('在写')
  await ensured
  assert.equal(pages.peek('/unknown'), '在写')
})

test('页面缓存：写入后丢掉旧内容，返回要重读的整页', async () => {
  const pages = open()
  for (const path of ['/home', '/articles', '/articles?status=x', '/schedule']) await pages.get(path, async () => path)
  assert.deepEqual([...pages.wrote('/articles/delete')].sort(), ['/articles', '/home', '/schedule'])
  for (const path of ['/home', '/articles', '/articles?status=x', '/schedule']) assert.equal(pages.peek(path), undefined, path)
})

test('页面缓存：日程写入只影响首页和日程，素材操作让列表失效，面板状态不影响', async () => {
  const fill = async () => {
    const pages = open()
    for (const path of ['/home', '/articles', '/schedule']) await pages.get(path, async () => path)
    return pages
  }
  let pages = await fill()
  assert.deepEqual([...pages.wrote('/schedule/quick-add')].sort(), ['/home', '/schedule'])
  assert.equal(pages.peek('/articles'), '/articles')
  pages = await fill()
  pages.wrote('/materials/import/url')
  for (const path of ['/materials', '/articles']) assert.equal(pages.peek(path), undefined, path)
  pages = await fill()
  assert.equal(pages.wrote('/panel/chat/home').length, 0)
  assert.equal(pages.peek('/home'), '/home')
})

test('页面缓存：写入期间发出的读取会重读，不返回也不留下写入前的内容', async () => {
  const pages = open()
  const { calls, read } = slow()
  const result = pages.get('/trash', read)
  pages.wrote('/trash/restore')
  calls[0].resolve('写入前')
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(pages.peek('/trash'), undefined)
  calls[1].resolve('写入后')
  assert.equal(await result, '写入后')
  assert.equal(pages.peek('/trash'), '写入后')
})

test('页面缓存：换资料库就清空，旧库晚到的结果不进新库', async () => {
  const pages = open('甲')
  await pages.get('/home', async () => '甲的首页')
  const { calls, read } = slow()
  const late = pages.get('/topics', read)
  pages.use('甲')
  assert.equal(pages.peek('/home'), '甲的首页', '还是同一个库就保留')
  pages.use('乙')
  assert.equal(pages.peek('/home'), undefined)
  calls[0].resolve('甲的选题')
  await late
  assert.equal(pages.peek('/topics'), undefined)
})

test('页面缓存：最多留 60 份，最久没更新的先丢', async () => {
  const pages = open()
  for (let i = 0; i <= 60; i++) await pages.get('/library/folder?path=' + i, async () => i)
  assert.equal(pages.peek('/library/folder?path=0'), undefined)
  assert.equal(pages.peek('/library/folder?path=60'), 60)
})

test('托管配对和轮询不会触发旧连接或资料库页面重新读取', async () => {
  const pages = open()
  for (const key of ['/home', '/materials', '/articles']) await pages.get(key, async () => key)
  for (const action of ['start', 'poll', 'check', 'forget']) {
    assert.equal(pages.wrote('/settings/managed/' + action).length, 0)
  }
  assert.equal(pages.peek('/materials'), '/materials')
})
