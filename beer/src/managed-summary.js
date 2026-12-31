// 独立摘要的本地允许列表和材料整理。
import { isDeepStrictEqual as equal } from 'node:util'
import { plainMarkdown } from './managed-notes.js'

export const summaryOperation = 'text.summarize'
export const summaryTypes = ['会议', '口述灵感', '课程讲座', '视频', '图文']
export const maxMaterial = 8 * 1024 * 1024
const material = '文字稿、正文、图片文字、标题和作者'

export function summaryOf(operations, targets, modelDestination) {
  const item = operations.find(o => o.id === summaryOperation && o.major === 1)
  if (!item && !operations.some(o => o.id === summaryOperation)) return { summary: { state: 'unauthorized' } }
  if (item?.state === 'unavailable') return { summary: { state: 'unavailable' } }
  const destination = item?.data_use?.[0]?.destination
  const allowed = item?.delivery_targets
  if (!modelDestination(destination) || !Array.isArray(allowed) || !allowed.length ||
      allowed.length !== new Set(allowed).size || !allowed.every(value => targets.includes(value)) ||
      typeof item.offer_revision !== 'string' || !/^[a-f0-9]{64}$/.test(item.offer_revision) ||
      !equal(item, {
        id: summaryOperation, major: 1, title: '生成摘要', state: 'ready', approval: 'per_run',
        offer_revision: item.offer_revision, delivery_targets: allowed,
        input: { kind: 'material.bundle', max_bytes: maxMaterial },
        options: [{ id: 'type', type: 'choice', values: summaryTypes, default: null }],
        data_use: [{ material, destination }], required_outputs: ['summary.md'], optional_outputs: [],
      })) return { summary: { state: 'unsupported' } }
  const delivery_targets = Object.freeze(allowed.toSorted())
  const offer = Object.freeze({ id: summaryOperation, major: 1, offer_revision: item.offer_revision, destination,
    disclosures: item.data_use, input: Object.freeze({ kind: 'material.bundle', max_bytes: maxMaterial }), delivery_targets })
  return { offer, summary: { state: 'ready', targets: delivery_targets, uses: [destination], types: summaryTypes } }
}

export function validateSummary({ source, artifacts, missing }, invalid) {
  const { kind, file_id, type } = source
  const [part] = artifacts
  if (!equal(source, { kind, file_id, type }) || typeof file_id !== 'string' || !/^[a-f0-9]{32}$/.test(file_id) ||
      !summaryTypes.includes(type) || missing.length || artifacts.length !== 1 || part.role !== 'summary.md' ||
      part.media_type !== 'text/markdown' || part.bytes > 1024 * 1024) invalid()
  return { kind, file_id, type }
}

const markers = ['<!-- beer-summary -->', '<!-- /beer-summary -->']

/** 摘要在 index.md 里的一段。去掉图片嵌入，转义 HTML 和注释标记，不让模型输出加载外部内容或越出这一段。 */
export function summaryBlock(text) {
  return [markers[0], '## 摘要', '', plainMarkdown(text), markers[1]].join('\n')
}

/** 写入或替换摘要段。previous 是上次写入的那段，已被手改时返回 undefined。 */
export function withSummary(note, text, previous) {
  const next = summaryBlock(text)
  const start = note.indexOf(markers[0])
  if (start >= 0) {
    const end = note.indexOf(markers[1], start)
    if (end < 0 || previous === undefined) return
    const stop = end + markers[1].length
    if (note.slice(start, stop).replace(/\r\n/g, '\n') !== summaryBlock(previous)) return
    return note.slice(0, start) + next + note.slice(stop)
  }
  // 之前写过又被删掉，说明用户不要这一段。
  if (previous !== undefined) return
  const heading = /^# .*$/m.exec(note)
  const at = heading ? heading.index + heading[0].length : note.length
  return note.slice(0, at) + '\n\n' + next + '\n' + note.slice(at)
}
