// 开发调试链接（DSH 0.14 起日志里没有网页版登录链接）：有 dev-mode 才写，权限 0600；没有就删旧文件。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDevWebUrl, syncDevWebUrl } from '../src/dev-web-url.js'

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'beer-devurl-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const connection = { authenticatedUrl: base => base + '?token=t0k' }

test('有 dev-mode：按 webServer 的端口和协议写带令牌的链接，文件只有本机用户能读', async t => {
  const root = await tempRoot(t)
  await writeFile(join(root, 'dev-mode'), '')

  const result = await syncDevWebUrl({ root, webServer: { port: 55392, protocol: 'http:' }, connection })

  assert.equal(result, 'written')
  assert.equal(await readFile(join(root, 'dev-web-url'), 'utf8'), 'http://127.0.0.1:55392/?token=t0k\n')
  assert.equal((await stat(join(root, 'dev-web-url'))).mode & 0o777, 0o600)
})

test('没有 dev-mode：不写，已有的旧链接删掉', async t => {
  const root = await tempRoot(t)
  await writeFile(join(root, 'dev-web-url'), 'http://127.0.0.1:1/?token=old\n')

  const result = await syncDevWebUrl({ root, webServer: { port: 55392, protocol: 'http:' }, connection })

  assert.equal(result, 'removed')
  await assert.rejects(stat(join(root, 'dev-web-url')))
})

test('端口还没绑定时先等，绑定后写入；停止后不再重试', async t => {
  const root = await tempRoot(t)
  await writeFile(join(root, 'dev-mode'), '')
  const webServer = { port: undefined, protocol: 'http:' }

  const stop = startDevWebUrl({ root, webServer, connection }, { intervalMs: 10 })
  t.after(stop)
  await new Promise(resolve => setTimeout(resolve, 30))
  await assert.rejects(stat(join(root, 'dev-web-url')))
  webServer.port = 4321
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(await readFile(join(root, 'dev-web-url'), 'utf8'), 'http://127.0.0.1:4321/?token=t0k\n')
})

test('写失败只记日志，不抛错', async t => {
  const root = await tempRoot(t)
  await writeFile(join(root, 'dev-mode'), '')
  const logs = []
  const broken = { authenticatedUrl: () => { throw new Error('boom') } }

  const stop = startDevWebUrl({ root, webServer: { port: 1, protocol: 'http:' }, connection: broken }, { log: m => logs.push(m) })
  t.after(stop)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.match(logs[0], /boom/)
})
