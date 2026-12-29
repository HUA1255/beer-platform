import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'

const root = new URL('../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

async function packList() {
  const args = ['pack', '--offline', '--ignore-scripts', '--dry-run', '--json']
  const npm = process.env.npm_execpath
  const { stdout } = await promisify(execFile)(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, { cwd: root })
  const [pack] = JSON.parse(stdout)
  return pack.files.map(file => file.path)
}

const files = await packList()
const required = [
  'package.json', 'README.md', 'recording-sync.md', 'cordis.patch.yml',
  'src/index.js', 'src/skills.js', 'client/beer-client.js', 'client/editor.js',
]
const allowed = path => required.includes(path) || ['LICENSE', 'THIRD_PARTY_NOTICES.md'].includes(path)
  || (path !== 'src/dev-web-url.js' && /^src\/(?:modules\/|http\/)?[a-z-]+\.js$/.test(path))

test('npm 安装包包含工作台、编辑器、技能和说明，仅分发运行文件', () => {
  for (const path of required) assert.ok(files.includes(path), '安装包缺少 ' + path)
  assert.deepEqual(files.filter(path => !allowed(path)), [])
})

test('分发内容不含用户目录的绝对路径或带登录信息的服务地址', async () => {
  const unsafe = /(?:\/(?:Users|home)\/[^/\s]+\/|[A-Z]:\\+Users\\+|https?:\/\/[^/\s:@]+:[^/\s@]+@)/i
  const invalid = []
  for (const path of files.filter(allowed)) {
    if (unsafe.test(await read(path))) invalid.push(path)
  }
  assert.deepEqual(invalid, [])
})
