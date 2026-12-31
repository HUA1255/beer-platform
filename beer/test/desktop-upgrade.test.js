// 测试只用临时 HOME 和模拟应用，真实 desktop profile 不参与。
import { test as nodeTest } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const test = (name, fn) => nodeTest(name, { skip: process.platform !== 'darwin' }, fn)
const exec = promisify(execFile)
const command = fileURLToPath(new URL('../scripts/beer-upgrade', import.meta.url))

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'Beer 安装 '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'DeepSeek Harness.app')
  const bin = join(app, 'Contents/Resources/runtime/cli/bin')
  const profile = join(root, 'dsh/profiles/desktop')
  const pkg = join(root, 'package')
  const env = { PATH: process.env.PATH, HOME: root, DSH_HOME: join(root, 'dsh') }
  for (const dir of [bin, profile, pkg]) await mkdir(dir, { recursive: true })
  await writeFile(join(profile, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-desktop-runtime', dependencies: {}, dsh: { profile: { bundles: ['base'] } },
  }))
  const cli = join(bin, 'dsh')
  await writeFile(cli, `#!/usr/bin/env node
const fs = require('node:fs'), { execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args[0] === '--version') { console.log('0.4.0-rc.2'); process.exit(0) }
fs.appendFileSync(process.env.HOME + '/calls', JSON.stringify(args) + '\\n')
const file = args.at(-1)
const dir = process.env.DSH_HOME + '/profiles/desktop'
const meta = require(dir + '/package.json')
const target = dir + '/node_modules/beer-workbench'
fs.mkdirSync(target, { recursive: true })
execFileSync('tar', ['-xzf', file, '-C', target, '--strip-components', '1'])
meta.dependencies['beer-workbench'] = 'file:' + file
meta.dsh.profile.bundles = ['base', 'beer-workbench']
fs.writeFileSync(dir + '/package.json', JSON.stringify(meta))
`)
  await chmod(cli, 0o755)
  async function pack(version, name = 'beer-workbench', engines = { node: '>=22' }) {
    const file = join(root, '下载 ' + version + '.tgz')
    await writeFile(join(pkg, 'package.json'), JSON.stringify({ name, version, engines }))
    await writeFile(join(pkg, 'index.js'), '// ' + version)
    await exec('tar', ['-czf', file, '-C', root, 'package'], { env: { ...env, COPYFILE_DISABLE: '1' } })
    return file
  }
  const run = (...args) => exec(command, ['--app', app, ...args], { env })
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse)
  return { root, profile, pack, run, calls, cli }
}

test('桌面 CLI 离线升级，保留固定路径，内容完全相同的重跑不安装', async t => {
  const { pack, run, calls } = await fixture(t)
  const file = await pack('0.2.1')
  await run('--check', file)
  assert.deepEqual(await calls(), [])
  await run(file)
  await rm(file)
  const [args] = await calls()
  assert.deepEqual(args.slice(0, -1), ['plugin', '--profile', 'desktop', 'add', '--offline', '--ignore-scripts'])
  assert.ok((await readFile(args.at(-1))).length)
  assert.match((await run('--status')).stdout, /0\.2\.1.*已启用/)
  await run(args.at(-1))
  assert.equal((await calls()).length, 1)
})

test('同版本重打包按内容区分，能用保留的旧包回退', async t => {
  const { pack, run, calls, profile, root } = await fixture(t)
  const first = await pack('0.2.1')
  await run(first)
  const [initial] = await calls()
  await writeFile(join(root, 'package/index.js'), '// second build')
  await exec('tar', ['-czf', first, '-C', root, 'package'], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
  await run(first)
  const installed = join(profile, 'node_modules/beer-workbench/index.js')
  assert.equal(await readFile(installed, 'utf8'), '// second build')
  assert.notEqual((await calls())[1].at(-1), initial.at(-1))
  await run(initial.at(-1))
  assert.equal(await readFile(installed, 'utf8'), '// 0.2.1')
})

test('旧包写死的 DSH 版本与桌面版不同也能升级', async t => {
  const { run, pack, calls } = await fixture(t)
  await run(await pack('0.2.1', 'beer-workbench', { dsh: '0.3.0' }))
  await run(await pack('0.2.2'))
  assert.equal((await calls()).length, 2)
})

test('非 Beer、旧插件本地修改均不执行安装', async t => {
  const { run, pack, calls, profile } = await fixture(t)
  await assert.rejects(run(await pack('0.2.0', 'other')), /只接受/)
  assert.deepEqual(await calls(), [])
  await run(await pack('0.2.0'))
  await writeFile(join(profile, 'node_modules/beer-workbench/index.js'), '// local edit')
  await assert.rejects(run(await pack('0.2.1')), /本地修改/)
  assert.equal((await calls()).length, 1)
})

test('桌面配置未初始化和安装命令假成功都报错', async t => {
  const { run, pack, profile, cli } = await fixture(t)
  const file = await pack('0.2.1')
  await writeFile(cli, '#!/bin/sh\necho 0.4.0-rc.2\n')
  await assert.rejects(run(file), /安装后校验失败/)
  await rm(join(profile, 'package.json'))
  await assert.rejects(run(file), /初始化/)
})

test('带校验值时拒绝被替换的安装包', async t => {
  const { run, pack, calls } = await fixture(t)
  await assert.rejects(run('--sha256', '0'.repeat(64), await pack('0.2.1')), /SHA-256 不一致/)
  assert.deepEqual(await calls(), [])
})
