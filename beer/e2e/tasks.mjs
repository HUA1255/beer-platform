// 官方 DSH Web + 打包后的 Beer + 独立托管 Home。
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startHome, wav } from './managed-home.mjs'
import { startHost } from './host.mjs'
import { button, chooseFolder, openBeer, pair, response, tab } from './panel.mjs'

async function search(page, panel, text) {
  const box = panel.getByRole('textbox', { name: '搜索资料库' })
  await box.fill(text)
  const [res] = await Promise.all([page.waitForResponse(r => r.url().includes('/api/beer/search?')), box.press('Enter')])
  const { total } = await res.json()
  await page.keyboard.press('Escape')
  return total
}

async function history(panel) {
  await button(panel, '查看历史记录').click()
  await button(panel, '打开 开会 #1.wav').click()
  for (const text of ['旧摘要', '旧文字稿', '旧字幕']) await panel.getByText(text, { exact: true }).waitFor()
  await button(panel, '播放录音').click()
  const audio = panel.locator('audio[controls]')
  const duration = await audio.evaluate(async el => {
    await el.play()
    return el.duration
  })
  assert.equal(duration, 2)
  await panel.page().waitForFunction(() => document.querySelector('.beer audio')?.currentTime > 0)
  await button(panel, '返回列表').click()
  await audio.waitFor({ state: 'detached' })
  console.log('已验证配对后直接可用、历史文字与浏览器实际播放')
}

const video = 'https://www.bilibili.com/video/BV1xx411c7mD'
const shown = 'bilibili.com/video/BV1xx411c7mD'

async function submit(page, panel, home) {
  await panel.getByLabel('选择录音或视频').setInputFiles({ name: 'sample.wav', mimeType: 'audio/wav', buffer: wav })
  await panel.getByLabel('链接或分享文字').fill('看看 ' + video + ' 和 https://example.com/a')
  const found = panel.getByRole('list', { name: '识别结果' })
  await found.getByText('B 站 · 转写视频 · ' + video).waitFor()
  await found.getByText(/暂不支持这个网站/).waitFor()
  for (const name of ['生成摘要', '字幕文件', '优先用平台字幕']) assert.ok(await panel.getByRole('checkbox', { name }).isChecked(), name)
  // 提交前写明全部去向，提交后不再确认。
  const text = await panel.innerText()
  for (const use of ['家庭语音服务', '家庭 NAS', '已批准站点', 'OpenCode Go / example/a', 'sample.wav']) assert.ok(text.includes(use), use)
  assert.equal(home.node.puts, 0)
  assert.deepEqual((await home.admin('runs')).runs, [])
  const links = response(page, '/managed/links/submit')
  const file = page.waitForResponse(r => r.url().includes('/managed/transcriptions/plan?') && r.request().method() === 'POST')
  await button(panel, '提交 2 项').click()
  const { rows } = await (await links).json()
  const { run } = await (await file).json()
  assert.ok(run?.id && run.runId && rows.length === 1)
  for (const [name, id] of [['sample.wav', run.id], [shown, rows[0].id]]) {
    await button(panel, '更多：' + name).click()
    await panel.getByText('请求号 ' + id).waitFor()
  }
  assert.equal(await panel.getByLabel('链接或分享文字').inputValue(), 'https://example.com/a')
  console.log('已验证混贴识别、去向说明和一步提交')
  return { ...run, link: rows[0] }
}

let home, run
const host = await startHost(process.argv[2], {
  extraEnv: dir => ({
    BEER_E2E_KEYCHAIN: join(dir, 'keychain.json'),
    NODE_OPTIONS: '--import ' + new URL('./fake-keychain.mjs', import.meta.url).href,
    NODE_EXTRA_CA_CERTS: home.ca,
  }),
})
const vault = join(host.home, '测试甲')
const entries = async () => (await readdir(join(vault, '内容库/素材')).catch(error => {
  if (error.code === 'ENOENT') return []
  throw error
})).filter(name => /^\d{4}-/.test(name))

