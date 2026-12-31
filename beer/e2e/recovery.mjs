// 浏览器里走完：录音失败后重新提交、三处播放、未知之境写作和每日自动写开关。
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startHome, wav } from './managed-home.mjs'
import { startHost } from './host.mjs'
import { button, chooseFolder, openBeer, pair, response, tab } from './panel.mjs'

let home
const host = await startHost(process.argv[2], {
  extraEnv: dir => ({
    BEER_E2E_KEYCHAIN: join(dir, 'keychain.json'),
    NODE_OPTIONS: '--import ' + new URL('./fake-keychain.mjs', import.meta.url).href,
    NODE_EXTRA_CA_CERTS: home.ca,
  }),
})
const vault = join(host.home, '测试甲')
const files = folder => readdir(join(vault, folder)).catch(() => [])

async function played(page, scope) {
  const audio = scope.locator('audio')
  await audio.waitFor()
  const duration = await audio.evaluate(async el => {
    await el.play()
    return el.duration
  })
  assert.equal(duration, 2)
  await page.waitForFunction(() => document.querySelector('.beer audio')?.currentTime > 0)
}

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

    // 不能重试的失败，行里写明去向，一键重新提交。
    home.node.outcomes.push({ status: 'failed', error_code: 'X', retryable: false })
    await panel.getByLabel('选择录音或视频').setInputFiles({ name: '湿地访谈.wav', mimeType: 'audio/wav', buffer: wav })
    const box = panel.getByRole('checkbox', { name: '生成摘要' })
    if (await box.isChecked()) await box.uncheck()
    await button(panel, '提交').click()
    const tasks = panel.getByRole('region', { name: '任务', exact: true })
    const settle = async (locator, tries = 60) => {
      for (let i = 0; i < tries && !await locator.count(); i++) {
        await button(panel, '刷新任务').click()
        await page.waitForTimeout(500)
      }
      await locator.first().waitFor()
    }
    await settle(button(tasks, '重新提交'))
    await tasks.getByText(/重新提交会发往 家庭语音服务/).waitFor()
    const again = response(page, '/resubmit')
    await button(tasks, '重新提交').first().click()
    assert.ok((await (await again).json()).run?.runId)
    await settle(button(tasks, '打开素材'))
    console.log('已验证失败的录音一键重新提交，处理完自动存进素材库')

    // 任务里播放，素材里播放。
    await button(tasks, '更多：湿地访谈.wav').first().click()
    await button(tasks, '播放录音').first().click()
    await played(page, tasks)
    await button(tasks, '收起播放').click()
    await button(tasks, '打开素材').first().click()
    await panel.getByRole('tab', { name: '素材', exact: true, selected: true }).waitFor()
    const detail = panel.locator('.beer-mat-detail')
    await detail.locator('.beer-doc').getByText('湿地访谈', { exact: true }).first().waitFor()
    await played(page, detail)
    const [entry] = await files('内容库/素材').then(names => names.filter(name => name.endsWith('湿地访谈')))
    assert.ok(entry, '素材没有按原文件名命名')

    // 搜到文字稿后从那一句播放。
    const search = panel.getByRole('textbox', { name: '搜索资料库' })
    await search.fill('河岸观察记录')
    await search.press('Enter')
    await page.getByRole('button', { name: '▶ 0:00' }).first().click()
    await detail.locator('.beer-doc-hd b', { hasText: 'transcript.md' }).waitFor()
    await detail.getByText('河岸观察记录').first().waitFor()
    await detail.locator('audio').waitFor()
    await page.waitForFunction(() => document.querySelector('.beer audio')?.currentTime > 0)
    console.log('已验证任务、素材和搜索结果三处播放')
    if (process.env.BEER_E2E_SHOT) await page.screenshot({ path: process.env.BEER_E2E_SHOT.replace('.png', '-play.png') })

    // 未知之境：开关默认关闭，方向一步提交，写好后显示在本页。
    await tab(panel, '未知之境')
    const daily = panel.getByRole('switch', { name: /每天自动写一篇/ })
    await daily.waitFor()
    assert.equal(await daily.isChecked(), false)
    await panel.getByText(/使用云端模型写作，并联网检索资料/).waitFor()
    assert.equal(home.node.essays.length, 0)
    await panel.getByLabel('写作方向').fill('候鸟')
    await button(panel, '写今天这篇').click()
    await panel.getByRole('heading', { name: '第 1 篇湿地随笔' }).waitFor({ timeout: 40_000 })
    await button(panel, '重写今天这篇').waitFor()
    assert.equal(home.node.essays[0].body.prompt, '候鸟')
    const names = await files('内容库/未知之境')
    assert.equal(names.length, 1)
    assert.match(await readFile(join(vault, '内容库/未知之境', names[0]), 'utf8'), /## 参考文献/)
    // 覆盖前要确认，点取消就不提交。
    page.once('dialog', dialog => dialog.dismiss())
    await button(panel, '重写今天这篇').click()
    await page.waitForTimeout(500)
    assert.equal(home.node.essays.length, 1)
    const saved = page.waitForResponse(r => r.url().endsWith('/unknown/daily') && r.request().method() === 'PUT')
    await daily.click()
    assert.equal((await (await saved).json()).daily.enabled, true)
    await page.waitForFunction(() => document.querySelector('.beer [role=switch]')?.checked)
    // 当天已有文章，打开开关不会再写一篇。
    await page.waitForTimeout(500)
    assert.equal(home.node.essays.length, 1)
    if (process.env.BEER_E2E_SHOT) await page.screenshot({ path: process.env.BEER_E2E_SHOT })
    await panel.getByRole('tab', { name: '首页' }).click()
    await panel.getByText('第 1 篇湿地随笔').first().waitFor()
    console.log('已验证未知之境一步写作、覆盖确认和每日自动写开关')
  })
  // 重启后开关还在，当天不重复写。
  await host.withWeb(async page => {
    // 面板一打开就会发出，先监听再打开。
    const checked = response(page, '/unknown/daily/run')
    const panel = await openBeer(page)
    assert.equal((await (await checked).json()).submitted, false)
    await tab(panel, '未知之境')
    const daily = panel.getByRole('switch', { name: /每天自动写一篇/ })
    await page.waitForFunction(() => document.querySelector('.beer [role=switch]')?.checked)
    await daily.click()
    await page.waitForFunction(() => document.querySelector('.beer [role=switch]')?.checked === false)
    assert.equal(home.node.essays.length, 1)
    console.log('已验证重启后开关保留、当天不重复提交，关闭立即生效')
  })
} finally {
  try { await home?.close() } finally { await host.close() }
}
