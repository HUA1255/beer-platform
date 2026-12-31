// 端到端测试共用的 HTTPS Home、回环 WebDAV 和语音节点。
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { startHomeProcess } from './check-home.mjs'

// 2 秒、8 kHz、16 位单声道静音。
export const wav = Buffer.alloc(32044)
wav.write('RIFF')
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)

async function launch(root, node, content) {
  const file = fileURLToPath(new URL('./home_server.py', import.meta.url))
  const child = await startHomeProcess(file, root, node, content)
  const exited = once(child, 'exit')
  const lines = createInterface({ input: child.stdout })
  const stop = async () => {
    child.stdin.end()
    assert.deepEqual(await exited, [0, null])
  }
  let timer
  try {
    const [line] = await Promise.race([
      once(lines, 'line'),
      exited.then(() => { throw Error('Home 启动前退出') }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Home 启动超时')), 30000) }),
    ])
    return { ...JSON.parse(line), stop }
  } catch (error) {
    child.stdin.end()
    throw error
  } finally {
    clearTimeout(timer)
    lines.close()
  }
}

export async function startHome() {
  const root = await mkdtemp(join(tmpdir(), 'beer-home-'))
  const ca = join(root, 'ca.pem')
  const trusted = getCACertificates()
  const node = { files: new Map(), jobs: 0, puts: 0, videos: new Map(), refuse: {}, summaries: [],
    voice: new Map(), outcomes: [], essays: [], essayOutcomes: [], online: true }
  const server = createServer(async (req, res) => {
    const data = []
    for await (const chunk of req) data.push(chunk)
    const bytes = Buffer.concat(data)
    if (req.url.startsWith('/dav/')) return webdav(node, req, res, bytes)
    return voice(node, req, res, bytes)
  })
  const writer = createServer(async (req, res) => {
    const data = []
    for await (const chunk of req) data.push(chunk)
    return content(node, req, res, Buffer.concat(data))
  })
  let service
  const close = async () => {
    try { await service?.stop() } finally {
      server.close()
      server.closeAllConnections()
      writer.close()
      writer.closeAllConnections()
      setDefaultCACertificates(trusted)
      await rm(root, { recursive: true, force: true })
    }
  }

  try {
    await writeFile(join(root, 'ssl.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n')
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '1',
      '-config', 'ssl.cnf', '-subj', '/CN=localhost', '-keyout', 'key.pem', '-out', ca], { cwd: root, stdio: 'ignore' })
    setDefaultCACertificates([await readFile(ca, 'utf8')])
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = 'http://127.0.0.1:' + server.address().port
    writer.listen(0, '127.0.0.1')
    await once(writer, 'listening')
    const second = 'http://127.0.0.1:' + writer.address().port
    service = await launch(root, address, second)
    const base = 'https://127.0.0.1:' + service.port

    async function admin(path, body) {
      const result = await fetch(base + '/admin/v1/' + path, {
        method: body ? 'POST' : 'GET', redirect: 'error',
        headers: { authorization: 'Bearer ' + service.admin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert.ok(result.ok, path + ' ' + result.status)
      return result.json()
    }
    async function approve({ pairingId, checkCode, homeId, retryAfter }) {
      assert.equal((await admin('identity')).home_id, homeId)
      const request = (await admin('pairings')).requests.find(row => row.pairing_id === pairingId)
      assert.equal(request?.app, 'beer')
      assert.equal(request.device, 'Beer')
      assert.equal(request.check_code, checkCode)
      const approval = await admin('pairings/' + pairingId + '/approve', {
        app: 'beer', targets: ['work'], check_code: checkCode,
      })
      assert.equal(approval.state, 'approved')
      await delay(retryAfter * 1000)
    }
    async function enableVoice() {
      for (const [revision, action] of ['add', 'test', 'approve'].entries()) {
        const result = await admin('connections/beebox/' + action, { revision })
        if (action === 'test') assert.equal(result.health, 'healthy')
      }
    }
    async function enableLinks() {
      for (const [revision, action] of ['add', 'test', 'approve'].entries()) {
        await admin('connections/brew/' + action, { revision,
          ...(action === 'approve' ? { capabilities: ['link.resolve', 'content.collect', 'text.summarize', 'research.essay'] } : {}) })
      }
    }
    // 网关进程用真实时钟，把期限提前相当于过了这么久。
    function age(seconds) {
      const db = new DatabaseSync(join(root, 'home.sqlite3'))
      try { db.prepare('UPDATE home_devices SET expires_at=expires_at-?').run(seconds) } finally { db.close() }
    }
    async function completed(runId) {
      assert.ok(runId)
      for (let i = 0; i < 100; i++) {
        const { runs } = await admin('runs')
        const { status } = runs.find(row => row.run_id === runId) ?? {}
        if (status === 'succeeded') return
        assert.ok(['queued', 'running'].includes(status), '转写失败 ' + status)
        await delay(200)
      }
      assert.fail('转写超时')
    }
    return { base, ca, node, admin, approve, enableVoice, enableLinks, age, completed, close }
  } catch (error) {
    await close()
    throw error
  }
}

function webdav(node, req, res, bytes) {
  const path = decodeURIComponent(req.url)
  const { files } = node
  if (req.headers.authorization !== 'Basic ' + Buffer.from('test-user:test-password').toString('base64')) {
    return res.writeHead(401).end()
  }
  if (req.method === 'GET' && path === '/dav/archive/old/开会 #1.wav') return res.end(wav)
  if (!path.startsWith('/dav/archive/')) return res.writeHead(403).end()
  if (req.method === 'MKCOL') return res.writeHead(201).end()
  if (req.method === 'PUT') {
    if (req.headers['if-none-match'] !== '*' || files.has(path)) return res.writeHead(412).end()
    files.set(path, bytes)
    node.puts++
    return res.writeHead(201).end()
  }
  if (!files.has(path)) return res.writeHead(404).end()
  if (req.method === 'GET') return res.end(files.get(path))
  if (req.method === 'MOVE') {
    const destination = decodeURIComponent(new URL(req.headers.destination).pathname)
    if (req.headers.overwrite !== 'F' || files.has(destination)) return res.writeHead(412).end()
    files.set(destination, files.get(path))
    files.delete(path)
    if (node.dropMove) { node.dropMove = false; return res.destroy() }
    return res.writeHead(201).end()
  }
  res.writeHead(405).end()
}

const [manifest, contentManifest] = JSON.parse(await readFile(new URL('../../contracts/v1/nodes.json', import.meta.url)))
Object.assign(manifest.capabilities[0], { accepts: ['audio.file', 'media.direct', 'media.link'],
  platforms: ['bilibili', 'youtube', 'zhihu'] })
manifest.capabilities[0].limits.max_upload_bytes = 1000000
const sites = ['wechat', 'x', 'xiaohongshu']
contentManifest.capabilities[0].platforms = sites
contentManifest.capabilities.push({ id: 'research.essay', major: 1, binding: 'brew.essay.v1', execution: 'job', ready: true,
  accepts: ['essay.prompt', 'essay.avoid_titles'], produces: ['essay.md', 'references.json'],
  data_use: ['external_search', 'external_site', 'external_text_model'],
  search: { accepts: ['search.query'], produces: ['link.url'], ready: true } }, { id: 'link.resolve', major: 1, binding: 'brew.resolve.v1', platforms: sites,
  accepts: ['link.url'], produces: ['link.metadata', 'media.direct'], execution: 'sync', data_use: ['external_site'], ready: true })

function voice(node, req, res, bytes) {
  if (!node.online) return req.destroy()
  if (req.headers.authorization !== 'Bearer test-voice') return res.writeHead(401).end()
  const json = (body, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  const source = { type: 'file', file_id: 'file-18' }
  // 视频链接任务，refuse 按网址指定节点错误码。
  const [, id, rest = ''] = /^\/v1\/jobs\/(video-\d+)(\/.*)?$/.exec(req.url) ?? []
  const submitted = req.url === '/v1/jobs' && req.method === 'POST' && JSON.parse(bytes)
  if (submitted && submitted.source.type === 'url') {
    const { url } = submitted.source
    const found = { type: 'url', url, platform: url.includes('bilibili') ? 'bilibili' : 'youtube', title: '候鸟迁徙', author: '观鸟人',
      duration_ms: 61000, text_source: submitted.options?.prefer === 'asr' ? 'asr' : 'platform_manual', part: null, part_title: null, page_url: null }
    const video = { id: 'video-' + (node.videos.size + 1), found, error: node.refuse[url] }
    node.videos.set(video.id, video)
    return json(videoJob(video), 201)
  }
  if (id) {
    const video = node.videos.get(id)
    const line = '白鹳飞过湿地'
    const piece = { start: 0, end: 1, text: line, speaker: null }
    if (rest === '') return json(videoJob(video))
    if (rest === '/result') return json({ job_id: id, status: 'succeeded', source: video.found, text: line, speakers: [],
      segments: [{ ...piece, id: 1, paragraph: 1 }], paragraphs: [{ ...piece, index: 1, segment_ids: [1] }] })
    if (rest === '/exports/md') return res.writeHead(200, { 'content-type': 'text/markdown' }).end('# audio\n\n## `00:00:00`\n\n' + line + '\n')
    if (rest === '/exports/srt') return res.writeHead(200, { 'content-type': 'application/x-subrip' }).end('1\n00:00:00,000 --> 00:00:01,000\n' + line + '\n')
    return res.writeHead(404).end()
  }
  // outcomes 依次指定新任务的状态，没指定时直接完成。retryable 的失败重试后完成。
  const [, jobId, action = ''] = /^\/v1\/jobs\/(job-\d+)(\/.*)?$/.exec(req.url) ?? []
  let job = node.voice.get(jobId)
  if (req.url === '/v1/jobs' && req.method === 'POST') {
    node.jobs++
    job = { id: 'job-' + (41 + node.jobs), kind: 'transcription', source, retryable: false, status: 'succeeded', ...node.outcomes.shift() }
    node.voice.set(job.id, job)
    return json(job, 201)
  }
  if (jobId && !job) return res.writeHead(404).end()
  if (action === '/retry') {
    Object.assign(job, { status: 'succeeded', retryable: false, error_code: undefined })
    return json({ ...job, status: 'queued' })
  }
  const text = '河岸观察记录'
  const part = { start: 0, end: 1, text, speaker: null }
  switch (req.method + ' ' + req.url.replace(jobId ?? '-', 'ID')) {
    case 'GET /v1/health': return json({ online: true, ready: true, queue: { paused: false } })
    case 'GET /v1/models': return json({ error_code: 'AUTH_ADMIN_REQUIRED' }, 403)
    case 'GET /v1/capabilities': return json(manifest)
    case 'POST /v1/files':
      if (!bytes.includes(wav)) return res.writeHead(400).end()
      return json({ id: source.file_id, size_bytes: wav.length, sha256: createHash('sha256').update(wav).digest('hex') }, 201)
    case 'GET /v1/jobs/ID': return json(job)
    case 'GET /v1/jobs/ID/result':
      return json({ job_id: job.id, status: job.status, source, text, speakers: [],
        segments: [{ ...part, id: 1, paragraph: 1 }], paragraphs: [{ ...part, index: 1, segment_ids: [1] }] })
    case 'GET /v1/jobs/ID/exports/md':
      return res.writeHead(200, { 'content-type': 'text/markdown' }).end('# audio\n\n## `00:00:00`\n\n' + text + '\n')
    case 'GET /v1/jobs/ID/exports/srt':
      return res.writeHead(200, { 'content-type': 'application/x-subrip' }).end('1\n00:00:00,000 --> 00:00:01,000\n' + text + '\n')
    default: res.writeHead(404).end()
  }
}

const videoJob = ({ id, found, error }) => ({ id, kind: 'transcription', source: found, retryable: false,
  status: error ? 'failed' : 'succeeded', ...(error ? { error_code: error } : {}) })

const page = { platform: 'wechat', kind: 'article', canonical_url: 'https://mp.weixin.qq.com/s/wetland', title: '湿地手记',
  account: '自然笔记', author: null, published_at: '2026-12-01T08:00:00+08:00', text: '芦苇荡里有黑翅长脚鹬。', images: [], video_url: null }

function content(node, req, res, bytes) {
  if (req.headers.authorization !== 'Bearer test-content') return res.writeHead(401).end()
  const model = { 'x-brew-summary-model': 'example/a', 'x-brew-search-provider': 'tavily' }
  const json = (body, status = 200) => res.writeHead(status, { 'content-type': 'application/json', ...model }).end(JSON.stringify(body))
  const path = req.url
  if (path === '/v1/permissions') return json({ stage: 'auth', error_code: 'AUTH_FORBIDDEN' }, 403)
  if (path === '/v1/capabilities') return json(contentManifest)
  if (path === '/v1/resolve') return json(page)
  const body = bytes.length ? JSON.parse(bytes) : undefined
  const [, number, tail = ''] = /^\/v1\/jobs\/essay-(\d+)(\/.*)?$/.exec(path) ?? []
  const essay = node.essays[number - 1]
  const essayJob = item => ({ id: item.id, kind: 'essay', status: item.status, retryable: item.retryable })
  if (path === '/v1/jobs' && body.kind === 'essay') {
    const item = { id: 'essay-' + (node.essays.length + 1), body, status: 'succeeded', retryable: false, ...node.essayOutcomes.shift() }
    node.essays.push(item)
    return json(essayJob(item), 201)
  }
  if (tail === '/retry') Object.assign(essay, { status: 'succeeded', retryable: false })
  if (essay && ['', '/retry'].includes(tail)) return json(essayJob(essay))
  if (essay && tail === '/result') return json({ job_id: essay.id, kind: 'essay', status: 'succeeded', result: { kind: 'essay',
    title: '第 ' + number + ' 篇湿地随笔', markdown: '候鸟每年回来[1]。', references: [{ n: 1, title: '迁徙志', url: 'https://example.org/birds',
      site: '示例', author: null, published_at: null, accessed_at: '2026-12-30' }] } })
  if (path === '/v1/jobs') {
    // 与 Brew 一致：背景字段可以不传，不能为空。
    if (body.kind === 'summary' && Object.values(body.background ?? {}).some(value => !value?.trim())) {
      return json({ detail: 'invalid background' }, 422)
    }
    if (body.kind === 'summary') node.summaries.push(body)
    const id = body.kind === 'summary' ? 'summary-' + node.summaries.length : 'album'
    return json({ id, kind: body.kind, status: 'succeeded', retryable: false }, 201)
  }
  const [, id, rest = ''] = /^\/v1\/jobs\/([a-z0-9-]+)(\/.*)?$/.exec(path) ?? []
  if (!id) return res.writeHead(404).end()
  const kind = id === 'album' ? 'collect' : 'summary'
  if (rest === '') return json({ id, kind, status: 'succeeded', retryable: false })
  if (rest === '/files') return json({ items: [], total: 0 })
  const { type } = node.summaries[id.split('-')[1] - 1] ?? {}
  if (rest === '/result') return json({ job_id: id, kind, status: 'succeeded',
    result: kind === 'collect' ? { ...page, files: [] } : { type: type ?? '视频', markdown: '要点：第 ' + id.split('-')[1] + ' 份摘要' } })
  res.writeHead(404).end()
}
