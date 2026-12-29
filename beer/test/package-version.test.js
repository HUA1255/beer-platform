// 升版本时 package.json 和 package-lock.json 要一起改：0.1.18 到 0.1.32 只改了 package.json，
// 锁文件一直停在 0.1.17，直到 #89 才发现。这里把两处对齐变成测试，漏改就失败。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const readJson = async name => JSON.parse(await readFile(new URL('../' + name, import.meta.url), 'utf8'))

test('版本号：package-lock.json 顶层和根包的版本都和 package.json 一致', async () => {
  const pkg = await readJson('package.json')
  const lock = await readJson('package-lock.json')
  const hint = '升版本时把 package-lock.json 里的两处 "version" 一起改（或在 beer/ 里跑 npm install --package-lock-only）'
  assert.equal(lock.version, pkg.version, hint)
  assert.equal(lock.packages?.['']?.version, pkg.version, hint)
})
