import { isDeepStrictEqual } from 'node:util'
import { articleOf, mixedOf } from './managed-article.js'
import { videoOf } from './managed-video.js'
import { summaryOf } from './managed-summary.js'
import { essayOf } from './managed-essay.js'

// 目录只在当前 Profile 的内存中使用。面板和宿主工具只消费本地识别的字段。
function validDocument(body, homeId) {
  if (body?.document !== 'app.catalog' || body.protocol !== 1 || body.home_id !== homeId ||
      !Number.isSafeInteger(body.refresh_after_seconds) || body.refresh_after_seconds < 1 ||
      !Array.isArray(body.operations)) return false
  const seen = new Set()
  for (const item of body.operations) {
    if (typeof item?.id !== 'string' || !item.id || !Number.isSafeInteger(item.major) || item.major < 1) return false
    const key = item.id + '@' + item.major
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

function only(items, expected) {
  return Array.isArray(items) && items.length === 1 && items[0] === expected
}

// 与 Home 的型号核验一致。不能把地址、端口或凭据当作获准外发的型号。
export function modelDestination(destination) {
  const prefix = 'OpenCode Go / '
  if (typeof destination !== 'string' || !destination.startsWith(prefix)) return false
  const model = destination.slice(prefix.length)
  const [name, tag, extra] = model.split(':')
  if (model.length > 128 || model.includes('..') || extra !== undefined || (tag !== undefined && /^\d*$/.test(tag))) return false
  return [...name.split('/'), ...(tag ? [tag] : [])].every(part =>
    /^[a-z0-9][a-z0-9._-]*$/i.test(part) &&
    !/^(?:sk-|tvly-|ghp_|github_pat_|localhost$)|\.(?:[a-z]{2,}|xn--[a-z0-9-]+)?$|^(?:\d{1,3}\.){3}\d{1,3}$/i.test(part))
}

const archive = Object.freeze({ material: 'audio', destination: '家庭 NAS（录音原件）' })

function hasArchive(item) {
  return Array.isArray(item.data_use) && isDeepStrictEqual(item.data_use.at(-1), archive)
}

function audioOutputs(item) {
  const use = hasArchive(item) ? item.data_use.slice(0, -1) : item.data_use
  if (!Array.isArray(use) || use[0]?.material !== 'audio' || use[0].destination !== '家庭语音服务' ||
      !only(item.optional_outputs, 'subtitles.srt')) return false
  if (item.id === 'audio.transcribe') return only(item.required_outputs, 'transcript.md') && use.length === 1
  return Array.isArray(item.required_outputs) && item.required_outputs.length === 2 &&
    item.required_outputs[0] === 'transcript.md' && item.required_outputs[1] === 'summary.md' &&
    use.length === 2 && use[1]?.material === 'transcript.md' && modelDestination(use[1].destination)
}

// 早期目录不列格式，按当时的固定范围处理。
function formatsOf({ input: { formats = ['wav', 'm4a', 'mp3', 'flac', 'ogg', 'webm'] } }) {
  return Array.isArray(formats) && formats.length > 0 && new Set(formats).size === formats.length &&
    formats.every(f => typeof f === 'string' && /^[a-z0-9]{2,5}$/.test(f)) ? formats : undefined
}

function supported(item, targets) {
  const option = item.options?.[0]
  const bytes = item.input?.max_bytes
  const destinations = item.delivery_targets
  return item.state === 'ready' && item.approval === 'per_run' &&
    typeof item.title === 'string' && item.title.trim().length > 0 &&
    typeof item.offer_revision === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(item.offer_revision) &&
    item.input?.kind === 'audio.file' && Number.isSafeInteger(bytes) && bytes > 0 && formatsOf(item) &&
    only(item.options, option) && option?.id === 'subtitles' && option.type === 'boolean' && option.default === false &&
    audioOutputs(item) &&
    Array.isArray(destinations) && destinations.length > 0 && new Set(destinations).size === destinations.length &&
    destinations.every(value => targets.includes(value))
}

function audioOf(operations, targets, id) {
  const item = operations.find(o => o.id === id && o.major === 1)
  if (!item && !operations.some(o => o.id === id)) return { summary: { state: 'unauthorized' } }
  if (item?.state === 'unavailable') {
    const reason = ['paused', 'node_unavailable', 'template_pending'].includes(item.reason) ? item.reason : 'unknown'
    return { summary: { state: 'unavailable', reason } }
  }
  if (!item || !supported(item, targets)) return { summary: { state: 'unsupported' } }
  const maxBytes = item.input.max_bytes
  const formats = Object.freeze(formatsOf(item))
  const allowed = Object.freeze(item.delivery_targets.toSorted())
  const offer = Object.freeze({ id: item.id, major: 1, offer_revision: item.offer_revision,
    ...(hasArchive(item) ? { archive } : {}),
    ...(id === 'meeting.minutes' ? { destination: item.data_use[1].destination } : {}),
    disclosures: item.data_use,
    input: Object.freeze({ kind: 'audio.file', max_bytes: maxBytes, formats }), delivery_targets: allowed })
  return { offer, summary: { state: 'ready', targets: allowed, maxBytes, formats, uses: item.data_use.map(d => d.destination) } }
}

const readers = {
  mixed: mixedOf,
  video: videoOf,
  summary: (operations, targets) => summaryOf(operations, targets, modelDestination),
  article: (operations, targets) => articleOf(operations, targets, modelDestination),
  transcription: (operations, targets) => audioOf(operations, targets, 'audio.transcribe'),
  minutes: (operations, targets) => audioOf(operations, targets, 'meeting.minutes'),
  essay: (operations, targets) => essayOf(operations, targets, modelDestination),
}

export function createManagedCatalog(read) {
  const listeners = new Set()
  let view = { state: 'unset' }
  const offers = new Map()
  let canQuery = false
  let scope, etag, pending

  function publish(next, entries = {}, query = canQuery) {
    view = next
    // 其他操作变动时保留未变化的授权对象，已审核的计划仍绑定自己的引用。
    let changed = canQuery !== query
    for (const name of Object.keys(readers)) {
      const offer = entries[name]?.offer
      if (JSON.stringify(offer) === JSON.stringify(offers.get(name))) continue
      offers.set(name, offer)
      changed = true
    }
    canQuery = query
    if (changed) {
      for (const listener of listeners) listener()
    }
    return view
  }
  function reset(state) {
    scope = etag = undefined
    return publish({ state }, undefined, false)
  }
  function failed(error) {
    if (error?.status === 401 || error?.status === 403) return reset('unauthorized')
    return reset(error?.code === 'managed_invalid' ? 'invalid' : 'unknown')
  }
  function identify(link, targets) {
    const key = JSON.stringify([link.base, link.homeId, link.deviceId, link.generation, targets.toSorted()])
    if (scope !== key) {
      reset('unknown')
      scope = key
      // 历史查询仅依赖设备和目标，是否允许新提交由目录另行决定。
      publish(view, undefined, targets.length > 0)
    }
  }
  // 只有本次身份和授权范围已核验时，才可沿用上一份目录中已知的本地名称。
  function invalidCatalog() {
    etag = undefined
    const known = view.transcription && view.transcription.state !== 'unauthorized'
    return publish(known ? { state: 'invalid', transcription: { state: 'invalid' } } : { state: 'invalid' })
  }
  async function consume(link, targets, request) {
    if (!link) return reset('unset')
    identify(link, targets)
    let result
    try {
      result = await request(etag)
    } catch (error) {
      if (error?.code === 'managed_invalid') return invalidCatalog()
      throw error
    }
    if (result.status >= 400) return failed(result)
    if (result.cacheControl !== 'private, no-cache' || !/^"[a-zA-Z0-9._-]{1,128}"$/.test(result.etag)) {
      return invalidCatalog()
    }
    if (result.status === 304 && etag && etag === result.etag) return view
    const { body } = result
    if (result.status !== 200 || !validDocument(body, link.homeId)) return invalidCatalog()
    etag = result.etag
    const next = { state: 'current', refreshAfter: Math.min(body.refresh_after_seconds, 300) }
    const entries = {}
    for (const [name, reader] of Object.entries(readers)) {
      entries[name] = reader(body.operations, targets)
      next[name] = entries[name].summary
    }
    return publish(next, entries)
  }
  return {
    identify, failed, reset,
    refresh() {
      return pending ??= read(consume).catch(failed).finally(() => { pending = undefined })
    },
    get view() { return view },
    get canQueryTranscriptions() { return canQuery },
    get: name => offers.get(name),
    get transcription() { return offers.get('transcription') },
    get minutes() { return offers.get('minutes') },
    onOffersChanged(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
