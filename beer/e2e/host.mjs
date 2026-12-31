// 端到端脚本共用：一次性 HOME、官方 DSH Web、本机模型和浏览器。
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { startModel } from './model.mjs'

/** extraEnv 只传给宿主进程。 */
export async function startHost(tgz, { extraEnv = () => ({}) } = {}) {
  if (!tgz?.endsWith('.tgz')) throw Error('请传入待验收的 Beer .tgz 路径')
  const artifact = resolve(tgz)
  const runtime = resolve(process.env.BEER_E2E_RUNTIME ?? 'e2e')
  const { chromium } = createRequire(join(runtime, 'package.json'))('playwright-core')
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

  let browser
  /** 启动宿主并打开页面，action 结束后关掉。kill 为 true 时直接 SIGKILL，模拟崩溃。 */
  async function withWeb(action, { kill = false } = {}) {
    const child = spawn(process.execPath, [cli, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
      { cwd: home, env: { ...env, ...extraEnv(home) } })
    const exited = once(child, 'exit')
    let page, context
    try {
      const url = await waitForAddress(child)
      const { origin } = new URL(url)
      context = await browser.newContext({ viewport: { width: 1440, height: 930 }, locale: 'zh-CN' })
      page = await context.newPage()
      page.setDefaultTimeout(15000)
      let errors = 0
      page.on('pageerror', () => errors++)
      await context.route('**/*', route => (new URL(route.request().url()).origin === origin ? route.continue() : route.abort()))
      await page.goto(url).catch(() => { throw Error('未能打开官方 Web 客户端') })
      const result = await action(page, origin)
      assert.equal(errors, 0, '页面出现未捕获异常')
      return result
    } catch (e) {
      if (process.env.BEER_E2E_SHOT) await page?.screenshot({ path: process.env.BEER_E2E_SHOT }).catch(() => {})
      throw e
    } finally {
      if (kill) child.kill('SIGKILL')
      await context?.close().catch(() => {})
      if (child.exitCode === null) child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
      await exited
      clearTimeout(timer)
    }
  }

  async function close() {
    await browser?.close()
    model.close()
    await rm(home, { recursive: true, force: true })
  }

  try {
    await symlink(process.execPath, join(home, 'node'))
    await Promise.all(['测试甲', '测试乙', 'Documents'].map(dir => mkdir(join(home, dir))))
    plugin('add', '--offline', artifact)
    await configure()
    browser = await chromium.launch({ executablePath: chrome, headless: true, env })
  } catch (e) {
    await close()
    throw e
  }
  return { home, model, plugin, configure, withWeb, close }
}
