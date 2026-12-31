import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { makeTempDir } from './helpers/beer.js'
import { keychainStore } from '../src/secrets.js'

// 与 Web 宿主的预加载脚本共用同一替身，仅在本测试文件的独立进程内生效。
test('Web 模拟钥匙串按原样保存托管凭据 JSON 和含转义字符的旧密钥', async t => {
  process.env.BEER_E2E_KEYCHAIN = join(await makeTempDir(t, 'managed-keychain-'), 'fake.json')
  await import('../e2e/fake-keychain.mjs')
  const store = keychainStore('beer-test')
  const record = JSON.stringify({ session: 'home~' + 'a'.repeat(48), refresh: 'home~' + 'b'.repeat(48) })
  const other = '中文 "quoted" \\path -a "decoy"'
  await store.set('managed-device', record)
  await store.set('legacy', other)
  assert.equal(await store.get('managed-device'), record)
  assert.equal(await store.get('legacy'), other)
})
