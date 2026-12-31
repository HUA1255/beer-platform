// 视频链接转写的本地允许列表和来源核验。
import { isDeepStrictEqual as equal } from 'node:util'
import { linkOffer, siteNames } from './managed-article.js'
import { videoPage } from './link-platforms.js'
import { clock } from './managed-notes.js'

const sites = ['bilibili', 'youtube', 'zhihu']
const media = '家庭语音服务（媒体下载与本地转写）'
const blocked = ['subtitles_only', 'site_unready']

export function videoOf(operations, targets) {
  const { item, delivery_targets, summary } = linkOffer(operations, targets, 'video.transcribe', sites)
  if (!item) return { summary }
  const { platforms, unavailable = [] } = item.input
  const names = siteNames(platforms)
  const destination = '已批准站点（' + names + '）'
  const disclosures = [{ material: 'link.url', destination }, { material: 'media', destination: media }]
  if (!Array.isArray(unavailable) || unavailable.some(u => !platforms.includes(u?.platform) || !blocked.includes(u.reason)) ||
      !equal(item.options, [{ id: 'prefer_subtitles', type: 'boolean', default: false }]) ||
      !equal(item.data_use, disclosures) || !equal(item.required_outputs, ['source.json', 'transcript.md']) ||
      !equal(item.optional_outputs, ['subtitles.srt'])) return { summary: { state: 'unsupported' } }
  const offer = Object.freeze({ id: item.id, major: 1, offer_revision: item.offer_revision, platforms: Object.freeze(platforms),
    delivery_targets, destination, disclosures, unavailable: Object.fromEntries(unavailable.map(u => [u.platform, u.reason])) })
  return { offer, summary: { state: 'ready', targets: delivery_targets, sites: names, platforms,
    unavailable: offer.unavailable, uses: disclosures.map(d => d.destination) } }
}

export const isVideo = manifest => manifest.source.kind === 'link.url' && Object.hasOwn(manifest.source, 'text_source')

const count = (value, min) => value === null || (Number.isSafeInteger(value) && value >= min)

export function validateVideo({ source, artifacts, missing }, invalid) {
  const { url, platform, title, author, duration_ms, text_source, part, part_title } = source
  const normalized = { kind: 'link.url', content_kind: 'video', url, platform, title, author, duration_ms, text_source,
    part, part_title, verified: true }
  if (!equal(source, normalized) || videoPage(url)?.platform !== platform || !count(duration_ms, 0) || !count(part, 1) ||
      [title, author, part_title].some(v => typeof v !== 'string') ||
      !['asr', 'platform_manual', 'platform_auto'].includes(text_source)) invalid()
  const required = { 'source.json': 'application/json', 'transcript.md': 'text/markdown',
    ...(missing.length ? {} : { 'subtitles.srt': 'application/x-subrip' }) }
  if ((missing.length && !equal(missing, ['subtitles.srt'])) || artifacts.length !== Object.keys(required).length ||
      artifacts.some(a => required[a.role] !== a.media_type)) invalid()
  return normalized
}

/** 写进素材开头属性的来源说明。 */
export function videoFacts({ duration_ms, text_source, part, part_title }) {
  return {
    时长: clock(Math.round((duration_ms ?? 0) / 1000)),
    分集: part && ['P' + part, part_title].filter(Boolean).join(' '),
    文字来源: { asr: '本地识别', platform_manual: '平台字幕', platform_auto: '平台自动字幕' }[text_source],
  }
}
