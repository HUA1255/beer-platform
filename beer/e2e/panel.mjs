import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

export async function openBeer(page) {
  const entry = page.getByRole('button', { name: 'Beer', exact: true })
  const next = page.getByText('继续', { exact: true })
  await entry.or(next).first().waitFor()
  if (await next.isVisible()) await next.click()
  await entry.click()
  const panel = page.locator('.beer')
  await panel.getByRole('tab', { name: '首页' }).waitFor()
  return panel
}

export async function chooseFolder(page, panel, name, { first = false, manual, home }) {
  if (manual) {
    await panel.getByRole('button', { name: '输入路径' }).click()
    await panel.getByLabel('资料库绝对路径').fill(join(home, name))
    await panel.getByRole('button', { name: '打开文件夹' }).click()
    await panel.locator('.beer-vault').getByText(name).waitFor()
    return
  }
  await panel.getByRole('button', { name: first ? '选择文件夹…' : '更换库' }).click()
  const picker = page.getByRole('dialog', { name: '选择文件夹' })
  await picker.getByRole('button', { name, exact: true }).click()
  await picker.getByRole('button', { name: '打开', exact: true }).click()
  await panel.locator('.beer-vault').getByText(name).waitFor()
}

export async function verifyPanel(page, { model, home, manual = false }) {
  const panel = await openBeer(page)
  assert.deepEqual(await panel.getByRole('tab').allTextContents(),
    ['⌂ 首页', '录音', '素材', '选题', '未知之境', '文章', '发布', '规则', '回收站'])
  await chooseFolder(page, panel, '测试甲', { first: true, manual, home })
  await panel.getByLabel('快速添加日程').waitFor()
  // 空库没有逾期：汇总写「没有逾期」，不标红
  const summary = panel.locator('.beer-home-sum')
  assert.match(await summary.innerText(), /没有逾期/)
  assert.equal(await summary.locator('b').count(), 0)
  await panel.getByLabel('添加自定义分页').click()
  await panel.getByLabel('新分页标题').fill('阅读笔记')
  await panel.getByLabel('新分页文件夹').fill('阅读')
  await panel.getByRole('button', { name: '创建分页' }).click()
  await panel.getByRole('tab', { name: '阅读笔记', selected: true }).waitFor()
  await panel.getByRole('tab', { name: '首页' }).click()
  await panel.getByRole('button', { name: '开始对话' }).click()
  const chat = panel.locator('[data-conversation-variant="embedded"][data-conversation-session]')
  const input = chat.locator('[contenteditable="true"]').first()
  await input.waitFor()
  const draft = '明天下午三点讨论迁移方案'
  await panel.getByLabel('快速添加日程').fill(draft)
  await panel.getByRole('button', { name: '在对话里说' }).click()
  await input.getByText(draft).waitFor()
  const collapse = panel.getByLabel('收起对话栏')
  const expand = panel.getByLabel('展开对话栏')
  await collapse.click()
  assert.ok(await chat.isHidden())
  await panel.getByRole('tab', { name: '阅读笔记' }).click()
  await input.waitFor()
  await panel.getByRole('tab', { name: '首页' }).click()
  await expand.click()
  assert.equal(await input.innerText(), draft)
  assert.equal(model.requests.length, 0)
  await input.press('End')
  await page.keyboard.insertText('，仅确认草稿')
  await input.press('Enter')
  await chat.getByText('已收到草稿').first().waitFor()
  assert.ok(model.requests.some(req => JSON.stringify(req.messages).includes(draft + '，仅确认草稿')))
  await collapse.click()
  model.resume()
  await chat.getByText('已收到草稿，测试回复已完成。').first().waitFor({ state: 'attached' })
  await expand.click()
  await chat.getByText('已收到草稿，测试回复已完成。').first().waitFor()

  const originalId = await chat.getAttribute('data-conversation-session')
  assert.ok(originalId)
  await chooseFolder(page, panel, '测试乙', { home, manual: true })
  await panel.getByRole('button', { name: '开始对话' }).click()
  await input.waitFor()
  const second = await chat.getAttribute('data-conversation-session')
  assert.notEqual(second, originalId)
  assert.doesNotMatch(await chat.innerText(), /已收到草稿/)
  await panel.getByRole('button', { name: '＋ 新对话' }).click()
  await panel.locator('[data-conversation-session="' + second + '"]').waitFor({ state: 'detached' })
  await input.waitFor()
  assert.notEqual(await chat.getAttribute('data-conversation-session'), second)
  await chooseFolder(page, panel, '测试甲', { home, manual })
  await chat.getByText('已收到草稿，测试回复已完成。').first().waitFor()
  assert.equal(await chat.getAttribute('data-conversation-session'), originalId)
  return originalId
}

