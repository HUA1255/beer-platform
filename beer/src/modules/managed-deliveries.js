// 托管交付只用设备业务入口。列表不写库，调用方另行取得本地写入授权后才可领取。
import { createHash } from 'node:crypto'
import { constants, lstat, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { HttpError } from '../http/router.js'
import { minutesPreview, submittedRun, verifyDeliverySource } from './managed-transcriptions.js'
import { validateMixed, verifyMixedFiles } from '../managed-mixed.js'
import { siteNames, validateArticle, verifyArticleFiles } from '../managed-article.js'
import { captionSeconds, clock, essayBody, fileLinks, noteHead, plainLine, publishedDate } from '../managed-notes.js'
import { isVideo, validateVideo, videoFacts } from '../managed-video.js'
import { summaryBlock, summaryOperation, validateSummary } from '../managed-summary.js'
import { mergeSummary } from './managed-summaries.js'
import { placeEssay } from './daily-essay.js'
import { verifyArticleSource } from './managed-links.js'
import { checkCitations, isEssay, essayOperation, readReferences, validateEssay } from '../managed-essay.js'
import { checkWriter } from './managed-writer.js'
import { localDate } from '../dates.js'
import { withImportWriter, listFolder, locate, publishEntry } from './library.js'
import { MATERIALS_FOLDER } from './materials.js'
import { resolveVault, runInVault } from './vault.js'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const id = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

function installationId({ base, homeId, deviceId, generation }) {
  return digest([base, homeId, deviceId, generation])
}

function invalid() {
  throw new HttpError(502, 'delivery_invalid', 'Home 返回的结果不完整，没有入库')
}

function delivery(item, target) {
  if (!id(item?.delivery_id) || !id(item.run_id) || item.target !== target || item.manifest_version !== 1 ||
      !['pending', 'acknowledged'].includes(item.status)) invalid()
  const { run_id, delivery_id, manifest_version, status } = item
  return { run_id, delivery_id, manifest_version, target, status }
}

export async function selection(ctx) {
  const saved = await ctx.state.get('vault')
  if (!saved?.path) return null
  const root = await resolveVault(ctx)
  const { dev, ino } = await stat(root, { bigint: true })
  return { root, selectionId: saved.selectionId, vault: digest([await realpath(root), String(dev), String(ino)]) }
}

async function request(ctx, binding, path, options) {
  const { status, body, media, size } = await ctx.services.managed.request(binding, path, options)
  if (status === 409) conflict()
  if (status === 403) throw new HttpError(403, 'delivery_forbidden', '当前设备未获准读取此项交付')
  if (status !== 200 || !body) invalid()
  const part = options?.essayPart
  if (part && (size !== String(part.bytes) || media?.toLowerCase().replace(/;\s*charset=utf-8$/, '') !== part.media_type)) {
    await body.cancel().catch(() => {})
    conflict()
  }
  return body
}

export function createDeliveries(ctx) {
  async function snapshot(target) {
    const binding = await ctx.services.managed.binding()
    if (!binding.targets.includes(target)) throw new HttpError(403, 'delivery_target', '当前设备未获准领取这个目标')
    const selected = await selection(ctx)
    return { binding, selected, scope: selected && digest([binding, target, selected]) }
  }

  async function list(target) {
    const { binding, scope, selected } = await snapshot(target)
    const body = await request(ctx, binding, '/v1/deliveries?target=' + target)
    if (!Array.isArray(body.deliveries)) invalid()
    const deliveries = body.deliveries.map(item => delivery(item, target))
    if (new Set(deliveries.map(item => item.delivery_id)).size !== deliveries.length) invalid()
    if (selected) {
      for (const row of deliveries) {
        const saved = await ctx.state.get(journalKey(selected, binding, row))
        if (saved?.installation === installationId(binding) && saved.run === row.run_id && saved.target === target) {
          row.local = saved.local
        }
      }
    }
    return { scope, deliveries }
  }

  async function receive(scope, item, { fileId, kind, signal, grant, checked = new Map() } = {}) {
    const row = delivery(item, item?.target)
    const { binding, selected, scope: current } = await snapshot(row.target)
    if (!scope || scope !== current) throw new HttpError(409, 'delivery_changed', '请重新核对目标、连接和资料库')
    async function guard() {
      if (digest(await selection(ctx)) !== digest(selected)) throw new HttpError(409, 'vault_changed', '资料库已切换，请重试')
      if (grant && ctx.services.automaticGrant()?.id !== grant.id) {
        throw new HttpError(409, 'delivery_stopped', '自动存入已停用')
      }
      signal?.throwIfAborted()
    }
    async function beforePublish() {
      if (grant) await checkWriter(ctx, binding, grant, { guard, signal })
      else if (digest(await ctx.services.managed.binding()) !== digest(binding)) conflict()
      await guard()
    }
    await guard()
    const call = (path, options) => request(ctx, binding, path, { ...options, guard, signal })
    const path = '/v1/deliveries/' + row.delivery_id
    return runInVault(selected.root, () => withImportWriter(ctx, MATERIALS_FOLDER, write, () => {
      throw new HttpError(409, 'delivery_busy', '本库已有取回任务，请稍后重试')
    }))

    async function write() {
      await guard()
      const key = journalKey(selected, binding, row)
      const saved = await ctx.state.get(key)
      const installation = installationId(binding)
      if (saved && (saved.installation !== installation || saved.run !== row.run_id || saved.target !== row.target)) conflict()
      const raw = saved?.manifest ?? await call(path + '/result')
      const manifest = validateManifest(row, raw, { fileId, kind })
      const from = await verifyDeliverySource(ctx, binding, manifest, checked) ?? await verifyArticleSource(ctx, binding, manifest, checked)
      // 切换资料库后，不把在另一个库里提交的内容自动存过来。
      if (grant && from && from.vault !== await resolveVault(ctx)) {
        throw new HttpError(409, 'delivery_elsewhere', '这条是在另一个资料库里提交的，切换回去会自动存入，也可以点「再存一次」存到这里')
      }
      if (isSummary(manifest)) {
        if (saved?.local.status === 'acknowledged') return saved.local
        const merged = saved?.local ?? await mergeSummary(ctx, row.run_id, () => readText(call, manifest.artifacts[0]), beforePublish)
        if (merged) {
          const record = { installation, run: row.run_id, target: row.target, manifest, local: { ...merged, status: 'pending_ack' } }
          await ctx.state.set(key, record, { flush: true })
          return acknowledge(ctx, key, record, call)
        }
      }
      const submitted = await submittedRun(ctx, binding, row.run_id)
      if (isEssay(manifest) && submitted?.essay) {
        if (saved?.placed && saved.local.status === 'acknowledged') return saved.local
        const placed = saved ? saved.placed && { local: saved.local, essay: saved.essay }
          : await placeEssay(ctx, submitted, manifest, part => download(call, part, true), conflict, beforePublish)
        if (placed) {
          const record = { installation, run: row.run_id, target: row.target, manifest, placed: true, essay: placed.essay,
            local: { ...placed.local, status: 'pending_ack' } }
          await ctx.state.set(key, record, { flush: true })
          return acknowledge(ctx, key, record, call)
        }
      }
      const marker = '.beer-' + digest([binding.homeId, row.run_id]) + '.json'
      let entry = await findEntry(ctx, marker)
      if (!entry) {
        if (saved) conflict()
        entry = await publish(ctx, manifest, marker, call, beforePublish, submitted)
      }
      if (saved?.local.status === 'acknowledged') return { ...saved.local, path: entry + '/index.md' }
      let edited
      try {
        edited = await verify(ctx, entry, marker, manifest)
      } catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) conflict()
        throw error
      }
      // 发布成功后可能没来得及登记。只有原版和其余产物均通过核验时才恢复手改对照。
      if (edited) await beforePublish()
      const local = { path: entry + '/index.md', status: edited ? 'conflict' : 'pending_ack', missing: manifest.missing }
      if (article(manifest)) local.operation = isVideo(manifest) ? 'video.transcribe' : mixed(manifest) ? 'link.organize' : 'article.save'
      if (isSummary(manifest)) local.operation = summaryOperation
      if (isEssay(manifest)) local.operation = essayOperation
      if (meeting(manifest)) local.operation = 'meeting.minutes'
      const record = { installation, run: row.run_id, target: row.target, manifest, local }
      if (isEssay(manifest)) {
        const { title } = await essayFiles(await locate(ctx, entry), manifest, true)
        record.essay = { title, date: saved?.essay?.date ?? localDate(ctx.now()) }
      }
      await ctx.state.set(key, record, { flush: true })
      if (edited) conflict()
      if (grant) await checkWriter(ctx, binding, grant, { guard, signal })
      return acknowledge(ctx, key, record, call)
    }
  }

  async function previewDelivery(scope, item, essay) {
    const row = delivery(item, item.target)
    const { binding, selected, scope: current } = await snapshot(row.target)
    if (!scope || current !== scope) conflict()
    const saved = await ctx.state.get(journalKey(selected, binding, row))
    if (saved?.installation !== installationId(binding) || saved.run !== row.run_id || saved.target !== row.target) conflict()
    const manifest = validateManifest(row, saved.manifest, {})
    if (essay ? !isEssay(manifest) : !meeting(manifest)) invalid()
    return runInVault(selected.root, async () => {
      const marker = '.beer-' + digest([binding.homeId, row.run_id]) + '.json'
      const entry = await findEntry(ctx, marker)
      if (!entry) conflict()
      const record = await verifyMarker(ctx, entry, marker, manifest)
      if (saved.local.status === 'conflict' && record.delivery !== row.delivery_id) conflict()
      if (essay) {
        const result = await essayFiles(await locate(ctx, entry), manifest, false)
        if ((await snapshot(row.target)).scope !== scope) conflict()
        return result
      }
      async function preview(name, expected) {
        const path = await locate(ctx, entry + '/' + name)
        if (!(await lstat(path)).isFile()) conflict()
        const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        return minutesPreview(createReadStream(path, { flags }), conflict, expected)
      }
      const original = await preview(summaryBaseline, manifest.artifacts.find(p => p.role === 'summary.md'))
      const summary = await preview('summary.md')
      const transcript = await preview('transcript.md')
      const truncated = Object.entries({ original, summary, transcript }).filter(([, p]) => p.truncated).map(([name]) => name)
      if ((await snapshot(row.target)).scope !== scope) conflict()
      return { version: row.manifest_version, transcript: transcript.text, summary: summary.text, original: original.text,
        ...(truncated.length ? { truncated, summaryChanged: summary.sha256 !== original.sha256 } : {}) }
    })
  }

  return { list, receive,
    minutes: (scope, item) => previewDelivery(scope, item, false),
    essay: (scope, item) => previewDelivery(scope, item, true) }
}

