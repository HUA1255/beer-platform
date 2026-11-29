// 邮件排版：提醒和通知都套同一个「B 卡片」模板（npm run sample 生成样张），
// 每封都出 html 和 text 两部分。
//
// 只用内联样式和 table 布局：QQ 邮箱会删 <head> 里的样式、不认 prefers-color-scheme，App 深色模式会自动反转颜色，
// 所以不写 <style>、不用外部字体和图片，最大宽度 640px。
import { Marked } from 'marked'

const FONT = "-apple-system,BlinkMacSystemFont,'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Helvetica Neue',Arial,sans-serif"
const MONO = "Menlo,Consolas,'Courier New',monospace"

/** Markdown 生成的每种标签的内联样式。 */
const TAG_STYLES = {
  h1: 'margin:24px 0 10px;font-size:18px;line-height:1.4;color:#111;font-weight:600;',
  h2: 'margin:24px 0 10px;font-size:16px;line-height:1.4;color:#111;font-weight:600;',
  h3: 'margin:20px 0 8px;font-size:15px;line-height:1.4;color:#111;font-weight:600;',
  h4: 'margin:20px 0 8px;font-size:15px;line-height:1.4;color:#111;font-weight:600;',
  h5: 'margin:20px 0 8px;font-size:15px;line-height:1.4;color:#111;font-weight:600;',
  h6: 'margin:20px 0 8px;font-size:15px;line-height:1.4;color:#111;font-weight:600;',
  p: 'margin:0 0 12px;font-size:15px;line-height:1.75;color:#333;',
  ul: 'margin:0 0 12px;padding-left:22px;',
  ol: 'margin:0 0 12px;padding-left:22px;',
  li: 'margin:0 0 8px;font-size:15px;line-height:1.75;color:#333;',
  strong: 'color:#111;font-weight:600;',
  em: 'font-style:italic;',
  del: 'text-decoration:line-through;',
  a: 'color:#2563eb;text-decoration:none;word-break:break-all;',
  blockquote: 'margin:0 0 12px;padding:2px 0 2px 12px;border-left:3px solid #ddd;color:#666;',
  code: `font-family:${MONO};font-size:13px;background:#f3f4f6;padding:1px 4px;border-radius:3px;`,
  pre: 'margin:0 0 12px;padding:12px;background:#f6f8fa;border-radius:6px;overflow-x:auto;',
  table: 'border-collapse:collapse;margin:0 0 12px;font-size:14px;',
  th: 'border:1px solid #e5e7eb;padding:6px 8px;text-align:left;color:#111;',
  td: 'border:1px solid #e5e7eb;padding:6px 8px;color:#333;',
  hr: 'border:0;border-top:1px solid #eee;margin:20px 0;',
}
const PRE_CODE_STYLE = `font-family:${MONO};font-size:13px;line-height:1.6;color:#333;white-space:pre;`

/** 通知：Markdown 转 HTML 套模板；text 就是 Markdown 原文。标题原样，不加前缀。 */
export function renderNotification({ subject, markdown }) {
  const { info, tokens } = splitInfo(markdown)
  const type = info.find(row => row.key === '类型')?.value
  return {
    html: card({
      title: subject,
      tone: toneOf(type),
      tag: type ? escapeHtml(type) : '通知',
      info: info.map(({ key, value }) => ({ key: escapeHtml(key), value: styleTags(marked.parseInline(value)) })),
      body: styleTags(marked.parser(tokens)),
      footer: 'home 通知',
    }),
    text: markdown,
  }
}

/**
 * 提醒：标题、提醒时间、晚发说明、正文。提醒的正文是纯文字（不是 Markdown），按原样换行显示。
 * 纯文本部分由调用方给（跟原来的纯文本邮件一样）。
 */
