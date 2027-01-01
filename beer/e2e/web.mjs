// 只使用一次性 HOME 和本机模型端点。真实 CLI、Web、Beer 与文件系统。
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startHost } from './host.mjs'
import { openBeer, chooseFolder, verifyPanel, verifyCreateMaterial, verifyPageCache, verifyNarrow, verifyRestart, verifyFiles, verifyTools } from './panel.mjs'

const host = await startHost(process.argv[2])
const { home, model, plugin, configure } = host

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

// 本机登录链接：有 dev-mode 才写，全新的浏览器打开就已登录；宿主退出后删掉。
async function verifyLoginLink() {
  const dir = join(home, 'dsh/beer'), file = join(dir, 'dev-web-url')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'dev-mode'), '')
  await host.withWeb(async (page, origin) => {
    let link
    for (let i = 0; i < 50 && !link; i++) {
      link = await readFile(file, 'utf8').catch(() => '')
      if (!link) await new Promise(resolve => setTimeout(resolve, 200))
    }
    assert.ok(link && new URL(link).origin === origin, '没有写出本机登录链接')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const context = await page.context().browser().newContext()
    try {
      const fresh = await context.newPage()
      await fresh.goto(link.trim()).catch(() => { throw Error('登录链接打不开') })
      assert.equal(await fresh.evaluate(() => fetch('/api/beer/vault').then(r => r.status)), 200)
    } finally {
      await context.close()
    }
  })
  await assert.rejects(stat(file), '宿主退出后登录链接没有删掉')
  await rm(join(dir, 'dev-mode'))
  console.log('已验证本机登录链接免配对打开，退出后删除')
}

// 未配置服务时面板不该查这些接口。
const quiet = /^\/api\/beer\/(machines|quota|home\/recordings|recordings|links|videos|managed\/history)(?:\/|$)/
const withWeb = action => host.withWeb(async (page, origin) => {
  const serviceRequests = []
  // 测试自己模拟的回应（page.route）不会走到这里。
  await page.context().route(url => quiet.test(url.pathname), route => {
    serviceRequests.push(new URL(route.request().url()).pathname)
    return route.fallback()
  })
  const result = await action(page, origin)
  assert.deepEqual(serviceRequests, [], '未配置服务时面板仍发起服务查询')
  return result
})

try {
  const id = await withWeb(async (page, origin) => {
    const denied = await fetch(origin + '/api/beer/vault')
    assert.ok([401, 403].includes(denied.status), '未登录的请求必须被拒绝')
    const id = await verifyPanel(page, { model, home })
    await verifyTools(page, model)
    await verifyStaleWindow(page)
    await verifyCreateMaterial(page)
    await verifyPageCache(page)
    await verifyNarrow(page)
    return id
  })
  console.log('已验证安装、鉴权、会话隔离、流式对话、工具、技能与本地素材')
  await withWeb(page => verifyRestart(page, id))
  await verifyLoginLink()
  console.log('已验证冷启动恢复会话、搜索与 Markdown 编辑')
  await configure([{ id: 'beer', disabled: true }])
  await withWeb(async page => {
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
  await host.close()
}