// 发送前已持久记录完整的交付标识。网络中断不代表未受理，下次用同一内容重放。
async function acknowledge(ctx, key, record, call) {
  const { delivery_id, target, manifest_version } = record.manifest
  const json = { delivery_id, target, manifest_version }
  let receipt
  try {
    receipt = await call('/v1/deliveries/' + delivery_id + '/ack', { method: 'POST', json })
  } catch (e) {
    if (e.code === 'managed_unavailable') return record.local
    throw e
  }
  if (!id(receipt.receipt_id) || Object.keys(json).some(k => receipt[k] !== json[k])) conflict()
  const local = { ...record.local, status: 'acknowledged' }
  await ctx.state.set(key, { ...record, local, receipt: receipt.receipt_id }, { flush: true })
  return local
}

const audioMedia = { 'transcript.md': 'text/markdown', 'summary.md': 'text/markdown', 'subtitles.srt': 'application/x-subrip' }
const mixed = manifest => Object.hasOwn(manifest.source, 'content_kind')
const isSummary = manifest => manifest.source.kind === 'material.bundle'
const article = manifest => manifest.source.kind === 'link.url'
const meeting = manifest => manifest.source.kind === 'audio.file' && manifest.artifacts.some(a => a.role === 'summary.md')
const filename = part => part.role === 'original' ? 'original.bin' : part.role

