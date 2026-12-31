import test from 'node:test'
import assert from 'node:assert/strict'
import { startBeer, startFake, makeTempDir, listFiles } from './helpers/beer.js'

const now = () => new Date('2026-11-12T10:00:00')
const timed = { title: '读书会', due: '2026-11-18', time: '14:00' }

test('空白安装只读本地，无设备故障、预填地址、钥匙串访问或远程探测', async t => {
  const calls = []
  const beer = await startBeer(t, {
    now,
    fetch: async url => { calls.push(url); throw new Error('离线') },
    secrets: { get: async name => { calls.push(name); return 'old-key' } },
  })
  const { body } = await beer.api('GET', '/settings')
  for (const name of ['reminderApiBase', 'rinApiBase', 'opencodeGoBase']) assert.equal(body.config[name], '')
  for (const name of ['reminder', 'rin', 'opencode', 'web', 'autoAdvanceSchedule']) {
    assert.equal(body.capabilities[name], false, name)
  }
  const home = await beer.api('GET', '/home?ensure=1')
  assert.equal(home.status, 200)
  assert.equal(home.body.tasks.unknown.status, 'none')
  for (const path of ['/unknown?ensure=1', '/materials', '/schedule']) {
    assert.equal((await beer.api('GET', path)).status, 200, path)
  }
  assert.equal((await beer.api('GET', '/quota')).status, 503)
  assert.deepEqual(await listFiles(beer.vault), [])
  assert.deepEqual(calls, [])
})

test('无服务时原样保存文字、普通网址和平台链接，重启后能搜索并编辑正文', async t => {
  const calls = []
  const beer = await startBeer(t, { now, fetch: async url => { calls.push(url); throw new Error('离线') } })
  const text = await beer.api('POST', '/materials/import/text', { title: '札记', content: '芝麻汤圆' })
  assert.equal(text.status, 201)
  for (const url of ['https://example.org/a', 'https://youtu.be/a']) {
    const saved = await beer.api('POST', '/materials/import/url', { url })
    assert.equal(saved.status, 201)
    assert.equal(saved.body.entry.source, url)
    assert.equal(saved.body.entry.type, '链接')
    assert.ok(saved.body.entry.summary.includes(url))
  }
  const after = await beer.restart()
  const result = await after.api('GET', '/search?q=' + encodeURIComponent('芝麻汤圆'))
  const path = result.body.groups[0].hits[0].path
  assert.equal(path, text.body.entry.path)
  const file = '/library/file?path=' + encodeURIComponent(path)
  const { content, version } = (await after.api('GET', file)).body
  const edited = await after.api('PUT', '/library/file', { path, baseVersion: version, content: content + '加桂花\n' })
  assert.equal(edited.status, 200)
  assert.match((await after.api('GET', file)).body.content, /加桂花/)
  assert.deepEqual(calls, [])
})

test('未配置邮件时保存定时日程不报假失败，不访问外部，不抹掉老日程回执', async t => {
  const calls = []
  const beer = await startBeer(t, {
    vault: { '日程.md': '- [ ] 13:00 外出 %%beer id=old remind=30m reminder=r1%% 📅 2026-11-19\n' },
    now, fetch: async url => { calls.push(url); throw new Error('离线') },
  })
  const saved = await beer.api('POST', '/schedule/items', timed)
  assert.equal(saved.status, 201)
  assert.equal(saved.body.reminderError, null)
  const after = await beer.restart()
  const view = await after.api('GET', '/schedule')
  const added = view.body.items.find(item => item.title === timed.title)
  assert.equal(added.reminderError, null)
  assert.equal(added.reminderLabel, null)
  assert.deepEqual(view.body.items.find(item => item.id === 'old').reminderIds, ['r1'])
  assert.deepEqual(calls, [])
})