export function renderReminder({ title, dueText, lateText, body, text }) {
  const info = [{ key: '提醒时间', value: escapeHtml(dueText) }]
  if (lateText) info.push({ key: '晚发', value: escapeHtml(lateText) })
  const paragraphs = body
    ? body.split(/\n{2,}/).map(p => `<p style="${TAG_STYLES.p}">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n')
    : ''
  return {
    html: card({ title, tone: TONES.neutral, tag: '提醒', info, body: paragraphs, footer: 'Beer 提醒' }),
    text,
  }
}

/** 顶部细条和类型标签的颜色：视频红、录音蓝、图文绿，其他用中性色。 */
const TONES = {
  video: { bar: '#e5484d', tagColor: '#e5484d', tagBg: '#fdecec' },
  audio: { bar: '#2563eb', tagColor: '#2563eb', tagBg: '#e8effd' },
  note: { bar: '#16a34a', tagColor: '#15803d', tagBg: '#e6f4ea' },
  neutral: { bar: '#8a8f98', tagColor: '#555b63', tagBg: '#eff0f2' },
}

function toneOf(type = '') {
  if (type.includes('视频')) return TONES.video
  if (type.includes('录音')) return TONES.audio
  if (type.includes('图文') || type.includes('笔记')) return TONES.note
  return TONES.neutral
}

/** 信息列表的一项：「链接：https://…」。键最多 8 个字，不能是 https:// 这种网址开头。 */
const INFO_ITEM = /^([^\s：:]{1,8})\s*[：:](?!\/\/)\s*([^\n]+)$/

/**
 * Markdown 开头如果是一个每项都写成「键：值」的无序列表（链接、类型、来源、完成时间……），
 * 把它拿出来排成信息小表，剩下的照常转 HTML。不是这种列表就原样不动。
 */
function splitInfo(markdown) {
  const tokens = marked.lexer(markdown)
  const first = tokens.findIndex(t => t.type !== 'space')
  const list = tokens[first]
  if (!list || list.type !== 'list' || list.ordered) return { info: [], tokens }
  const info = []
  for (const item of list.items) {
    const m = item.task ? null : INFO_ITEM.exec(item.text.trim())
    if (!m) return { info: [], tokens }
    info.push({ key: m[1], value: m[2].trim() })
  }
  tokens.splice(first, 1)
  return { info, tokens }
}

const marked = new Marked({
  gfm: true,
  renderer: {
    // 原始 HTML（<script>、<img> 等）一律当文字显示
    html({ text, block }) {
      return block ? `<p>${escapeHtml(text.trim()).replace(/\n/g, '<br>')}</p>` : escapeHtml(text)
    },
    // 只认 http(s) 和 mailto 链接，别的（javascript: 等）只显示文字
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens)
      return safeHref(href) ? `<a href="${escapeHtml(href)}">${label}</a>` : label
    },
    // 不放图片：显示成指向图片的链接
    image({ href, text }) {
      const label = escapeHtml(text || href)
      return safeHref(href) ? `<a href="${escapeHtml(href)}">${label}</a>` : label
    },
  },
})

function safeHref(href) {
  return /^(https?:|mailto:)/i.test(href ?? '')
}

/**
 * 给 marked 生成的标签加上内联样式。原始 HTML 已经全部转义，所以这里碰到的标签只会是 marked 自己生成的。
 * <pre><code> 里的 code 和行内 code 样式不同，先单独处理。
 */
function styleTags(html) {
  return html
    .replace(/<pre><code(?: class="[^"]*")?>/g, `<pre style="${TAG_STYLES.pre}"><code style="${PRE_CODE_STYLE}">`)
    .replace(/<(h[1-6]|p|ul|ol|li|strong|em|del|a|blockquote|code|table|th|td|hr)(\s[^>]*?)?(\s?\/)?>/g,
      (m, tag, attrs = '', selfClose = '') => attrs.includes('style=') ? m : `<${tag}${attrs} style="${TAG_STYLES[tag]}"${selfClose}>`)
}

/**
 * 卡片模板。title、footer 是纯文字（这里转义）；tag、info 的 key / value、body 是已经转义或渲染好的 HTML。
 * @param {{ title: string, tone: object, tag: string, info: { key: string, value: string }[], body: string, footer: string }} parts
 */
function card({ title, tone, tag, info, body, footer }) {
  const infoTable = info.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #eee;border-bottom:1px solid #eee;padding:8px 0;">${info.map(({ key, value }) =>
      `<tr><td style="font-size:13px;color:#888;padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top;">${key}</td><td style="font-size:13px;line-height:1.6;color:#333;padding:4px 0;">${value}</td></tr>`).join('')}</table>`
    : ''
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background:#f2f3f5;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f3f5;"><tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;font-family:${FONT};text-align:left;background:#ffffff;border-radius:10px;overflow:hidden;">
<tr><td style="height:4px;background:${tone.bar};font-size:0;line-height:0;">&nbsp;</td></tr>
<tr><td style="padding:22px 24px 0;">
<span style="display:inline-block;font-size:12px;line-height:1;color:${tone.tagColor};background:${tone.tagBg};padding:5px 8px;border-radius:4px;">${tag}</span>
<div style="font-size:21px;line-height:1.45;font-weight:700;color:#111;margin:12px 0 14px;">${escapeHtml(title)}</div>
${infoTable}
</td></tr>
<tr><td style="padding:12px 24px 24px;">${body}</td></tr>
</table>
<div style="font-family:${FONT};font-size:12px;color:#999;padding-top:12px;">${escapeHtml(footer)}</div>
</td></tr></table></body></html>`
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}