async function* download(call, artifact, minutes) {
  const essayPart = artifact.role === 'essay.md' || artifact.role === 'references.json' ? artifact : undefined
  const bytes = await call('/v1/artifacts/' + artifact.id + '/content', { stream: true, essayPart })
  const chunks = checkedBytes(bytes, artifact)
  if (!minutes || artifact.media_type !== 'text/markdown') return yield* chunks
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let readable = false
  for await (const chunk of chunks) {
    try {
      if (decoder.decode(chunk, { stream: true }).trim()) readable = true
    } catch { conflict() }
    yield chunk
  }
  try { decoder.decode() } catch { conflict() }
  if (!readable) conflict()
}

async function readText(call, artifact) {
  const chunks = []
  for await (const chunk of download(call, artifact, true)) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

async function* checkedBytes(input, artifact) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of input) {
    size += chunk.length
    if (size > artifact.bytes) conflict()
    hash.update(chunk)
    yield chunk
  }
  if (size !== artifact.bytes || hash.digest('hex') !== artifact.sha256) conflict()
}

function conflict() {
  throw new HttpError(409, 'delivery_conflict', '取回的内容和已有素材对不上，没有覆盖原来的内容')
}

function journalKey(selected, binding, row) {
  return 'delivery-' + digest([selected.vault, binding.homeId, row.delivery_id, row.manifest_version])
}