test('只启用邮件，立即生效、重启保留、停用后本地日程仍可保存', async t => {
  let id = 0
  const worker = await startFake(t, {
    'POST /reminders': (_req, body) => ({ status: 201, body: { id: 'r' + ++id, status: 'pending', ...body } }),
  })
  const store = {}
  const beer = await startBeer(t, { now, secrets: store })
  const changed = []
  const off = beer.context.onCapabilitiesChanged(c => changed.push(c.reminder))
  const service = '/settings/services/reminder'
  const key = '/settings/secrets/reminder-api-key'
  const enabled = await beer.api('PUT', service, { enabled: true, base: worker.url })
  assert.equal(enabled.status, 200)
  assert.equal(enabled.body.capabilities.reminder, false, '等待独立凭据后再注册工具')
  assert.equal((await beer.api('PUT', key, { value: 'only-mail', base: worker.url })).status, 200)
  assert.equal(changed.at(-1), true)
  off()
  const after = await beer.restart()
  const caps = (await after.api('GET', '/capabilities')).body
  assert.equal(caps.reminder, true)
  assert.equal(caps.home, undefined)
  const saved = await after.api('POST', '/schedule/items', timed)
  assert.deepEqual(saved.body.item.reminderIds, ['r1', 'r2'])
  assert.equal(worker.requests[0].headers.authorization, 'Bearer only-mail')
  assert.equal((await after.api('PUT', service, { enabled: false })).status, 200)
  const local = await after.api('POST', '/schedule/items', { ...timed, title: '日记' })
  assert.equal(local.status, 201)
  assert.equal(local.body.reminderError, null)
  assert.equal(worker.requests.length, 2)
  assert.deepEqual((await after.api('GET', '/schedule')).body.items.find(i => i.title === timed.title).reminderIds, ['r1', 'r2'])
  assert.doesNotMatch(JSON.stringify((await after.api('GET', '/settings')).body), /only-mail/)
})

test('自动任务仅在本机明确授权的库运行，切库和重启后与服务状态一致', async t => {
  const beer = await startBeer(t)
  const second = await makeTempDir(t, 'beer-other-')
  const events = []
  const off = beer.context.onCapabilitiesChanged(c => events.push(c.autoAdvanceSchedule))
  const toggle = (name, enabled) => beer.api('PUT', '/settings/services/' + name, { enabled })
  assert.equal((await toggle('autoAdvanceSchedule', true)).status, 200)
  assert.deepEqual(events.at(-1), true)
  await beer.api('PUT', '/vault', { path: second })
  assert.deepEqual(events.at(-1), false)
  await beer.api('PUT', '/vault', { path: beer.vault })
  assert.deepEqual(events.at(-1), true)
  off()
  const after = await beer.restart()
  assert.equal((await after.api('GET', '/capabilities')).body.autoAdvanceSchedule, true)
})

test('更换目标不会复用上一个地址的账号，旧面板不能悄悄写给别的目标，认证请求不跟随重定向', async t => {
  const target = await startFake(t)
  const first = await startFake(t, {
    'GET /zen/go/v1/usage': () => ({ status: 307, headers: { location: target.url + '/forward' }, raw: Buffer.alloc(0) }),
  })
  const store = {}
  const beer = await startBeer(t, { secrets: store })
  const service = '/settings/services/opencode'
  const key = '/settings/secrets/opencode-go-api-key'
  const setAddress = base => beer.api('PUT', service, { base, enabled: true })
  assert.equal((await setAddress('https://user:pass@example.org')).status, 400)
  assert.equal((await setAddress('https://example.org/?key=unsafe')).status, 400)
  assert.equal((await setAddress('file:///tmp')).status, 400)
  assert.equal((await setAddress(first.url)).status, 200)
  assert.equal((await beer.api('PUT', key, { value: 'first', base: first.url })).status, 200)
  await beer.api('GET', '/quota')
  assert.equal(first.requests[0].headers.authorization, 'Bearer first')
  assert.equal(target.requests.length, 0)
  assert.equal((await setAddress(target.url)).status, 200)
  assert.equal((await beer.api('PUT', key, { value: 'stale', base: first.url })).status, 409)
  assert.equal((await beer.api('GET', '/settings')).body.secrets['opencode-go-api-key'], 'missing')
  assert.equal((await beer.api('GET', '/quota')).status, 503)
  assert.equal(target.requests.length, 0)
  assert.equal((await beer.api('PUT', key, { value: 'second', base: target.url })).status, 200)
  await beer.api('GET', '/quota')
  assert.equal(target.requests[0].headers.authorization, 'Bearer second')
})