export async function verifyTools(page, model) {
  const panel = page.locator('.beer')
  const marker = '整理清晨观察记录'
  const quick = panel.getByLabel('快速添加日程')
  await quick.fill(marker)
  await quick.press('Enter')
  await panel.getByText(marker).first().waitFor()
  const chat = panel.locator('[data-conversation-variant="embedded"]')
  const input = chat.locator('[contenteditable="true"]').first()
  await input.click()
  await page.keyboard.insertText('请用每日计划查看日程')
  await input.press('Enter')
  await chat.getByText('日程查询结束').first().waitFor()
  const first = model.requests.find(req => req.tools?.some(t => t.name === 'beer_schedule_list'))
  assert.ok(first, '宿主未提供 Beer 日程工具')
  for (const name of ['beer-daily-plan', 'beer-organize-materials', 'beer-weekly-review', 'beer-writing']) {
    assert.ok(JSON.stringify(first).includes(name), '模型未发现技能 ' + name)
  }
  const blocks = model.requests.flatMap(req => req.messages.flatMap(message => message.content))
  const result = id => blocks.find(block => block.type === 'tool_result' && block.tool_use_id === id)
  assert.ok(JSON.stringify(result('call_beer_plan')?.content ?? '').includes('beer_schedule_list'), '未读到每日计划技能')
  assert.ok(JSON.stringify(result('call_beer_schedule')?.content ?? '').includes(marker), '日程工具未读回面板保存的待办')
}

const material = '迁徙观察小记'
const body = '在河滩观察到三只白鹭。'
const edit = '它们在日落前飞向芦苇荡。'

export async function verifyCreateMaterial(page) {
  const panel = page.locator('.beer')
  await panel.getByRole('tab', { name: '素材', exact: true }).click()
  await panel.getByRole('button', { name: '新建素材' }).click()
  await panel.getByLabel('素材标题').fill(material)
  await panel.getByLabel('素材正文').fill(body)
  await panel.getByRole('button', { name: '保存素材' }).click()
  await panel.locator('.beer-doc').getByText(body).first().waitFor()
}

export async function verifyRestart(page, originalId) {
  const panel = await openBeer(page)
  await panel.getByRole('tab', { name: '阅读笔记' }).waitFor()
  const chat = panel.locator('[data-conversation-variant="embedded"]')
  await chat.getByText('已收到草稿，测试回复已完成。').first().waitFor()
  assert.equal(await chat.getAttribute('data-conversation-session'), originalId)
  const search = panel.getByRole('textbox', { name: '搜索资料库' })
  await search.fill('白鹭')
  await search.press('Enter')
  await panel.getByRole('option').filter({ hasText: material }).first().click()
  const doc = panel.locator('.beer-doc')
  await doc.getByText(body).first().waitFor()
  await doc.getByRole('button', { name: '编辑' }).click()
  const editor = doc.locator('.cm-editor .cm-content[contenteditable=true]')
  await editor.click()
  await editor.press(await page.evaluate(() => /Mac/.test(navigator.platform)) ? 'Meta+ArrowDown' : 'Control+End')
  await editor.press('Enter')
  await page.keyboard.insertText(edit)
  await doc.getByRole('button', { name: /保存/ }).click()
  await doc.getByText(edit).first().waitFor()
}

export async function verifyFiles(home) {
  const vault = join(home, '测试甲')
  const files = await readdir(vault, { recursive: true })
  const paths = files.filter(path => path.includes(material) && path.endsWith('index.md'))
  assert.equal(paths.length, 1)
  const saved = await readFile(join(vault, paths[0]), 'utf8')
  assert.ok(saved.includes(body))
  assert.ok(saved.includes(edit))
}