try {
  home = await startHome()
  await home.enableVoice()
  await home.enableLinks()
  host.model.resume()
  await host.withWeb(async page => {
    const panel = await openBeer(page)
    await chooseFolder(page, panel, '测试甲', { manual: true, home: host.home })
    await pair(page, panel, home)
    await tab(panel, '任务中心')
    await panel.getByText('Home 已连接', { exact: true }).waitFor()
    await history(panel)
    // 自动存入默认打开。这里先关掉，验证关闭后会记住。
    await button(panel, '设置').click()
    await page.getByRole('button', { name: /^自动存进素材库/ }).click()
    await page.waitForFunction(() => document.querySelector('.beer [role=switch][aria-label="处理完自动存进素材库"]')?.checked)
    await page.getByRole('switch', { name: '处理完自动存进素材库' }).click()
    await page.waitForFunction(() => document.querySelector('.beer [role=switch][aria-label="处理完自动存进素材库"]')?.checked === false)
    await button(page, '关闭设置').click()
    run = await submit(page, panel, home)
  }, { kill: true })

  await home.completed(run.runId)
  await home.completed(run.link.runId)
  await host.withWeb(async page => {
    const panel = await openBeer(page)
    await tab(panel, '任务中心')
    await button(panel, '更多：sample.wav').click()
    await panel.getByText('请求号 ' + run.id + ' · 运行 ' + run.runId).waitFor()
    await button(panel, '更多：' + shown).click()
    // 重启后仍是关闭，页面提醒，成果等用户存入。
    await panel.getByText(/自动存入没有打开/).waitFor()
    const receive = button(panel, '存进素材库')
    while (await receive.count() < 2) {
      await button(panel, '刷新任务').click()
      await page.waitForTimeout(500)
    }
    assert.deepEqual(await entries(), [])
    // 第一条手动存入，第二条从设置打开自动存入后由后台存入。
    await receive.first().click()
    await page.waitForFunction(() => [...document.querySelectorAll('.beer button')].filter(b => b.textContent === '存进素材库').length === 1)
    await panel.getByLabel('链接或分享文字').fill('还没提交的草稿')
    await button(panel, '去打开').click()
    const auto = page.getByRole('switch', { name: '处理完自动存进素材库' })
    await auto.click()
    await page.waitForFunction(() => document.querySelector('.beer [role=switch]')?.checked)
    await button(page, '关闭设置').click()
    assert.equal(await panel.getByLabel('链接或分享文字').inputValue(), '还没提交的草稿')
    await panel.getByText('已入库', { exact: true }).nth(1).waitFor({ timeout: 90_000 })
    await panel.getByText(/摘要：已写入素材/).nth(1).waitFor()
    assert.equal(await panel.getByText(/自动存入没有打开/).count(), 0)
    await button(panel, '打开素材').first().click()
    await panel.getByRole('tab', { name: '素材', exact: true, selected: true }).waitFor()
    await panel.locator('.beer-doc').getByText(/要点：第 \d 份摘要/).first().waitFor()
    assert.ok(await search(page, panel, '白鹳飞过湿地') >= 1, '搜不到视频文字稿')
    assert.ok(await search(page, panel, '河岸观察记录') >= 1, '搜不到交付的文字稿')
    console.log('已验证自动存入默认打开、关闭后重启仍关闭，手动存入、打开素材、检索文字稿')

    const outside = join(vault, '内容库/素材/2026-12-30-外部笔记')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'index.md'), '# 外部笔记\n\n河滩上有白鹭。\n')
    assert.equal(await search(page, panel, '白鹭'), 1)
    await writeFile(join(outside, 'index.md'), '# 外部笔记\n\n河滩上有苍鹭。\n')
    assert.equal(await search(page, panel, '白鹭'), 0)
    assert.equal(await search(page, panel, '苍鹭'), 1)

    // 切库：任务记录和搜索都不串
    await chooseFolder(page, panel, '测试乙', { manual: true, home: host.home })
    assert.equal(await search(page, panel, '苍鹭'), 0)
    await tab(panel, '任务中心')
    await button(panel, '刷新任务').waitFor()
    assert.equal(await button(panel, '打开素材').count(), 0)
    assert.ok(!(await panel.innerText()).includes(run.id))
    await chooseFolder(page, panel, '测试甲', { manual: true, home: host.home })
    assert.equal(await search(page, panel, '苍鹭'), 1)
    console.log('已验证外部编辑后立即可搜，切库不串任务和搜索')
  })

  // 退出期间的改动，重启后能搜到；手动重建后结果不变
  await rename(join(vault, '内容库/素材/2026-12-30-外部笔记'), join(vault, '内容库/素材/2026-12-30-改名'))
  await writeFile(join(vault, '内容库/素材/2026-12-30-改名/补充.md'), '# 补充\n\n退出后写的夜鹭。\n')
  await host.withWeb(async page => {
    const panel = await openBeer(page)
    assert.equal(await search(page, panel, '夜鹭'), 1)
    const box = panel.getByRole('textbox', { name: '搜索资料库' })
    await box.fill('苍鹭')
    await box.press('Enter')
    await panel.getByRole('option').first().waitFor()
    const rebuilt = page.waitForResponse(r => r.url().endsWith('/search/rebuild'))
    const again = page.waitForResponse(r => r.url().includes('/api/beer/search?'))
    await panel.getByRole('button', { name: /重建/ }).click()
    assert.equal((await rebuilt).status(), 200)
    assert.equal((await (await again).json()).total, 1) // 重建后界面自动重搜一次
    await page.keyboard.press('Escape')
    await rm(join(vault, '内容库/素材/2026-12-30-改名'), { recursive: true })
    assert.equal(await search(page, panel, '苍鹭'), 0)
    console.log('已验证退出期间的改动、手动重建和外部删除')
  })
  const notes = await entries()
  assert.equal(notes.length, 2)
  const text = (await Promise.all(notes.map(name => readFile(join(vault, '内容库/素材', name, 'index.md'), 'utf8')))).join()
  for (const { runId } of [run, run.link]) assert.ok(text.includes(runId))
  assert.equal(home.node.jobs, 1)
  assert.equal(home.node.puts, 1)
} finally {
  try { await home?.close() } finally { await host.close() }
}