// 再交付使用新的交付和产物编号。同一运行只复用来源及全部原件基线均相同的条目。
function baseline(manifest) {
  const { source, artifacts, missing } = manifest
  const identity = ['file', 'audio.file'].includes(source.kind) ? [source.kind, source.file_id] : [source]
  return digest([...identity, artifacts.map(p => [p.role, p.bytes, p.sha256]).sort(), missing])
}

async function findEntry(ctx, marker) {
  let found
  for (const item of (await listFolder(ctx, MATERIALS_FOLDER)).entries) {
    if (item.kind !== 'folder') continue
    const directory = await locate(ctx, item.path)
    if (!(await lstat(directory)).isDirectory()) continue
    const info = await lstat(directory + '/' + marker).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (!info) continue
    if (found || !info.isFile()) conflict()
    found = item.path
  }
  return found
}

const summaryBaseline = '.beer-summary-v1.txt'
const maxLinkIndex = 512 * 1024
const maxLinkSource = 256 * 1024

// 暂存和复读都按实际字节限流。即使文件在检查后被替换或追加，也不整份读入。
async function boundedRead(path, limit) {
  const stream = createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK })
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    size += chunk.length
    if (size > limit) conflict()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}

function linkIndex(manifest, date, title, body) {
  const { source } = manifest
  const head = noteHead({ title, type: source.content_kind === 'video' ? '视频' : '图文', source: JSON.stringify(plainLine(source.url)),
    runId: manifest.run_id, date, facts: { 平台: siteNames([source.platform]), 作者: source.author,
      发布时间: publishedDate(source.published_at), ...(isVideo(manifest) ? videoFacts(source) : {}) } })
  const note = text => head + '\n' + text.trim() + '\n'
  if (Buffer.byteLength(body) <= maxLinkIndex) {
    const full = note(body)
    if (Buffer.byteLength(full) <= maxLinkIndex) return full
  }
  const links = manifest.artifacts.filter(a => !a.role.startsWith('image-'))
    .map(({ role }) => '[' + role + '](' + role + ')')
  const index = note(['内容较长，请在本地打开以下原件。', ...links].join('\n\n'))
  if (Buffer.byteLength(index) > maxLinkIndex) conflict()
  return index
}

