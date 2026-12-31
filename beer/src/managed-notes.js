// 交付内容写进素材库时的标题、属性和正文。标题和正文都来自外部，不能带出属性、远程图片或 HTML。
import { localDate } from './dates.js'

/** 去掉图片嵌入，转义 HTML 和注释标记。 */
export const plainMarkdown = text => text.replace(/\r\n?/g, '\n').replace(/!+\[/g, '[')
  .replace(/<(?=[a-z/!?])(?!https?:)/gi, '&lt;').trim()

/** 标题、作者等单行文字。双引号换成中文引号，开头属性里不用再转义。 */
export const plainLine = value => String(value ?? '').replace(/[\x00-\x1f\x7f\u2028-\u202e\u2066-\u2069[\]<>\\]/g, ' ')
  .replace(/"/g, '”').replace(/\s+/g, ' ').trim()

const quote = value => JSON.stringify(plainLine(value))

/** 秒数写成 时:分:秒，不满一秒不写。 */
export function clock(seconds) {
  if (!(seconds >= 1)) return
  return [seconds / 3600, seconds / 60 % 60, seconds % 60].map(n => String(Math.floor(n)).padStart(2, '0')).join(':')
}

/** 字幕最后一条的结束时间。 */
export function captionSeconds(tail) {
  const last = [...tail.matchAll(/--> (\d{2,}):([0-5]\d):([0-5]\d)[,.]\d{3}/g)].at(-1)
  return last && Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3])
}

export function publishedDate(value) {
  const date = new Date(value ?? NaN)
  return Number.isNaN(date.getTime()) ? undefined : localDate(date)
}

/** 开头属性和标题。值为空的属性不写。 */
export function noteHead({ title, type, source, facts = {}, runId, date }) {
  const heading = plainLine(title)
  return ['---', '标题: ' + quote(heading), '类型: ' + type, '标签: []', '状态: 待整理', '来源: ' + source,
    ...Object.entries(facts).filter(([, value]) => plainLine(value)).map(([key, value]) => key + ': ' + quote(value)),
    '运行编号: ' + runId, '日期: ' + date, '---', '# ' + heading, ''].join('\n')
}

const labels = { 'transcript.md': '文字稿', 'summary.md': '摘要', 'subtitles.srt': '字幕', 'essay.md': '原稿',
  'references.json': '参考文献数据', 'original.bin': '原件' }
export const fileLinks = names => names.map(name => '[' + (labels[name] ?? name) + '](' + name + ')').join(' · ')

const dateOnly = value => /^\d{4}-\d{2}-\d{2}/.exec(plainLine(value))?.[0] ?? plainLine(value)

/** `[n] 作者. 标题. 站点, 发布日期. <链接>（访问于 YYYY-MM-DD）`，没有的字段省略。 */
export function referenceLine(ref) {
  const { author, title, site } = Object.fromEntries(['author', 'title', 'site'].map(key => [key, plainLine(ref[key])]))
  const where = [site, dateOnly(ref.published_at)].filter(Boolean).join(', ')
  const accessed = dateOnly(ref.accessed_at)
  return `[${ref.n}] ` + [author && author + '.', title && title + '.', where && where + '.', `<${String(ref.url ?? '').trim()}>`]
    .filter(Boolean).join(' ') + (accessed ? `（访问于 ${accessed}）` : '')
}

/** 短文正文加可点击的参考文献，[n] 原样保留。标题另写，正文开头的一级标题去掉。 */
export const essayBody = (text, references) => [plainMarkdown(text).replace(/^# .*\n+/, ''), '', '## 参考文献', '',
  ...references.toSorted((a, b) => a.n - b.n).flatMap(ref => [referenceLine(ref), ''])].join('\n')
