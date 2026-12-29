// 只使用一次性 HOME 和本机模型端点。真实 CLI、Web、Beer 与文件系统。
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { startModel } from './model.mjs'
import { openBeer, chooseFolder, verifyPanel, verifyCreateMaterial, verifyPageCache, verifyRestart, verifyFiles, verifyTools } from './panel.mjs'

if (!process.argv[2]?.endsWith('.tgz')) throw Error('请传入待验收的 Beer .tgz 路径')
const artifact = resolve(process.argv[2])
const runtime = resolve(process.env.BEER_E2E_RUNTIME ?? 'e2e')
const local = createRequire(join(runtime, 'package.json'))
const { chromium } = local('playwright-core')
const chrome = process.env.BEER_E2E_CHROME ?? (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/chromium')
const cli = join(runtime, 'node_modules/.bin/dsh')
const home = await mkdtemp(join(tmpdir(), 'beer-e2e-'))
const profile = join(home, 'dsh/profiles/web')
const model = await startModel()
// SSH_TTY 让官方目录选择器采用应用内浏览方式，CI 不需要系统原生对话框。
const env = {
  PATH: [home, join(runtime, 'node_modules/.bin'), '/usr/bin', '/bin'].join(':'),
  HOME: home, DSH_HOME: join(home, 'dsh'), XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'), XDG_CONFIG_HOME: join(home, 'config'),
  DEEPSEEK_API_KEY: 'test-placeholder', DEEPSEEK_BASE_URL: model.url, DSH_TELEMETRY_DISABLED: '1',
  NO_COLOR: '1', TERM: 'dumb', LANG: 'en_US.UTF-8', SSH_TTY: 'e2e',
}
const options = { cwd: home, env }
const plugin = (...args) => execFileSync(process.execPath, [cli, 'plugin', '--profile', 'web', ...args],
  { ...options, timeout: 90000, encoding: 'utf8' })

async function configure(extra = []) {
  await writeFile(join(profile, 'cordis.patch.yml'), JSON.stringify([
    { id: 'desktop-product-telemetry', disabled: true },
    { id: 'product-analytics', disabled: true },
    { id: 'workspace-controller', config: { documentsDirectory: join(home, 'Documents') } },
    { id: 'llm-deepseek', config: { baseURL: model.url + '/' } },
    { id: 'ui-settings-general', config: { welcomeNoticeVersion: '2026-09-28.1' } },
    ...extra,
  ]))
}

// 启动地址带一次性令牌，不写入日志或测试报告。
function waitForAddress(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('启动超时')), 30000)
    function parse(line) {
      const address = line.match(/http:\/\/127\.0\.0\.1:\d+\/\S+/)
      if (address) { clearTimeout(timer); resolve(address[0]) }
    }
    for (const input of [child.stdout, child.stderr]) createInterface({ input }).on('line', parse)
    child.once('exit', code => { clearTimeout(timer); reject(Error('DSH 提前退出 ' + code)) })
  })
}

async function withWeb(browser, action) {
  const child = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], options)
  const exited = once(child, 'exit')
  let page, context
  try {
    const url = await waitForAddress(child)
    const { origin } = new URL(url)
    context = await browser.newContext({ viewport: { width: 1440, height: 930 }, locale: 'zh-CN' })
    page = await context.newPage()
    page.setDefaultTimeout(15000)
    const serviceRequests = []
    let errors = 0
    page.on('pageerror', () => errors++)
    await page.context().route('**/*', route => {
      const { origin: target, pathname } = new URL(route.request().url())
      if (target !== origin) return route.abort()
      if (/^\/api\/beer\/(machines|quota|recordings\/sync)$/.test(pathname)) serviceRequests.push(pathname)
      return route.continue()
    })
    await page.goto(url).catch(() => { throw Error('未能打开官方 Web 客户端') })
    const result = await action(page, origin)
    assert.deepEqual(serviceRequests, [], '未配置服务时面板仍发起服务查询')
    assert.equal(errors, 0, '页面出现未捕获异常')
    return result
  } finally {
    await context?.close().catch(() => {})
    if (child.exitCode === null) child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited
    clearTimeout(timer)
  }
}

// 两个标签页共享宿主。切换另一页后，第一张表单要保留输入且拒绝写入错误的库。
async function verifyStaleWindow(page) {
  const other = await page.context().newPage()
  other.setDefaultTimeout(15000)
  try {
    await other.goto(page.url())
    const panel = await openBeer(other)
    await panel.getByRole('tab', { name: '素材', exact: true }).click()
    await panel.getByRole('button', { name: '新建素材' }).click()
    await panel.getByLabel('素材正文').fill('原库草稿')
    const active = page.locator('.beer')
    await chooseFolder(page, active, '测试乙', { manual: true, home })
    const response = other.waitForResponse(r => r.url().endsWith('/materials/import/text'))
    await panel.getByRole('button', { name: '保存素材' }).click()
    assert.equal((await response).status(), 409)
    await panel.locator('.beer-capture').getByText(/其他窗口已切换资料库/).waitFor()
    assert.equal(await panel.getByLabel('素材正文').inputValue(), '原库草稿')
    await chooseFolder(page, active, '测试甲', { manual: true, home })
    console.log('已验证双窗口切库后旧面板拒绝保存并保留草稿')
  } finally {
    await other.close()
  }
}

let browser
try {
  await symlink(process.execPath, join(home, 'node'))
  await Promise.all(['测试甲', '测试乙', 'Documents'].map(dir => mkdir(join(home, dir))))
  plugin('add', '--offline', artifact)
  await configure()
  browser = await chromium.launch({ executablePath: chrome, headless: true, env })
  const id = await withWeb(browser, async (page, origin) => {
    const denied = await fetch(origin + '/api/beer/vault')
    assert.ok([401, 403].includes(denied.status), '未登录的请求必须被拒绝')
    const id = await verifyPanel(page, { model, home })
    await verifyTools(page, model)
    await verifyStaleWindow(page)
    await verifyCreateMaterial(page)
    await verifyPageCache(page)
    return id
  })
  console.log('已验证安装、鉴权、会话隔离、流式对话、工具、技能与本地素材')
  await withWeb(browser, page => verifyRestart(page, id))
  console.log('已验证冷启动恢复会话、搜索与 Markdown 编辑')
  await configure([{ id: 'beer', disabled: true }])
  await withWeb(browser, async page => {
    await page.getByText('插件', { exact: true }).first().waitFor()
    assert.equal(await page.getByRole('button', { name: 'Beer', exact: true }).count(), 0)
    const panel = await page.request.get(new URL('/api/beer/panel', page.url()).href)
    assert.ok(!panel.ok(), '停用后仍能读取 Beer 面板')
  })
  await verifyFiles(home)
  await configure()
  plugin('remove', 'beer-workbench')
  assert.doesNotMatch(plugin('list'), /beer-workbench/)
  await verifyFiles(home)
  console.log('已验证禁用、卸载与 Markdown 文件保留')
} finally {
  await browser?.close()
  model.close()
  await rm(home, { recursive: true, force: true })
}