const kindOf = manifest => isEssay(manifest) ? '研究短文' : isSummary(manifest) ? '摘要' : isVideo(manifest) ? '视频转写'
  : mixed(manifest) ? '整理链接' : article(manifest) ? '托管图文' : meeting(manifest) ? '会议纪要'
    : manifest.source.kind === 'file' ? '托管原件' : '录音转写'

/** 录音用提交时的文件名，链接用内容标题。都没有时用类型加编号。 */
function titleOf(manifest, submitted) {
  const name = article(manifest) ? manifest.source.title : isSummary(manifest) ? submitted?.title && '摘要 ' + submitted.title
    : manifest.source.kind === 'audio.file' ? submitted?.name?.replace(/\.[a-z0-9]{1,8}$/i, '') : ''
  return plainLine(name).slice(0, 200) || kindOf(manifest) + '-' + manifest.run_id.slice(0, 10)
}

const nofollow = constants.O_RDONLY | constants.O_NOFOLLOW

/** 录音的属性和正文。摘要直接写进正文，文字稿另存，太长不重复。 */
async function audioIndex(stage, manifest, date, title, submitted, names) {
  const srt = manifest.artifacts.find(a => a.role === 'subtitles.srt')
  let seconds
  if (srt) {
    const chunks = []
    for await (const chunk of createReadStream(stage + '/subtitles.srt', { flags: nofollow, start: Math.max(0, srt.bytes - 4096) })) chunks.push(chunk)
    seconds = captionSeconds(Buffer.concat(chunks).toString('utf8'))
  }
  const summary = manifest.artifacts.find(a => a.role === 'summary.md')
  const body = []
  if (summary && summary.bytes <= maxLinkIndex) {
    body.push(summaryBlock((await boundedRead(stage + '/summary.md', summary.bytes)).toString('utf8')))
  }
  body.push(fileLinks(names))
  return noteHead({ title, type: '录音', source: '托管 Home', runId: manifest.run_id, date, facts: { 原文件名: submitted?.name,
    时长: clock(seconds), 文字来源: '本地识别', 原件归档: manifest.archive && 'NAS ' + manifest.archive.path } }) + '\n' + body.join('\n\n') + '\n'
}

async function publish(ctx, manifest, marker, call, beforePublish, submitted) {
  const date = localDate(ctx.now())
  let title = titleOf(manifest, submitted)
  const files = {}
  for (const artifact of manifest.artifacts) files[filename(artifact)] = download(call, artifact, meeting(manifest))
  const names = Object.keys(files)
  const record = { delivery: manifest.delivery_id, baseline: baseline(manifest) }
  async function prepareStage(stage) {
    let content
    if (article(manifest)) {
      const read = name => boundedRead(stage + '/' + name, manifest.artifacts.find(a => a.role === name).bytes)
      const verifyFiles = mixed(manifest) ? verifyMixedFiles : verifyArticleFiles
      content = linkIndex(manifest, date, title, await verifyFiles(manifest, read, conflict))
      record.index = digest(content)
    } else if (isEssay(manifest)) {
      const { title: heading, references, text, truncated } = await essayFiles(stage, manifest, true)
      title = plainLine(heading).slice(0, 200) || title
      content = noteHead({ title, type: '文字', source: '研究短文', runId: manifest.run_id, date, facts: { 写作方向: submitted?.prompt } }) + '\n' +
        (truncated ? '内容较长，请打开原稿。\n' : essayBody(text, references)) + '\n' + fileLinks(names) + '\n'
    } else if (manifest.source.kind === 'audio.file') {
      content = await audioIndex(stage, manifest, date, title, submitted, names)
    } else {
      content = noteHead({ title, type: '文件', source: '托管 Home', runId: manifest.run_id, date }) + '\n' + fileLinks(names) + '\n'
    }
    // 在发布前保留独立副本，手改摘要时可以核对，原件不随编辑改变。
    if (meeting(manifest)) {
      const stream = createReadStream(stage + '/summary.md', { flags: nofollow })
      await writeFile(stage + '/' + summaryBaseline, checkedBytes(stream, manifest.artifacts.find(a => a.role === 'summary.md')), { flag: 'wx', flush: true })
    }
    await writeFile(stage + '/index.md', content, { flag: 'wx', flush: true })
    await writeFile(stage + '/' + marker, JSON.stringify(record), { flag: 'wx', flush: true })
    return date + '-' + title
  }
  const entry = await publishEntry(ctx, MATERIALS_FOLDER, date + '-' + title, files, { prepareStage, beforePublish })
  return entry.path
}

