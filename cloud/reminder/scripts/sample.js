// 生成提醒和通知的样张 HTML，用浏览器打开看版式：npm run sample → samples/*.html
// 走的是真实的发信流程（假的 D1 和发信绑定），所以样张就是实际会发出去的邮件。
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { setup, HOME_TOKEN } from '../test/helpers.js'

const OUT = fileURLToPath(new URL('../samples/', import.meta.url))

const VIDEO_SUMMARY = `- 链接：https://xhslink.cn/o/Example123
- 类型：视频
- 来源：小红书
- 完成时间：2026 年 11 月 28 日（周六）14:32

## 一句话概括

Anthropic 的 Lance 用两个案例讲 Claude 的前沿能力：一是让 1000 个 Claude agent 只靠 Git 和 SQL 两个原语，在约 30 小时内自主完成费马大定理的形式化证明；二是“记忆与做梦（dreaming）”机制，也就是 agent 怎样写记忆、反思记忆并修正错误。

## 要点

1. **费马大定理作为背景**：命题很简单（a^n + b^n = c^n 对大于 2 的正整数无解），但证明极难；Andrew Wiles 在 90 年代中期的证明花了七年，此后数学界一直在做“形式化”，也就是用计算机逐步检查证明的每一步，工具是 Lean。
2. **9 月的旧结果**：当时用约十几个 agent，配合一个叫 ProveToMe 的“领域专用 harness”（编排数学证明的平台），还有研究员的指导与支持，才完成形式化。早期这个团队效率并不高。
3. **这次的新设定**：把团队从十几个 agent 扩大到 1000 个（1 个 lead 加 999 个 helper），**不用领域专用 harness**（拿掉 ProveToMe），并且**在解法上不做人工干预**，看能否自主完成形式化。
`

const { api, service, clock, sent } = setup({ start: '2026-11-28T06:32:00Z' })
await api('POST', '/notifications', { subject: '视频已转写：1000个Claude组队，30小时全过程曝光！', markdown: VIDEO_SUMMARY }, HOME_TOKEN)
await api('POST', '/notifications', {
  subject: 'B 站登录失效',
  markdown: 'B 站登录已失效，视频转写会失败。\n\n- 在 Mac mini 上重新扫码登录\n- 登录后重新整理失败的视频\n',
}, HOME_TOKEN)
await api('POST', '/reminders', {
  due_at: '2026-11-28T15:00:00+08:00',
  title: '某公司一面（15:30，腾讯会议 123-456）',
  body: '记得提前进会议室。\n带上简历和作品集链接。',
})
clock.set('2026-11-28T07:20:00Z') // 晚发 20 分钟，样张里能看到晚发说明
await service.tick()

mkdirSync(OUT, { recursive: true })
const names = ['notification-video.html', 'notification-alert.html', 'reminder.html']
sent.forEach((mail, i) => {
  writeFileSync(OUT + names[i], mail.html)
  writeFileSync(OUT + names[i].replace('.html', '.txt'), mail.text)
})
console.log(`样张写到了 ${OUT}：${names.join('、')}（同名 .txt 是纯文本部分）`)