test('完整连接各自启停，网页提取失败时可保留网址，关停网页后只保存网址', async t => {
  const service = await startFake(t, {
    'GET /book': () => ({ raw: Buffer.from('<article>菜谱</article>'), contentType: 'text/html' }),
  })
  const beer = await startBeer(t, { secrets: {} })
  for (const [name, keys] of Object.entries({
    reminder: ['reminder-api-key'], rin: ['rin-admin-username', 'rin-admin-password'],
    opencode: ['opencode-go-api-key'], web: [],
  })) {
    assert.equal((await beer.api('PUT', '/settings/services/' + name, { enabled: true, base: service.url })).status, 200)
    for (const key of keys) {
      assert.equal((await beer.api('PUT', '/settings/secrets/' + key, { value: key + '-test', base: service.url })).status, 200)
    }
  }
  const after = await beer.restart()
  const caps = (await after.api('GET', '/capabilities')).body
  for (const name of ['reminder', 'rin', 'opencode', 'web']) assert.equal(caps[name], true)
  const save = url => after.api('POST', '/materials/import/url', { url, saveOnFailure: true })
  assert.equal((await save(service.url + '/book')).body.entry.summary, '菜谱')
  const failed = await save(service.url + '/missing')
  assert.equal(failed.status, 201)
  assert.equal(failed.body.entry.source, service.url + '/missing')
  assert.match(failed.body.entry.summary, /页面没抓到/)
  assert.equal((await after.api('PUT', '/settings/services/web', { enabled: false })).status, 200)
  const before = service.requests.length
  assert.ok((await save(service.url + '/book')).body.entry.summary.includes(service.url))
  assert.equal(service.requests.length, before)
  assert.equal((await save('https://youtu.be/sample')).status, 201)
  assert.equal(service.requests.length, before)
})

test('没有 Rin 仍可确认成稿、导出已有平台版本、回填发布链接，远程发布入口不能修改状态', async t => {
  const folder = '内容库/文章/书单'
  const path = folder + '/index.md'
  const calls = []
  const beer = await startBeer(t, {
    vault: {
      [path]: '---\n状态: 成稿\n---\n# 书单\n',
      [folder + '/知乎.md']: '# 书单\n\n书目',
    },
    fetch: async url => { calls.push(url); throw new Error('离线') },
  })
  assert.equal((await beer.api('POST', '/publish/confirm', { path })).status, 503)
  const article = (await beer.api('GET', '/publish')).body.articles[0]
  assert.equal(article.status, '成稿')
  assert.equal((await beer.api('POST', '/publish/approve', { path, baseVersion: 'stale' })).status, 409)
  const confirmed = await beer.api('POST', '/publish/approve', { path, baseVersion: article.version })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.body.status, '已确认')
  const platform = '知乎'
  assert.match((await beer.api('POST', '/publish/package', { path, platform })).body.text, /书目/)
  const record = await beer.api('POST', '/publish/record', { path, platform, url: 'https://example.org/link' })
  assert.equal(record.body.status, '已发布')
  assert.deepEqual(calls, [])
})

test('升级后忽略旧地址、自动取回和凭据，旧接口无法再提交或获取资料', async t => {
  const calls = []
  const base = 'http://retired.invalid'
  const beer = await startBeer(t, {
    config: { homeApiBase: base, webCapture: true },
    fetch: async url => { calls.push(url); throw Error('不应联网') },
    secrets: { get: async key => { calls.push(key); return 'old-key' } },
  })
  await beer.context.state.set('services', { home: { base, enabled: true, ready: true },
    vaults: { [beer.vault]: { autoSyncRecordings: base } } })
  const { api } = await beer.restart()
  const settings = (await api('GET', '/settings')).body
  assert.doesNotMatch(JSON.stringify(settings), /retired\.invalid|homeApiBase|autoSyncRecordings|home-api-key/)
  for (const path of ['/settings/services/home', '/settings/services/autoSyncRecordings', '/settings/secrets/home-api-key']) {
    assert.equal((await api('PUT', path, { base, enabled: true, value: 'old' })).status, 404, path)
  }
  for (const path of ['/machines', '/recordings', '/recordings/a/audio', '/link-batches', '/home/recordings']) {
    assert.equal((await api('GET', path)).status, 404, path)
  }
  for (const path of ['/recordings', '/recordings/sync', '/recordings/a/retry', '/unknown/regenerate', '/panel/link-batch']) {
    assert.equal((await api('POST', path, {})).status, 404, path)
  }
  assert.equal((await api('GET', '/home?ensure=1')).status, 200)
  const saved = await api('POST', '/materials/import/url', { url: 'https://youtu.be/a' })
  assert.equal(saved.body.entry.type, '链接')
  assert.deepEqual(calls, [])
})