async function verifyMarker(ctx, entry, marker, manifest) {
  const path = await locate(ctx, entry + '/' + marker)
  const info = await lstat(path)
  if (!info.isFile() || info.size > 1024) conflict()
  let record
  try { record = JSON.parse(await boundedRead(path, 1024)) } catch { conflict() }
  if (!id(record?.delivery) || record.baseline !== baseline(manifest)) conflict()
  return record
}

async function verify(ctx, entry, marker, manifest) {
  const directory = await locate(ctx, entry)
  if (!(await lstat(directory)).isDirectory()) conflict()
  async function regularFile(name) {
    const file = await locate(ctx, entry + '/' + name)
    if (!(await lstat(file)).isFile()) conflict()
    return file
  }
  const record = await verifyMarker(ctx, entry, marker, manifest)
  const index = await regularFile('index.md')
  if (article(manifest)) {
    const bytes = await boundedRead(index, maxLinkIndex)
    const text = bytes.toString('utf8')
    if (!bytes.equals(Buffer.from(text)) || digest(text) !== record.index) conflict()
  }
  let edited = false
  for (const artifact of manifest.artifacts) {
    const summary = meeting(manifest) && artifact.role === 'summary.md'
    if (summary) {
      const copy = await regularFile(summaryBaseline)
      for await (const _ of checkedBytes(createReadStream(copy), artifact)) { /* 原版 */ }
    }
    const file = await regularFile(filename(artifact))
    try {
      for await (const _ of checkedBytes(createReadStream(file), artifact)) { /* 复读 */ }
    } catch (error) {
      if (!summary || error.code !== 'delivery_conflict' || record.delivery !== manifest.delivery_id) throw error
      edited = true
    }
  }
  return edited
}

const validators = {
  'link.url'(manifest, invalid) {
    if (Object.values(manifest.source).some(v => typeof v === 'string' && v.length > maxLinkSource)) invalid()
    const source = isVideo(manifest) ? validateVideo(manifest, invalid) : mixed(manifest) ? validateMixed(manifest, invalid) : validateArticle(manifest, invalid)
    if (Buffer.byteLength(JSON.stringify(source)) > maxLinkSource) invalid()
    // 图文和视频正文会解码、核对并组合，原图有独立的单张及总量限制。
    let total = 0
    for (const { role, bytes } of manifest.artifacts) {
      if (role.startsWith('image-')) continue
      const limit = role === 'source.json' ? maxLinkSource : 8 * 1024 ** 2
      total += bytes
      if (bytes > limit || total > 16 * 1024 ** 2) invalid()
    }
    return source
  },
  file({ source, artifacts, missing }, invalid) {
    if (!id(source.file_id) || artifacts.length !== 1 || artifacts[0].role !== 'original' ||
        artifacts[0].media_type !== 'application/octet-stream' || missing.length) invalid()
    return { kind: source.kind, file_id: source.file_id }
  },
  'essay.prompt': validateEssay,
  'material.bundle': validateSummary,
  'audio.file'({ source, artifacts, missing }, invalid) {
    const roles = new Set(artifacts.map(part => part.role))
    if (!id(source.file_id) || !roles.has('transcript.md') ||
        artifacts.some(part => !Object.hasOwn(audioMedia, part.role) || audioMedia[part.role] !== part.media_type) ||
        (missing.length && (missing.length !== 1 || missing[0] !== 'subtitles.srt' || roles.has('subtitles.srt')))) invalid()
    return { kind: source.kind, file_id: source.file_id }
  },
}

