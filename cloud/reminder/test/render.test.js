// 邮件排版测试：通知的 Markdown 转成带内联样式的 HTML，原始 HTML 转义，开头的信息列表排成小表，按类型着色；
// 提醒套同一个模板。每封都有 html 和 text 两部分。
import test from 'node:test'
import assert from 'node:assert/strict'
import { renderNotification, renderReminder } from '../src/render.js'

test('提醒：套同一个模板，中性色，标题、提醒时间、晚发说明、正文；正文按纯文字显示', () => {
  const mail = renderReminder({
    title: '某公司一面 <腾讯会议>',
    dueText: '2026 年 11 月 18 日（周三）13:30',
    lateText: '原定 2026 年 11 月 18 日（周三）13:30，晚发了 2 小时 15 分钟',
    body: '记得提前进会议室\n带上 **简历**',
    text: '纯文本原样',
  })
  assert.equal(mail.text, '纯文本原样')
  assert.match(mail.html, /height:4px;background:#8a8f98/)
  assert.match(mail.html, /">提醒<\/span>/)
  assert.match(mail.html, /某公司一面 &lt;腾讯会议&gt;/)
  assert.match(mail.html, /">提醒时间<\/td><td style="[^"]+">2026 年 11 月 18 日（周三）13:30<\/td>/)
  assert.match(mail.html, /">晚发<\/td><td style="[^"]+">原定 2026 年 11 月 18 日（周三）13:30，晚发了 2 小时 15 分钟<\/td>/)
  assert.match(mail.html, /记得提前进会议室<br>带上 \*\*简历\*\*/)
  assert.match(mail.html, /Beer 提醒/)

  const plain = renderReminder({ title: 't', dueText: 'd', body: '', text: 'x' }).html
  assert.doesNotMatch(plain, /晚发/)
})

test('通知：标准 Markdown 转成带内联样式的 HTML，text 就是 Markdown 原文', () => {
  const markdown = '## 要点\n\n1. **费马大定理**：证明极难\n2. 看 [原文](https://example.com/a)\n\n> 引用一句\n\n用 `git log` 查，或者：\n\n```\nnpm test\n```\n'
  const mail = renderNotification({ subject: '视频已转写：某视频', markdown })
  assert.equal(mail.text, markdown)
  assert.match(mail.html, /<h2 style="[^"]+">要点<\/h2>/)
  assert.match(mail.html, /<ol style="[^"]+">\n?<li style="[^"]+"><strong style="[^"]+">费马大定理<\/strong>：证明极难<\/li>/)
  assert.match(mail.html, /<a href="https:\/\/example.com\/a" style="[^"]+">原文<\/a>/)
  assert.match(mail.html, /<blockquote style="[^"]+">/)
  assert.match(mail.html, /<code style="[^"]+">git log<\/code>/)
  assert.match(mail.html, /<pre style="[^"]+"><code style="[^"]+">npm test\n<\/code><\/pre>/)
  assert.match(mail.html, /视频已转写：某视频/, '标题原样')
  assert.doesNotMatch(mail.html, /<(p|h2|ol|li|strong|a|blockquote|code|pre)>/, '每个标签都带内联样式')
  assert.doesNotMatch(mail.html, /<style|<link|<img|@import|url\(/i, '不用样式表、外部字体和图片')
  assert.match(mail.html, /max-width:640px/)
})

const VIDEO = '- 链接：https://xhslink.cn/o/Example123\n- 类型：视频\n- 来源：小红书\n- 完成时间：2026 年 11 月 28 日（周六）14:32\n\n## 一句话概括\n\n正文第一段。\n'

test('通知：开头的「键：值」信息列表排成两列小表，类型决定颜色和标签', () => {
  const { html } = renderNotification({ subject: '视频已转写：1000个Claude组队', markdown: VIDEO })
  assert.match(html, /<td style="[^"]*color:#888[^"]*">类型<\/td><td style="[^"]+">视频<\/td>/)
  assert.match(html, /<td style="[^"]*color:#888[^"]*">完成时间<\/td><td style="[^"]+">2026 年 11 月 28 日（周六）14:32<\/td>/)
  assert.match(html, /">链接<\/td><td style="[^"]+"><a href="https:\/\/xhslink.cn\/o\/Example123" style="[^"]+">https:\/\/xhslink.cn\/o\/Example123<\/a><\/td>/)
  assert.doesNotMatch(html, /<li[^>]*>类型/, '信息列表不再当普通列表显示')
  assert.match(html, /height:4px;background:#e5484d/, '视频：顶部红色细条')
  assert.match(html, /color:#e5484d;background:#fdecec;[^"]*">视频<\/span>/, '视频：红色类型标签')
  assert.match(html, /<h2 style="[^"]+">一句话概括<\/h2>/)

  const audio = renderNotification({ subject: '录音已转写：周会', markdown: '- 类型：录音\n\n正文\n' }).html
  assert.match(audio, /height:4px;background:#2563eb/)
  const note = renderNotification({ subject: '小红书笔记已整理：x', markdown: '- 类型：图文\n\n正文\n' }).html
  assert.match(note, /height:4px;background:#16a34a/)
})

test('通知：没有信息列表或取不到类型时用中性色；普通列表照常显示', () => {
  const { html } = renderNotification({ subject: 'B 站登录失效', markdown: '- 重新扫码登录\n- 再点一次整理\n' })
  assert.match(html, /height:4px;background:#8a8f98/)
  assert.match(html, /<li style="[^"]+">重新扫码登录<\/li>/)
  assert.doesNotMatch(html, /color:#888/, '没有信息小表')
  const other = renderNotification({ subject: 'x', markdown: '- 来源：B 站\n\n正文\n' }).html
  assert.match(other, /height:4px;background:#8a8f98/)
  assert.match(other, /">来源<\/td>/)
})

test('通知：原始 HTML 一律转义，图片和 javascript: 链接不生效', () => {
  const markdown = '<script>alert(1)</script>\n\n看 <img src="https://evil.test/x.png"> 和 <b>粗</b>\n\n![图](https://evil.test/y.png) [点我](javascript:alert(1))\n'
  const { html, text } = renderNotification({ subject: '<i>标题</i>', markdown })
  assert.equal(text, markdown)
  assert.doesNotMatch(html, /<script|<img|<b>|<i>/)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(html, /&lt;img src=&quot;https:\/\/evil.test\/x.png&quot;&gt;/)
  assert.match(html, /&lt;i&gt;标题&lt;\/i&gt;/)
  assert.doesNotMatch(html, /href="javascript:/i)
  assert.doesNotMatch(html, /src="/)
})
