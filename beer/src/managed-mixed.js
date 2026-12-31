import { isDeepStrictEqual as equal } from 'node:util'
import { validateArticleImages, validateArticleSource, verifyArticleFiles } from './managed-article.js'
import { plainMarkdown } from './managed-notes.js'

// 只传给界面本地认识的状态，不保存上游路径、内部任务号或错误原文。
const priority = ['running', 'queued', 'waiting', 'cancelled', 'failed', 'succeeded', 'skipped']

export function mixedProgress(body, _previous, reasonOf, invalid) {
  const { branches, step } = body
  if (!branches || typeof branches !== 'object' || Array.isArray(branches)) invalid()
  if (step === 'resolve') return {}
  function branch(name, steps) {
    const b = branches[name]
    if (!steps.includes(b?.step) || !priority.includes(b.status) || typeof b.retryable !== 'boolean' ||
        !Number.isSafeInteger(b.attempt)) invalid()
    const result = { status: b.status, step: b.step, attempt: b.attempt, retryable: b.retryable }
    if (reasonOf(b.reason)) result.reason = b.reason
    return result
  }
  return { article: branch('article', ['collect', 'images']), video: branch('video', ['transcription', 'refresh']) }
}

const kinds = { wechat: ['article'], x: ['article', 'post', 'mixed', 'video'], xiaohongshu: ['image', 'mixed', 'video'] }

export function validateMixed({ source, artifacts, missing }, invalid) {
  const base = validateArticleSource(source, invalid)
  const { content_kind, media_work_id, collection_url, verified } = source
  const normalized = { ...base, content_kind, media_work_id, collection_url, verified }
  if (!equal(source, normalized) || verified !== true || !kinds[base.platform].includes(content_kind)) invalid()
  const video = content_kind === 'mixed' || content_kind === 'video'
  const article = content_kind !== 'video'
  const collection = base.platform === 'wechat' ? base.url : base.canonical_url
  if (collection_url !== (article ? collection : null) || media_work_id !== (video ? base.work_id : null) ||
      (video && !base.work_id) || (!article && base.image_count)) invalid()
  validateArticleImages({ source, artifacts }, invalid)
  const required = { 'source.json': 'application/json' }
  if (article) required['article.md'] = 'text/markdown'
  if (video) {
    // 视频没有语音时图文照常入库，文字稿列在缺少的文件里。
    if (!article || !missing.includes('transcript.md')) required['transcript.md'] = 'text/markdown'
    if (!missing.includes('subtitles.srt')) required['subtitles.srt'] = 'application/x-subrip'
  }
  if (missing.some(name => !video || !['transcript.md', 'subtitles.srt'].includes(name)) ||
      artifacts.length !== Object.keys(required).length + base.image_count ||
      Object.entries(required).some(([name, type]) => !artifacts.some(a => a.role === name && a.media_type === type))) invalid()
  return normalized
}

/** 组合成素材正文。只要求文字能读、不为空，嵌入和 HTML 在写入时转义。 */
export async function verifyMixedFiles(manifest, read, conflict) {
  const { source, missing } = manifest
  async function decode(name) {
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(await read(name)).replace(/\r\n?/g, '\n')
    } catch { conflict() }
    if (!text.trim() || text.includes('\0')) conflict()
    return text
  }
  const sections = []
  if (source.content_kind !== 'video') sections.push(await verifyArticleFiles(manifest, read, conflict))
  if (['mixed', 'video'].includes(source.content_kind)) {
    sections.push('## 文字稿', missing.includes('transcript.md') ? '视频里没有识别到语音'
      : plainMarkdown((await decode('transcript.md')).replace(/^# .*\n+/, '')))
    if (!missing.includes('subtitles.srt')) {
      sections.push('## 字幕', '```srt\n' + (await decode('subtitles.srt')).trimEnd().replace(/^```/gm, '｀｀｀') + '\n```')
    } else if (!missing.includes('transcript.md')) sections.push('未提供字幕')
  }
  return sections.join('\n\n')
}