function validateManifest(row, manifest, expected) {
  const { source, artifacts, expires_at, missing } = manifest
  if (['run_id', 'delivery_id', 'target', 'manifest_version'].some(key => manifest[key] !== row[key]) ||
      (expected.fileId !== undefined && expected.fileId !== source?.file_id) ||
      (expected.kind !== undefined && expected.kind !== source?.kind)) conflict()
  if (typeof source?.kind !== 'string' || !Object.hasOwn(validators, source.kind) ||
      !Array.isArray(artifacts) || !artifacts.length || !Array.isArray(missing) ||
      missing.some(role => typeof role !== 'string') || new Set(missing).size !== missing.length ||
      typeof expires_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(expires_at) ||
      !Number.isFinite(Date.parse(expires_at)) || new Date(expires_at).toISOString().replace('.000Z', 'Z') !== expires_at) invalid()
  const roles = new Set(artifacts.map(part => part?.role))
  if (new Set(artifacts.map(part => part?.id)).size !== artifacts.length || roles.size !== artifacts.length) invalid()
  for (const part of artifacts) {
    if (!id(part?.id) || typeof part.role !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(part.role) ||
        typeof part.media_type !== 'string' ||
        !Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.bytes > 500 * 1024 * 1024 ||
        typeof part.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(part.sha256)) invalid()
  }
  // 只保留复读需要的清单字段，不把附带的未知数据写入 Profile。
  const { run_id, delivery_id, target, manifest_version } = row
  const archive = typeof manifest.archive?.path === 'string' && /^managed-v1\/[a-f0-9]{32}\.[a-z0-9]{1,8}$/.test(manifest.archive.path)
    ? { archive: { path: manifest.archive.path } } : {}
  return { run_id, delivery_id, target, manifest_version, expires_at, missing, ...archive,
    source: validators[source.kind]({ source, artifacts, missing }, invalid),
    artifacts: artifacts.map(({ id, role, media_type, bytes, sha256 }) => ({ id, role, media_type, bytes, sha256 })) }
}

async function essayFiles(entry, manifest, original) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const read = async name => {
    const path = entry + '/' + name
    if (!(await lstat(path)).isFile()) conflict()
    return createReadStream(path, { flags })
  }
  const part = role => manifest.artifacts.find(a => a.role === role)
  const refs = await readReferences(checkedBytes(await read('references.json'), part('references.json')), conflict)
  const body = part('essay.md')
  const stream = await read('essay.md')
  const checked = original ? checkCitations(stream, refs.references.length, conflict) : stream
  const preview = await minutesPreview(checked, conflict, original ? body : undefined)
  return { ...refs, text: preview.text, edited: preview.sha256 !== body.sha256, truncated: preview.truncated }
}

// 仅取本库和本安装已领取过的短文标题，不扫描其他素材或追随远程路径。
export async function essayHistory(ctx, binding) {
  const selected = await selection(ctx)
  const history = []
  for (const file of await readdir(ctx.config.root)) {
    if (!/^delivery-[a-f0-9]{64}\.json$/.test(file)) continue
    const record = await ctx.state.get(file.slice(0, -5))
    if (record?.essay && record.installation === installationId(binding) && binding.targets.includes(record.target) &&
        journalKey(selected, binding, record.manifest) === file.slice(0, -5)) history.push(record.essay)
  }
  return history
}

/** 本库已领取并确认的素材文件夹。 */
export async function receivedEntry(ctx, binding, runId) {
  const selected = await selection(ctx)
  for (const file of await readdir(ctx.config.root)) {
    if (!/^delivery-[a-f0-9]{64}\.json$/.test(file)) continue
    const record = await ctx.state.get(file.slice(0, -5))
    if (record?.run === runId && record.local.status === 'acknowledged' && record.installation === installationId(binding) &&
        journalKey(selected, binding, record.manifest) === file.slice(0, -5)) return record.local.path.replace(/\/index\.md$/, '')
  }
}
