// CI 和本地联调共用。只从显式指定、未修改的固定版本启动网关。
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ref = readFileSync(new URL('./home.sha', import.meta.url), 'utf8').trim()
assert.match(ref, /^[a-f0-9]{40}$/, 'home.sha 必须是完整的小写 Git 提交号')

export function checkHome() {
  const dir = process.env.BEER_E2E_HOME
  assert.ok(dir && isAbsolute(dir), '请将 BEER_E2E_HOME 指向 dsh-home 独立检出的绝对路径，见 beer/e2e/README.md')
  const cwd = realpathSync(dir)
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  assert.equal(realpathSync(git('rev-parse', '--show-toplevel')), cwd, 'BEER_E2E_HOME 必须是仓库根目录')
  assert.equal(git('rev-parse', 'HEAD'), ref, 'dsh-home 版本与 home.sha 不符')
  assert.equal(git('status', '--porcelain', '--untracked-files=normal'), '', 'dsh-home 工作树有改动，请使用干净检出')

  const json = path => JSON.parse(readFileSync(path, 'utf8'))
  function compare(local, remote = local) {
    assert.deepEqual(json(new URL('../../' + local, import.meta.url)), json(join(cwd, remote)), local + ' 与 dsh-home 不一致')
  }
  compare('contracts/link_platforms.json', 'tests/fixtures/link_platforms.json')
  for (const name of ['catalog', 'history', 'nas', 'nodes', 'operations', 'pairing', 'run']) compare('contracts/v1/' + name + '.json')
  return cwd
}

export async function startHomeProcess(...args) {
  const child = spawn('uv', ['run', '--frozen', '--quiet', 'python', ...args], {
    cwd: checkHome(), stdio: ['pipe', 'pipe', 'inherit'],
  })
  await once(child, 'spawn')
  return child
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--ref') console.log(ref)
  else {
    checkHome()
    console.log('dsh-home ' + ref + ' 契约检查通过')
  }
}
