import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBeer, startFake, deadUrl, listFiles } from './helpers/beer.js'
import { findRemoteImages, isPrivateAddress, ownImageHosts } from '../src/modules/remote-images.js'
import { feedIdOf, lastRinTarget, parseRinRecords } from '../src/modules/publish.js'

const ARTICLES = '内容库/文章'
const ARTICLE = ARTICLES + '/2026-11-06-发布测试'
const INDEX = ARTICLE + '/index.md'
const RECORD = ARTICLE + '/发布记录.md'
const MAIN = `---
标题: 发布测试
状态: 成稿
日期: 2026-11-06
摘要: 一句话摘要
---

# 发布测试

第一段正文。

![封面](images/封面.png)

再看 ./images/副图.png。
`
const IMAGES = {
  [ARTICLE + '/images/封面.png']: 'PNG-封面',
  [ARTICLE + '/images/副图.png']: 'PNG-副图',
}

/** library 的版本格式：sha256-<十六进制>。 */
function versionOf(text) {
  return 'sha256-' + createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
}

/** 造一个平台版本文件：正文原样写在 frontmatter 后面。 */
function versionFile(platform, body, generatedBody = body) {
  return `---
平台: ${platform}
主稿版本: sha256-main
生成时间: 2026-11-05T10:00:00.000Z
生成内容版本: ${versionOf(generatedBody)}
---

${body}`
}

/** 造一篇文章（默认成稿，正文是主稿正文）。 */
function articleFile(title, status, body = `# ${title}\n\n第一行\n第二行\n`) {
  return `---
标题: ${title}
状态: ${status}
日期: 2026-11-05
---

${body}`
}

/** 固定「现在」为本地时间 2026-11-06 18:30，发布记录和 状态时间 按这个时间写。 */
const fixedNow = () => new Date(2026, 10, 6, 18, 30, 0)

/** 改状态后的主稿：状态行和 状态时间 一起更新（没有 状态时间 时插在状态行后面）。 */
function withStatus(content, status) {
  return content.replace(/^状态: .*$/m, `状态: ${status}\n状态时间: ${fixedNow().toISOString()}`)
}

const vaultFiles = async beer => (await listFiles(beer.vault)).map(p => p.replaceAll('\\', '/'))

/** 钥匙串里的 Rin 账号密码（假的）。 */
const RIN_CREDENTIALS = { 'rin-admin-username': 'admin', 'rin-admin-password': 'pw' }

/** 造一个只带 exp 的 JWT（签名是假的，Beer 不校验签名）。 */
function fakeJwt(expiresAt, id = 'x') {
  const part = obj => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ id, exp: Math.floor(expiresAt.getTime() / 1000) })}.sig`
}

/**
 * 假 Rin 博客：默认 /api/auth/login 回令牌 rin-token，/api/feed 回 insertedId，
 * /api/storage 按 multipart 里的 key 回一个 url。
 * login / feed / storage 可以换成自定义处理函数，用来模拟 401、429、500、坏回包。
 */
async function startFakeRin(t, { login, feed, storage, routes = {} } = {}) {
  return startFake(t, {
    ...routes,
    'POST /api/auth/login': login ?? (() => ({ success: true, token: 'rin-token' })),
    'POST /api/feed': feed ?? (() => ({ insertedId: 'feed-123' })),
    'POST /api/storage': storage ?? ((_req, raw) => {
      const key = /name="key"\r?\n\r?\n([^\r\n]*)/.exec(raw)?.[1] ?? 'unknown'
      return { url: `https://rin.test/r2/${key}` }
    }),
  })
}

const newBeer = (t, rin, more = {}) => startBeer(t, {
  vault: { [INDEX]: MAIN, ...IMAGES },
  config: { rinApiBase: rin.url },
  secrets: RIN_CREDENTIALS,
  now: fixedNow,
  ...more,
})

const feedRequests = rin => rin.requests.filter(r => r.method === 'POST' && r.path === '/api/feed')
const storageRequests = rin => rin.requests.filter(r => r.method === 'POST' && r.path === '/api/storage')
const loginRequests = rin => rin.requests.filter(r => r.method === 'POST' && r.path === '/api/auth/login')

test('发布列表：只列成稿和已确认，主稿与平台版本逐行对照，标出用户改过的地方', async t => {
  const body = '# 成稿文章\n\n第一行\n第二行\n'
  const zhihuBody = '# 成稿文章\n\n第一行\n第二行（知乎改）\n'
  const xhsGenerated = '# 成稿文章\n\n第一行\n第二行\n'
  const xhsBody = xhsGenerated + '\n用户自己补的一句。\n'
  const DRAFT = ARTICLES + '/2026-11-05-草稿/index.md'
  const CONFIRMED = ARTICLES + '/2026-11-05-已确认/index.md'
  const PUBLISHED = ARTICLES + '/2026-11-05-已发布/index.md'
  const beer = await startBeer(t, {
    vault: {
      [DRAFT]: articleFile('草稿', '草稿'),
      [CONFIRMED]: articleFile('已确认', '已确认'),
      [PUBLISHED]: articleFile('已发布', '已发布'),
      [ARTICLES + '/2026-11-05-成稿/index.md']: articleFile('成稿文章', '成稿', body),
      [ARTICLES + '/2026-11-05-成稿/知乎.md']: versionFile('知乎', zhihuBody),
      [ARTICLES + '/2026-11-05-成稿/小红书.md']: versionFile('小红书', xhsBody, xhsGenerated),
    },
  })

  const res = await beer.api('GET', '/publish')

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.articles.map(a => [a.path, a.title, a.status]).sort(), [
    [CONFIRMED, '已确认', '已确认'],
    [ARTICLES + '/2026-11-05-成稿/index.md', '成稿文章', '成稿'],
  ])
  const draft = res.body.articles.find(a => a.status === '成稿')
  assert.equal(draft.main, body)
  assert.deepEqual(draft.versions.map(v => [v.platform, v.userEdited]), [
    ['知乎', false],
    ['小红书', true],
  ])
  assert.equal(draft.versions[0].content, zhihuBody)
  assert.deepEqual(draft.versions[0].diff, [
    { type: 'same', text: '# 成稿文章' },
    { type: 'same', text: '' },
    { type: 'same', text: '第一行' },
    { type: 'removed', text: '第二行' },
    { type: 'added', text: '第二行（知乎改）' },
  ])
  assert.deepEqual(draft.versions[1].diff.slice(-2), [
    { type: 'added', text: '' },
    { type: 'added', text: '用户自己补的一句。' },
  ])
  assert.deepEqual(res.body.articles.find(a => a.status === '已确认').versions, [])

  // 已发布默认不列；includePublished=1 时补上并排在最后，给补记录、重看发布包用。
  const all = await beer.api('GET', '/publish?includePublished=1')
  assert.equal(all.status, 200)
  assert.deepEqual(all.body.articles.map(a => [a.path, a.status]), [
    [ARTICLES + '/2026-11-05-成稿/index.md', '成稿'],
    [CONFIRMED, '已确认'],
    [PUBLISHED, '已发布'],
  ])
})

test('确认发布：成稿 → 已确认 → 已发布，先传图片再替换正文里的地址，写发布记录，主稿只改状态和状态时间两行', async t => {
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin)

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200)
  assert.equal(res.body.path, INDEX)
  assert.equal(res.body.status, '已发布')
  assert.equal(res.body.feedId, 'feed-123')
  assert.equal(res.body.link, null)
  assert.deepEqual(res.body.images.map(i => [i.name, i.url]).sort(), [
    ['副图.png', 'https://rin.test/r2/副图.png'],
    ['封面.png', 'https://rin.test/r2/封面.png'],
  ].sort())

  // 主稿除状态和状态时间两行外逐字节不变。
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(MAIN, '已发布'))
  // 发布记录一行，时间是本地时间。
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), '- 2026-11-06 18:30 Rin 博客 feed-123\n')

  // 图片逐张上传：multipart 的 file / key 字段，带管理员令牌；上传发生在提交 feed 之前。
  const uploads = storageRequests(rin)
  assert.equal(uploads.length, 2)
  const raws = uploads.map(r => r.raw.toString('utf8'))
  assert.ok(raws.some(r => r.includes('name="file"; filename="封面.png"') && r.includes('PNG-封面')))
  assert.ok(raws.some(r => r.includes('name="file"; filename="副图.png"') && r.includes('PNG-副图')))
  for (const upload of uploads) {
    assert.equal(upload.headers.authorization, 'Bearer rin-token')
    assert.match(upload.headers['content-type'], /^multipart\/form-data; boundary=/)
    assert.match(upload.raw.toString('utf8'), /name="key"\r\n\r\n[^\r\n]+\.png\r\n/)
  }
  const order = rin.requests.map(r => r.path)
  assert.ok(order.lastIndexOf('/api/storage') < order.indexOf('/api/feed'), '图片上传要排在 feed 之前')

  // feed 请求：头、必填字段、正文里的图片地址都已替换。
  const feeds = feedRequests(rin)
  assert.equal(feeds.length, 1)
  assert.equal(feeds[0].headers.authorization, 'Bearer rin-token')
  assert.match(feeds[0].headers['content-type'], /application\/json/)
  assert.deepEqual(feeds[0].body, {
    title: '发布测试',
    content: [
      '# 发布测试',
      '',
      '第一段正文。',
      '',
      '![封面](https://rin.test/r2/封面.png)',
      '',
      '再看 https://rin.test/r2/副图.png。',
      '',
    ].join('\n'),
    summary: '一句话摘要',
    draft: false,
    listed: true,
    tags: [],
  })
})

test('发布失败：Rin 一直 401、连不上、坏回包、上传失败、没有账号密码、登录失败都报明确错误，状态停在已确认，不写发布记录', async t => {
  const confirmedMain = withStatus(MAIN, '已确认')
  const cases = []
  const anywhere = await startFake(t, {})

  const denied = await startFakeRin(t, { feed: () => ({ status: 401, body: { error: 'bad token' } }) })
  cases.push({ name: '401', beer: await newBeer(t, denied), status: 502, code: 'rin_unauthorized', message: /令牌/ })

  const badFeed = await startFakeRin(t, { feed: () => ({}) })
  cases.push({ name: '坏回包', beer: await newBeer(t, badFeed), status: 502, code: 'rin_bad_response', message: /编号/ })

  const badStorage = await startFakeRin(t, { storage: () => ({ status: 500, body: {} }) })
  cases.push({ name: '上传失败', beer: await newBeer(t, badStorage), status: 502, code: 'rin_upstream_error', message: /上传|返回 500/ })

  const noIdStorage = await startFakeRin(t, { storage: () => ({}) })
  cases.push({ name: '上传坏回包', beer: await newBeer(t, noIdStorage), status: 502, code: 'rin_bad_response', message: /地址/ })

  const dead = await startBeer(t, {
    vault: { [INDEX]: MAIN, ...IMAGES },
    config: { rinApiBase: await deadUrl(t) },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
  })
  cases.push({ name: '连不上', beer: dead, status: 502, code: 'rin_unreachable', message: /连不上/ })

  const noCredentials = await startBeer(t, {
    vault: { [INDEX]: MAIN, ...IMAGES },
    config: { rinApiBase: anywhere.url },
    secrets: { 'rin-admin-username': 'admin' },
    now: fixedNow,
  })
  cases.push({ name: '没有账号密码', beer: noCredentials, status: 503, code: 'rin_no_credentials', message: /账号密码/ })

  const wrongPassword = await startFakeRin(t, { login: () => ({ status: 403, body: { message: 'Invalid credentials' } }) })
  cases.push({ name: '账号密码不对', beer: await newBeer(t, wrongPassword), status: 502, code: 'rin_login_failed', message: /账号密码/ })

  const tooMany = await startFakeRin(t, { login: () => ({ status: 429, body: {} }) })
  cases.push({ name: '登录太频繁', beer: await newBeer(t, tooMany), status: 502, code: 'rin_login_rate_limited', message: /频繁/ })

  for (const c of cases) {
    const res = await c.beer.api('POST', '/publish/confirm', { path: INDEX })
    assert.equal(res.status, c.status, c.name)
    assert.equal(res.body.error.code, c.code, c.name)
    assert.match(res.body.error.message, c.message, c.name)
    // 失败时状态停在「已确认」，正文逐字不变，也没有发布记录。
    assert.equal(await readFile(join(c.beer.vault, INDEX), 'utf8'), confirmedMain, c.name)
    assert.ok(!(await vaultFiles(c.beer)).includes(RECORD), `${c.name} 时不能写发布记录`)
    const list = await c.beer.api('GET', '/publish')
    assert.deepEqual(list.body.articles.map(a => [a.path, a.status]), [[INDEX, '已确认']], c.name)
  }
  // 一直 401：重新登录一次、重发一次就停，不无限重试。
  assert.equal(loginRequests(denied).length, 2)
  assert.equal(feedRequests(denied).length, 2)
  assert.equal(feedRequests(badFeed).length, 1)
  // 登录没成功时一张图片都不上传。
  for (const rin of [wrongPassword, tooMany]) {
    assert.equal(storageRequests(rin).length, 0)
    assert.equal(feedRequests(rin).length, 0)
  }
  assert.equal(loginRequests(tooMany).length, 1, '登录被限流时不能马上再试')
  assert.equal(feedRequests(badStorage).length, 0)
  assert.equal(feedRequests(noIdStorage).length, 0)
})

test('重试发布：已确认的只重跑发布，成功后改已发布并写记录；不是已确认的不能重试', async t => {
  let calls = 0
  const rin = await startFakeRin(t, {
    feed: () => (++calls === 1 ? { status: 500, body: {} } : { insertedId: 'feed-retry' }),
  })
  const DRAFT = ARTICLES + '/2026-11-06-还没成稿/index.md'
  const beer = await newBeer(t, rin, {
    vault: { [INDEX]: MAIN, ...IMAGES, [DRAFT]: articleFile('还没成稿', '草稿') },
  })

  const first = await beer.api('POST', '/publish/confirm', { path: INDEX })
  assert.equal(first.status, 502)
  assert.equal(first.body.error.code, 'rin_upstream_error')
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8').catch(() => ''), '')

  const retry = await beer.api('POST', '/publish/retry', { path: INDEX })
  assert.equal(retry.status, 200)
  assert.equal(retry.body.status, '已发布')
  assert.equal(retry.body.feedId, 'feed-retry')
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(MAIN, '已发布'))
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), '- 2026-11-06 18:30 Rin 博客 feed-retry\n')
  assert.equal(feedRequests(rin).length, 2)

  // 已发布、没确认过的都不能走 retry，也不再发请求。
  const published = await beer.api('POST', '/publish/retry', { path: INDEX })
  assert.equal(published.status, 409)
  assert.equal(published.body.error.code, 'status_invalid')
  const draft = await beer.api('POST', '/publish/retry', { path: DRAFT })
  assert.equal(draft.status, 409)
  assert.equal(draft.body.error.code, 'status_invalid')
  assert.equal(feedRequests(rin).length, 2)
})

test('重复确认：已发布的文章不再发布，不写第二条记录；草稿不能确认', async t => {
  const rin = await startFakeRin(t)
  const DRAFT = ARTICLES + '/2026-11-06-草稿/index.md'
  const beer = await newBeer(t, rin, { vault: { [INDEX]: MAIN, ...IMAGES, [DRAFT]: articleFile('草稿', '草稿') } })

  assert.equal((await beer.api('POST', '/publish/confirm', { path: INDEX })).status, 200)
  const record = await readFile(join(beer.vault, RECORD), 'utf8')

  const again = await beer.api('POST', '/publish/confirm', { path: INDEX })
  assert.equal(again.status, 409)
  assert.equal(again.body.error.code, 'status_invalid')
  assert.equal(feedRequests(rin).length, 1, '重复 confirm 不能重复发布')
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), record)

  const draft = await beer.api('POST', '/publish/confirm', { path: DRAFT })
  assert.equal(draft.status, 409)
  assert.equal(draft.body.error.code, 'status_invalid')
  assert.equal(await readFile(join(beer.vault, DRAFT), 'utf8'), articleFile('草稿', '草稿'))
  assert.equal(feedRequests(rin).length, 1)
})

test('发布记录追加和可选摘要：已有记录原样保留，没有摘要就不发 summary；路径不对回 400', async t => {
  const NO_SUMMARY = ARTICLES + '/2026-11-06-无摘要/index.md'
  const NO_SUMMARY_MAIN = `---
标题: 无摘要
状态: 成稿
日期: 2026-11-06
---

# 无摘要

正文一段。
`
  const EXISTING = '- 2026-11-01 09:00 知乎 https://zhihu.com/p/1\n'
  const rin = await startFakeRin(t)
  const beer = await startBeer(t, {
    vault: {
      [INDEX]: MAIN,
      ...IMAGES,
      [NO_SUMMARY]: NO_SUMMARY_MAIN,
      [ARTICLE + '/' + '发布记录.md']: EXISTING,
    },
    config: { rinApiBase: rin.url },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
  })

  const bad = await beer.api('POST', '/publish/confirm', {})
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error.code, 'path_invalid')

  const first = await beer.api('POST', '/publish/confirm', { path: INDEX })
  assert.equal(first.status, 200)
  assert.equal(
    await readFile(join(beer.vault, RECORD), 'utf8'),
    EXISTING + '- 2026-11-06 18:30 Rin 博客 feed-123\n',
  )

  const second = await beer.api('POST', '/publish/confirm', { path: NO_SUMMARY })
  assert.equal(second.status, 200)
  const feeds = feedRequests(rin)
  assert.equal(feeds.length, 2)
  assert.equal(feeds[1].body.title, '无摘要')
  assert.ok(!('summary' in feeds[1].body), '没有摘要时不发 summary')
  assert.deepEqual(feeds[1].body.tags, [])
})

/** 把服务端的 fetch 包一层：只记下它想请求哪些地址，方便断言「只请求了假 Rin」。 */
function fetchSpy() {
  const calls = []
  const spy = (url, init) => {
    calls.push(String(url))
    return globalThis.fetch(url, init)
  }
  return { calls, spy }
}

const ZHIHU_BODY = '# 发布测试\n\n这是知乎版本。\n'
const XHS_BODY = '# 发布测试\n\n这是小红书版本。\n'

test('确认发布：Rin 成功后顺手准备知乎 / 小红书发布包，包里文字和图片正确，不向平台发任何请求', async t => {
  const external = fetchSpy()
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin, {
    vault: {
      [INDEX]: MAIN,
      ...IMAGES,
      [ARTICLE + '/知乎.md']: versionFile('知乎', ZHIHU_BODY),
      [ARTICLE + '/小红书.md']: versionFile('小红书', XHS_BODY),
    },
    fetch: external.spy,
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200)
  assert.equal(res.body.status, '已发布')
  assert.deepEqual(res.body.packages.map(p => p.platform).sort(), ['小红书', '知乎'].sort())
  const byPlatform = Object.fromEntries(res.body.packages.map(p => [p.platform, p]))
  assert.equal(byPlatform['知乎'].text, ZHIHU_BODY)
  assert.equal(byPlatform['小红书'].text, XHS_BODY)
  assert.equal(byPlatform['知乎'].publishUrl, 'https://zhuanlan.zhihu.com/write')
  assert.equal(byPlatform['小红书'].publishUrl, 'https://creator.xiaohongshu.com/publish/publish')

  // 每个包在 Beer 数据目录里，图片复制后内容和库里一致。
  for (const platform of ['知乎', '小红书']) {
    const pkg = byPlatform[platform]
    const expectedDir = join(beer.dataDir, 'publish-packages', `2026-11-06-发布测试-${platform}`)
    assert.equal(pkg.packageDir, expectedDir)
    assert.deepEqual(pkg.images.map(i => i.name).sort(), ['副图.png', '封面.png'].sort())
    assert.equal(await readFile(join(expectedDir, '封面.png'), 'utf8'), 'PNG-封面')
    assert.equal(await readFile(join(expectedDir, '副图.png'), 'utf8'), 'PNG-副图')
  }

  // 除了假 Rin，一个外部请求都没发：没有登录、没有向知乎 / 小红书提交。
  assert.ok(external.calls.length > 0)
  assert.ok(
    external.calls.every(url => url.startsWith(rin.url)),
    '只应请求假 Rin 博客：' + external.calls.join(', '),
  )
})

test('确认发布：没有平台版本文件的那个平台跳过，不建空的发布包目录', async t => {
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin, {
    vault: {
      [INDEX]: MAIN,
      ...IMAGES,
      [ARTICLE + '/知乎.md']: versionFile('知乎', ZHIHU_BODY),
    },
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200)
  assert.deepEqual(res.body.packages.map(p => p.platform), ['知乎'])
  assert.equal(res.body.packages[0].text, ZHIHU_BODY)
  const created = (await listFiles(join(beer.dataDir, 'publish-packages'))).map(p => p.replaceAll('\\', '/'))
  assert.deepEqual(created.sort(), [
    '2026-11-06-发布测试-知乎/副图.png',
    '2026-11-06-发布测试-知乎/封面.png',
  ])
})

test('自动登录：用钥匙串里的账号密码换令牌，令牌在内存里复用，不每次都登录', async t => {
  const SECOND = ARTICLES + '/2026-11-06-第二篇/index.md'
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin, { vault: { [INDEX]: MAIN, ...IMAGES, [SECOND]: articleFile('第二篇', '成稿') } })

  assert.equal((await beer.api('POST', '/publish/confirm', { path: INDEX })).status, 200)
  assert.equal((await beer.api('POST', '/publish/confirm', { path: SECOND })).status, 200)

  const logins = loginRequests(rin)
  assert.equal(logins.length, 1, '令牌没过期时第二次发布不再登录')
  assert.deepEqual(logins[0].body, { username: 'admin', password: 'pw' })
  assert.match(logins[0].headers['content-type'], /application\/json/)
  assert.equal(logins[0].headers.authorization, undefined)
  for (const r of [...feedRequests(rin), ...storageRequests(rin)]) assert.equal(r.headers.authorization, 'Bearer rin-token')
})

test('令牌快过期时提前重新登录', async t => {
  const SECOND = ARTICLES + '/2026-11-06-第二篇/index.md'
  let clock = fixedNow()
  let issued = 0
  const rin = await startFakeRin(t, {
    // Rin 签 24 小时的令牌；每次登录给一个新的。
    login: () => ({ success: true, token: fakeJwt(new Date(clock.getTime() + 24 * 3600_000), `t${++issued}`) }),
  })
  const beer = await newBeer(t, rin, {
    vault: { [INDEX]: MAIN, ...IMAGES, [SECOND]: articleFile('第二篇', '成稿') },
    now: () => clock,
  })

  assert.equal((await beer.api('POST', '/publish/confirm', { path: INDEX })).status, 200)
  assert.equal(loginRequests(rin).length, 1)
  // 23 小时 56 分后：离过期不到 5 分钟，先重新登录再发布。
  clock = new Date(clock.getTime() + (23 * 60 + 56) * 60_000)
  assert.equal((await beer.api('POST', '/publish/confirm', { path: SECOND })).status, 200)

  assert.equal(loginRequests(rin).length, 2)
  const [first, second] = feedRequests(rin)
  assert.notEqual(second.headers.authorization, first.headers.authorization)
})

test('令牌被拒时重新登录一次，用新令牌重发同一个请求，发布成功只建一篇文章', async t => {
  const tokens = ['old-token', 'new-token']
  const rin = await startFakeRin(t, {
    login: () => ({ success: true, token: tokens.shift() }),
    feed: req => (req.headers.authorization === 'Bearer old-token'
      ? { status: 401, body: { error: 'expired' } }
      : { insertedId: 'feed-relogin' }),
  })
  const beer = await newBeer(t, rin)

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200)
  assert.equal(res.body.status, '已发布')
  assert.equal(res.body.feedId, 'feed-relogin')
  assert.equal(loginRequests(rin).length, 2)
  assert.deepEqual(feedRequests(rin).map(r => r.headers.authorization), ['Bearer old-token', 'Bearer new-token'])
  assert.equal(storageRequests(rin).length, 2, '图片已经传好，重新登录后不再重传')
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), '- 2026-11-06 18:30 Rin 博客 feed-relogin\n')
})

test('设置弹层改了 Rin 密码：丢掉内存里的令牌，下一次发布用新密码重新登录', async t => {
  const SECOND = ARTICLES + '/2026-11-06-第二篇/index.md'
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin, {
    vault: { [INDEX]: MAIN, ...IMAGES, [SECOND]: articleFile('第二篇', '成稿') },
    secrets: { ...RIN_CREDENTIALS },
  })

  assert.equal((await beer.api('POST', '/publish/confirm', { path: INDEX })).status, 200)
  assert.equal((await beer.api('PUT', '/settings/secrets/rin-admin-password', { value: 'pw-new' })).status, 200)
  assert.equal((await beer.api('POST', '/publish/confirm', { path: SECOND })).status, 200)

  assert.deepEqual(loginRequests(rin).map(r => r.body), [
    { username: 'admin', password: 'pw' },
    { username: 'admin', password: 'pw-new' },
  ])
})

test('确认发布：Obsidian 的 ![[图片]] 嵌入在库里按文件名找到、上传，换成标准 Markdown 图片', async t => {
  const rin = await startFakeRin(t)
  const main = `---
标题: 嵌入测试
状态: 成稿
---

# 嵌入测试

![[Pasted image 20261114200959.png]]

带宽度 ![[images/封面.png|300]] 和说明 ![[sub/图 二.jpg|架构图]]

笔记嵌入不动：![[另一篇笔记]]
`
  const beer = await startBeer(t, {
    vault: {
      [INDEX]: main,
      [ARTICLE + '/images/封面.png']: 'PNG-封面',
      // Obsidian 粘贴默认存在库根（或附件文件夹），不在条目 images/ 里
      'Pasted image 20261114200959.png': 'PNG-粘贴',
      [ARTICLE + '/sub/图 二.jpg']: 'JPG-二',
    },
    config: { rinApiBase: rin.url },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  // images/ 里的封面只传一次；嵌入的两张各传一次，key 里的空格换成 -
  const raws = storageRequests(rin).map(r => r.raw.toString('utf8'))
  assert.equal(raws.length, 3)
  assert.ok(raws.some(r => r.includes('PNG-粘贴') && /name="key"\r\n\r\nPasted-image-20261114200959\.png\r\n/.test(r)))
  assert.ok(raws.some(r => r.includes('JPG-二') && /name="key"\r\n\r\n图-二\.jpg\r\n/.test(r)))
  assert.deepEqual(feedRequests(rin)[0].body.content, [
    '# 嵌入测试',
    '',
    '![](https://rin.test/r2/Pasted-image-20261114200959.png)',
    '',
    '带宽度 ![](https://rin.test/r2/封面.png) 和说明 ![架构图](https://rin.test/r2/图-二.jpg)',
    '',
    '笔记嵌入不动：![[另一篇笔记]]',
    '',
  ].join('\n'))
  // 主稿正文不动
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(main, '已发布'))
})

test('确认发布：![[图片]] 在库里找不到就不发布，报出缺哪张图，状态停在已确认', async t => {
  const rin = await startFakeRin(t)
  const main = `---
标题: 缺图
状态: 成稿
---

# 缺图

![[不存在.png]]
`
  const beer = await startBeer(t, {
    vault: { [INDEX]: main },
    config: { rinApiBase: rin.url },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 422)
  assert.equal(res.body.error.code, 'image_missing')
  assert.match(res.body.error.message, /不存在\.png/)
  assert.equal(feedRequests(rin).length, 0)
  assert.equal(storageRequests(rin).length, 0)
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(main, '已确认'))
})

// ---- 外链图片转存（#61） ----

const PNG = name => Buffer.concat([Buffer.from([0x89]), Buffer.from('PNG\r\n\x1a\n', 'latin1'), Buffer.from(name)])
const JPG = name => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(name)])
const sha16 = bytes => createHash('sha256').update(bytes).digest('hex').slice(0, 16)

/**
 * 假图床（防盗链）：带 Referer 就 403。外链主机名 cdn.example.com / other.example.org
 * 通过替换后的 fetch 转到这个本机服务；lookup 让这两个域名解析成公网地址，内网测试另给。
 */
async function startFakeCdn(t, routes = {}) {
  const serve = bytes => req => (req.headers.referer
    ? { status: 403, body: { error: 'hotlink' } }
    : { raw: bytes, contentType: 'image/png' })
  return startFake(t, {
    'GET /a.png': serve(PNG('A')),
    'GET /b.jpg': serve(JPG('B')),
    'GET /same-as-a.png': serve(PNG('A')),
    ...routes,
  })
}

function remoteOptions(cdn, addresses = { 'cdn.example.com': '93.184.216.34', 'other.example.org': '93.184.216.35' }) {
  return {
    fetch: (url, init) => {
      const href = String(url)
        .replace(/^https?:\/\/cdn\.example\.com/, cdn.url)
        .replace(/^https?:\/\/other\.example\.org/, cdn.url)
      return fetch(href, init)
    },
    lookup: async host => {
      if (!(host in addresses)) throw new Error('ENOTFOUND')
      return [{ address: addresses[host], family: 4 }]
    },
  }
}

function remoteMain(body) {
  return `---
标题: 外链图片
状态: 成稿
---

${body}`
}

async function remoteBeer(t, rin, cdn, body, more = {}) {
  return startBeer(t, {
    vault: { [INDEX]: remoteMain(body) },
    config: { rinApiBase: rin.url, ...more.config },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
    ...remoteOptions(cdn, more.addresses),
  })
}

test('确认发布：外链图片不带 Referer 下载、按内容哈希转存到图床，同一张图只传一次；代码里和自己图床上的不动', async t => {
  const rin = await startFakeRin(t)
  const cdn = await startFakeCdn(t)
  const body = [
    '# 外链图片',
    '',
    '![图一](https://cdn.example.com/a.png)',
    '',
    '再来一次 ![图一again](https://cdn.example.com/a.png "标题") 和 ![](<https://cdn.example.com/b.jpg>)',
    '',
    '换个地址但内容一样：![](https://other.example.org/same-as-a.png)',
    '',
    '行内代码 `![x](https://cdn.example.com/a.png)` 不动。',
    '',
    '```md',
    '![代码块](https://cdn.example.com/b.jpg)',
    '```',
    '',
    '自己图床的 ![已在](https://img.myblog.example/x.png) 和 ![配置的](https://pics.mine.test/y.png) 不动。',
    '',
  ].join('\n')
  // rinApiBase 在测试里是本机 IP，推不出上级域名；两个图床主机都用配置给。
  const beer = await remoteBeer(t, rin, cdn, body, { config: { rinImageHosts: ['img.myblog.example', 'pics.mine.test'] } })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  // 三个外链地址只有两张不同的图 → 只传两次
  const raws = storageRequests(rin).map(r => r.raw.toString('latin1'))
  assert.equal(raws.length, 2)
  const nameA = sha16(PNG('A')) + '.png'
  const nameB = sha16(JPG('B')) + '.jpg'
  assert.ok(raws.some(r => r.includes(`name="key"\r\n\r\n${nameA}\r\n`)))
  assert.ok(raws.some(r => r.includes(`name="key"\r\n\r\n${nameB}\r\n`)))
  // 下载时不带 Referer（带了假图床会回 403）
  assert.ok(cdn.requests.every(r => !r.headers.referer))
  assert.equal(cdn.requests.filter(r => r.path === '/a.png').length, 1)

  const content = feedRequests(rin)[0].body.content
  assert.equal(content, body
    .replace('![图一](https://cdn.example.com/a.png)', `![图一](https://rin.test/r2/${nameA})`)
    .replace('![图一again](https://cdn.example.com/a.png "标题")', `![图一again](https://rin.test/r2/${nameA})`)
    .replace('![](<https://cdn.example.com/b.jpg>)', `![](https://rin.test/r2/${nameB})`)
    .replace('![](https://other.example.org/same-as-a.png)', `![](https://rin.test/r2/${nameA})`))
  assert.match(content, /`!\[x\]\(https:\/\/cdn\.example\.com\/a\.png\)`/)
  assert.match(content, /```md\n!\[代码块\]\(https:\/\/cdn\.example\.com\/b\.jpg\)\n```/)
  assert.match(content, /!\[已在\]\(https:\/\/img\.myblog\.example\/x\.png\)/)
  assert.match(content, /!\[配置的\]\(https:\/\/pics\.mine\.test\/y\.png\)/)
  // 主稿正文不动
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(remoteMain(body), '已发布'))
})

test('确认发布：有一张外链图片下载失败就整篇不发，一张图都不传，不写记录，错误里列出是哪张', async t => {
  const rin = await startFakeRin(t)
  const cdn = await startFakeCdn(t, { 'GET /page.png': () => ({ raw: Buffer.from('<html>'), contentType: 'text/html' }) })
  const body = '# 外链图片\n\n![好](https://cdn.example.com/a.png)\n\n![坏](https://cdn.example.com/missing.png)\n\n![不是图](https://cdn.example.com/page.png)\n'
  const beer = await startBeer(t, {
    vault: { [INDEX]: remoteMain(body), [ARTICLE + '/images/封面.png']: 'PNG-封面' },
    config: { rinApiBase: rin.url },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
    ...remoteOptions(cdn),
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 422)
  assert.equal(res.body.error.code, 'image_download_failed')
  assert.match(res.body.error.message, /missing\.png（返回 404）/)
  assert.match(res.body.error.message, /page\.png（不是 png/)
  assert.doesNotMatch(res.body.error.message, /a\.png/)
  assert.equal(storageRequests(rin).length, 0)
  assert.equal(feedRequests(rin).length, 0)
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), withStatus(remoteMain(body), '已确认'))
  assert.ok(!(await vaultFiles(beer)).includes(RECORD))
})

test('确认发布：外链指向本机 / 内网地址（直接写、解析出来、或重定向过去）都拒绝，不发请求过去', async t => {
  const rin = await startFakeRin(t)
  const cdn = await startFakeCdn(t, {
    'GET /redirect.png': () => ({ raw: Buffer.alloc(0), status: 302, headers: { location: 'http://127.0.0.1:9/secret.png' } }),
  })
  const body = [
    '![a](http://127.0.0.1:8787/x.png)',
    '![b](http://[::1]/x.png)',
    '![c](https://intranet.example.com/x.png)',
    '![d](https://tailnet.example.com/x.png)',
    '![e](https://cdn.example.com/redirect.png)',
    '![f](https://localhost/x.png)',
    '',
  ].join('\n')
  const beer = await remoteBeer(t, rin, cdn, body, {
    addresses: {
      'cdn.example.com': '93.184.216.34',
      'intranet.example.com': '192.168.1.10',
      'tailnet.example.com': '100.101.102.103',
      localhost: '127.0.0.1',
    },
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 422)
  assert.equal(res.body.error.code, 'image_download_failed')
  for (const url of ['127.0.0.1:8787/x.png', '[::1]/x.png', 'intranet.example.com', 'tailnet.example.com', 'redirect.png', 'localhost/x.png']) {
    assert.ok(res.body.error.message.includes(url), url)
  }
  assert.match(res.body.error.message, /内网/)
  // 只有那个公网地址真的被请求过一次（拿到重定向），重定向目标没被请求
  assert.deepEqual(cdn.requests.map(r => r.path), ['/redirect.png'])
  assert.equal(storageRequests(rin).length, 0)
  assert.equal(feedRequests(rin).length, 0)
})

test('确认发布：外链重定向到另一个公网地址时跟过去，转存最终的图片', async t => {
  const rin = await startFakeRin(t)
  const cdn = await startFakeCdn(t, {
    'GET /moved.png': () => ({ raw: Buffer.alloc(0), status: 301, headers: { location: 'https://other.example.org/a.png' } }),
  })
  const beer = await remoteBeer(t, rin, cdn, '![](https://cdn.example.com/moved.png)\n')

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(feedRequests(rin)[0].body.content, `![](https://rin.test/r2/${sha16(PNG('A'))}.png)\n`)
})

test('外链图片的纯函数：自己图床按 rinApiBase 的上级域名推断；内网地址判断', () => {
  assert.deepEqual(ownImageHosts({ rinApiBase: 'https://blog.myblog.example', rinImageHosts: ['pics.mine.test'] }),
    ['myblog.example', 'pics.mine.test'])
  assert.deepEqual(ownImageHosts({ rinApiBase: '' }), [])
  const found = findRemoteImages('![a](https://img.myblog.example/x.png) ![b](https://cdn.nlark.com/y.png)',
    ownImageHosts({ rinApiBase: 'https://blog.myblog.example' }))
  assert.deepEqual(found.map(image => image.alt), ['b'])
  // 没闭合的代码块到文末都算代码
  assert.deepEqual(findRemoteImages('```\n![a](https://cdn.nlark.com/y.png)\n'), [])

  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip)
  }
  for (const ip of ['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip)
})

// ---- 更新已发布的文章（#89） ----

const PUBLISHED_MAIN = MAIN.replace('状态: 成稿', '状态: 已发布')
const EDITED_MAIN = PUBLISHED_MAIN.replace('第一段正文。', '第一段正文，发布后改过。')
const PUBLISHED_RECORD = '- 2026-11-01 10:00 Rin 博客 18\n- 2026-11-02 09:00 知乎 https://zhuanlan.zhihu.com/p/1\n'

/** 假 Rin 的更新接口：成功时和真 Rin 一样回纯文本 Updated。 */
const updatedText = () => ({ raw: Buffer.from('Updated'), contentType: 'text/plain' })
const updateRequests = rin => rin.requests.filter(r => r.method === 'POST' && r.path.startsWith('/api/feed/'))

const publishedBeer = (t, rin, { main = EDITED_MAIN, record = PUBLISHED_RECORD, vault = {} } = {}) => newBeer(t, rin, {
  vault: { [INDEX]: main, ...IMAGES, ...(record === null ? {} : { [RECORD]: record }), ...vault },
})

/** 假 Rin 上的一篇文章：GET /api/feed/<id> 回创建时间（默认是 PUBLISHED_RECORD 里第一次发布后 20 秒）。 */
const feedOnBlog = (id, createdAt = new Date(2026, 10, 1, 10, 0, 20)) => ({
  [`GET /api/feed/${id}`]: () => ({ id, title: '博客上的标题', createdAt: createdAt.toISOString() }),
})
/** 博客上还在、能更新的 18 号。 */
const LIVE_18 = { ...feedOnBlog(18), 'POST /api/feed/18': updatedText }

test('更新到博客：用最新主稿覆盖博客上同一篇，带 listed，不新建文章，主稿不动，追加「Rin 博客更新」记录', async t => {
  const fake = await startFakeRin(t, { routes: LIVE_18 })
  const beer = await publishedBeer(t, fake)

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.status, '已发布')
  assert.equal(res.body.feedId, '18')
  assert.equal(res.body.republished, false)
  assert.equal(feedRequests(fake).length, 0, '更新不能新建文章')
  const [update] = updateRequests(fake)
  assert.equal(update.path, '/api/feed/18')
  assert.equal(update.headers.authorization, 'Bearer rin-token')
  assert.equal(update.body.title, '发布测试')
  assert.equal(update.body.summary, '一句话摘要')
  assert.equal(update.body.listed, true)
  assert.equal(update.body.draft, false)
  assert.ok(!('tags' in update.body), '不传 tags，保留博客上原来的标签')
  assert.ok(update.body.content.includes('第一段正文，发布后改过。'))
  assert.ok(update.body.content.includes('![封面](https://rin.test/r2/封面.png)'))
  assert.ok(update.body.content.includes('https://rin.test/r2/副图.png'))
  assert.equal(storageRequests(fake).length, 2)
  // 主稿逐字不变，状态仍是已发布
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), EDITED_MAIN)
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), PUBLISHED_RECORD + '- 2026-11-06 18:30 Rin 博客更新 18\n')
})

test('更新到博客：记录里是 /feed/<编号> 链接时取编号，按最后一条 Rin 记录为准，新记录写回链接', async t => {
  const fake = await startFakeRin(t, { routes: LIVE_18 })
  const record = '- 2026-10-31 10:00 Rin 博客 5\n- 2026-11-01 10:00 Rin 博客 https://blog.test/feed/18\n- 2026-11-03 10:00 Rin 博客更新 https://blog.test/feed/18\n'
  const beer = await publishedBeer(t, fake, { record })

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.deepEqual(updateRequests(fake).map(r => r.path), ['/api/feed/18'])
  assert.equal(res.body.link, 'https://blog.test/feed/18')
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'),
    record + '- 2026-11-06 18:30 Rin 博客更新 https://blog.test/feed/18\n')
})

test('更新到博客：博客上那篇已被删（Rin 回 404）时重新发布一篇，图片不重复上传，记录写新编号', async t => {
  // 没有 /api/feed/18 这条路由：假服务回 404，和 Rin 找不到文章时一样。
  const rin = await startFakeRin(t, { feed: () => ({ insertedId: 'feed-new' }) })
  const beer = await publishedBeer(t, rin)

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.republished, true)
  assert.equal(res.body.republishReason, 'deleted')
  assert.equal(res.body.previousFeedId, '18')
  assert.equal(res.body.feedId, 'feed-new')
  assert.equal(updateRequests(rin).length, 0, '已经确认不在了，不再发更新请求')
  assert.equal(feedRequests(rin).length, 1)
  const created = feedRequests(rin)[0].body
  assert.equal(created.listed, true)
  assert.deepEqual(created.tags, [], '重新发布和首次发布一样带 tags')
  assert.ok(created.content.includes('第一段正文，发布后改过。'))
  assert.equal(storageRequests(rin).length, 2, '图片只上传一次')
  assert.equal(await readFile(join(beer.vault, INDEX), 'utf8'), EDITED_MAIN)
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), PUBLISHED_RECORD + '- 2026-11-06 18:30 Rin 博客 feed-new\n')
})

test('更新到博客：编号已被后来发的别的文章复用时不覆盖它，按重新发布处理', async t => {
  // 真实情况：测试文章 14:41 发成 26 号后在博客上删掉，15:52 发的下一篇又拿到了 26 号。
  const rin = await startFakeRin(t, {
    feed: () => ({ insertedId: 27 }),
    routes: { ...feedOnBlog(18, new Date(2026, 10, 1, 11, 12, 0)), 'POST /api/feed/18': updatedText },
  })
  const beer = await publishedBeer(t, rin)

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.republishReason, 'reused')
  assert.equal(res.body.feedId, '27')
  assert.equal(updateRequests(rin).length, 0, '不能覆盖占了这个编号的别的文章')
  assert.equal(feedRequests(rin).length, 1)
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), PUBLISHED_RECORD + '- 2026-11-06 18:30 Rin 博客 27\n')
})

test('更新到博客：删掉重发又拿回同一个编号、或标题没变时，仍是这篇，照常覆盖更新', async t => {
  // 记录里 18 号发过两次：以最后一次（11:30）为准，博客上的创建时间 11:30:20 不算复用。
  const twice = await startFakeRin(t, { routes: { ...feedOnBlog(18, new Date(2026, 10, 1, 11, 30, 20)), 'POST /api/feed/18': updatedText } })
  const record = '- 2026-11-01 10:00 Rin 博客 18\n- 2026-11-01 11:30 Rin 博客 18\n- 2026-11-02 08:00 Rin 博客更新 18\n'
  const beer = await publishedBeer(t, twice, { record })
  const res = await beer.api('POST', '/publish/update', { path: INDEX })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.republished, false)
  assert.deepEqual(updateRequests(twice).map(r => r.path), ['/api/feed/18'])

  // 标题和这篇一样：哪怕记录时间对不上（比如手写记录记错了日子）也是这篇。
  const sameTitle = await startFakeRin(t, {
    routes: {
      'GET /api/feed/18': () => ({ id: 18, title: '发布测试', createdAt: new Date(2026, 10, 5).toISOString() }),
      'POST /api/feed/18': updatedText,
    },
  })
  const beer2 = await publishedBeer(t, sameTitle)
  const res2 = await beer2.api('POST', '/publish/update', { path: INDEX })
  assert.equal(res2.body.republished, false)
  assert.equal(feedRequests(sameTitle).length, 0)
})

test('更新到博客：手写的只有日期的记录也能解析，同一天创建的算还是这篇', async t => {
  const rin = await startFakeRin(t, { routes: { ...feedOnBlog(18, new Date(2026, 10, 1, 21, 0, 0)), 'POST /api/feed/18': updatedText } })
  const beer = await publishedBeer(t, rin, { record: '- 2026-11-01 Rin 博客 18\n' })

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(res.body.republished, false)
  assert.deepEqual(updateRequests(rin).map(r => r.path), ['/api/feed/18'])
  assert.equal(feedRequests(rin).length, 0)
})

test('更新到博客：没有 Rin 记录、不是已发布都不调 Rin；Rin 报错、缺图时博客和记录都不变', async t => {
  const rin = await startFakeRin(t)
  const noRecord = await publishedBeer(t, rin, { record: '- 2026-11-02 09:00 知乎 https://zhuanlan.zhihu.com/p/1\n' })
  const unknown = await noRecord.api('POST', '/publish/update', { path: INDEX })
  assert.equal(unknown.status, 409)
  assert.equal(unknown.body.error.code, 'rin_feed_unknown')
  const noFile = await publishedBeer(t, rin, { record: null })
  assert.equal((await noFile.api('POST', '/publish/update', { path: INDEX })).body.error.code, 'rin_feed_unknown')
  const final = await publishedBeer(t, rin, { main: MAIN })
  const notPublished = await final.api('POST', '/publish/update', { path: INDEX })
  assert.equal(notPublished.status, 409)
  assert.equal(notPublished.body.error.code, 'status_invalid')
  assert.equal(rin.requests.length, 0, '这几种情况一个请求都不发')

  for (const routes of [
    { ...feedOnBlog(18), 'POST /api/feed/18': () => ({ status: 500, body: {} }) }, // 更新时 500
    { 'GET /api/feed/18': () => ({ status: 500, body: {} }) }, // 核对时 500
  ]) {
    const broken = await startFakeRin(t, { routes })
    const failing = await publishedBeer(t, broken)
    const upstream = await failing.api('POST', '/publish/update', { path: INDEX })
    assert.equal(upstream.status, 502)
    assert.equal(upstream.body.error.code, 'rin_upstream_error')
    assert.equal(feedRequests(broken).length, 0, '500 不当成被删，不重新发布')
    assert.equal(await readFile(join(failing.vault, RECORD), 'utf8'), PUBLISHED_RECORD)
    assert.equal(await readFile(join(failing.vault, INDEX), 'utf8'), EDITED_MAIN)
  }

  const missing = await publishedBeer(t, rin, { main: EDITED_MAIN.replace('第一段正文', '![[不存在.png]] 第一段正文') })
  const noImage = await missing.api('POST', '/publish/update', { path: INDEX })
  assert.equal(noImage.status, 422)
  assert.equal(noImage.body.error.code, 'image_missing')
  assert.equal(storageRequests(rin).length, 0)
  assert.equal(updateRequests(rin).length, 0)
  assert.equal(await readFile(join(missing.vault, RECORD), 'utf8'), PUBLISHED_RECORD)
})

test('更新到博客的纯函数：从发布记录取最后一条 Rin 记录，链接里取 /feed/<数字>', () => {
  assert.equal(lastRinTarget(''), null)
  assert.equal(lastRinTarget('- 2026-11-01 10:00 知乎 https://z/p/1\n'), null)
  assert.equal(lastRinTarget('- 2026-11-01 10:00 Rin 博客 5\r\n- 2026-11-02 10:00 Rin 博客更新 7\r\n- 2026-11-03 10:00 知乎 x\n'), '7')
  // 手写记录在链接前写了说明（有没有空格都行），取行尾的链接
  assert.equal(lastRinTarget('- 2026-09-13 Rin 博客 https://b/feed/5\n- 2026-11-11 15:19 Rin 博客 更新（改写）https://b/feed/6\n'), 'https://b/feed/6')
  assert.equal(lastRinTarget('- 2026-09-13 Rin 博客 https://b/feed/5\n- 2026-11-11 15:19 Rin 博客 更新（按 四类问题 改写）https://b/feed/6\n'), 'https://b/feed/6')
  assert.deepEqual(parseRinRecords('- 2026-11-27 Rin 博客 25\n- 2026-11-27 15:52 Rin 博客 26\n'), [
    { at: new Date(2026, 10, 27), dateOnly: true, update: false, target: '25' },
    { at: new Date(2026, 10, 27, 15, 52), dateOnly: false, update: false, target: '26' },
  ])
  assert.equal(parseRinRecords('- 2026-11-27 16:00 Rin 博客更新 26\n')[0].update, true)
  assert.equal(feedIdOf('18'), '18')
  assert.equal(feedIdOf('feed-123'), 'feed-123')
  assert.equal(feedIdOf('https://blog.test/feed/18'), '18')
  assert.equal(feedIdOf('https://blog.test/feed/18/'), '18')
  assert.equal(feedIdOf('https://blog.test/feed/my-alias'), null)
  assert.equal(feedIdOf('https://blog.test/about'), null)
})

test('确认发布：代码块和行内代码里的 ![[图片]] 是讲语法，不找、不传、不报缺图，原样保留', async t => {
  // 真实案例：「Beer 测试修复报告」正文里写着 `![[图片.png]]`，更新时被当成缺图拦下。
  const rin = await startFakeRin(t)
  const main = `---
标题: 讲语法
状态: 成稿
---

# 讲语法

预览认 \`![[图片.png]]\`、\`![[images/封面.png|300]]\`。

\`\`\`
![[也不存在.png]]
![[images/封面.png|300]]
\`\`\`

真的嵌图：![[images/封面.png|300]]
`
  const beer = await startBeer(t, {
    vault: { [INDEX]: main, [ARTICLE + '/images/封面.png']: 'PNG-封面' },
    config: { rinApiBase: rin.url },
    secrets: RIN_CREDENTIALS,
    now: fixedNow,
  })

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(storageRequests(rin).length, 1)
  assert.equal(feedRequests(rin)[0].body.content, [
    '# 讲语法',
    '',
    '预览认 `![[图片.png]]`、`![[images/封面.png|300]]`。',
    '',
    '```',
    '![[也不存在.png]]',
    '![[images/封面.png|300]]',
    '```',
    '',
    '真的嵌图：![](https://rin.test/r2/封面.png)',
    '',
  ].join('\n'))
})

// ---- 只传用到的图、复用博客上已有的图、断线重试（#102） ----

const sha1 = text => createHash('sha1').update(Buffer.from(text)).digest('hex')
/** 假路由：收到请求后直接掐断连接，不回任何东西（模拟弱网下的 ECONNRESET / other side closed）。 */
const hangUp = req => {
  req.socket.destroy()
  return new Promise(() => {})
}

test('只上传正文引用的图片：images/ 里没被引用的图不传', async t => {
  const rin = await startFakeRin(t)
  const beer = await newBeer(t, rin, {
    vault: { [INDEX]: MAIN, ...IMAGES, [ARTICLE + '/images/没用上.png']: 'PNG-没用上', [ARTICLE + '/images/代码里.png']: 'PNG-代码' },
  })
  // 代码里提到的路径不算引用
  await writeFile(join(beer.vault, INDEX), MAIN + '\n`images/代码里.png`\n')

  const res = await beer.api('POST', '/publish/confirm', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  const raws = storageRequests(rin).map(r => r.raw.toString('utf8'))
  assert.equal(raws.length, 2)
  assert.ok(!raws.some(r => r.includes('没用上') || r.includes('代码里')))
  assert.deepEqual(res.body.images.map(i => i.name).sort(), ['副图.png', '封面.png'].sort())
})

test('更新到博客：博客上这篇里已有同样内容的图（按 SHA-1 认）就直接用原地址，不再上传', async t => {
  const coverUrl = `https://img.test/images/${sha1('PNG-封面')}.png`
  const rin = await startFakeRin(t, {
    routes: {
      'GET /api/feed/18': () => ({ id: 18, title: '发布测试', createdAt: new Date(2026, 10, 1, 10, 0, 20).toISOString(), content: `旧正文\n\n![封面](${coverUrl})\n` }),
      'POST /api/feed/18': updatedText,
    },
  })
  const beer = await publishedBeer(t, rin)

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  const raws = storageRequests(rin).map(r => r.raw.toString('utf8'))
  assert.equal(raws.length, 1, '只传博客上还没有的副图')
  assert.ok(raws[0].includes('PNG-副图'))
  const [update] = updateRequests(rin)
  assert.ok(update.body.content.includes(`![封面](${coverUrl})`))
  assert.ok(update.body.content.includes('https://rin.test/r2/副图.png'))
  // 读博客原文排在所有上传之前
  const order = rin.requests.map(r => r.method + ' ' + r.path)
  assert.ok(order.indexOf('GET /api/feed/18') < order.indexOf('POST /api/storage'))
})

test('更新到博客：上传图片中途断线一次会自动重发，这次更新照样成功', async t => {
  let calls = 0
  const rin = await startFakeRin(t, {
    routes: LIVE_18,
    storage: (req, raw) => {
      calls++
      if (calls === 1) return hangUp(req)
      const key = /name="key"\r?\n\r?\n([^\r\n]*)/.exec(raw)?.[1]
      return { url: `https://rin.test/r2/${key}` }
    },
  })
  const beer = await publishedBeer(t, rin)

  const res = await beer.api('POST', '/publish/update', { path: INDEX })

  assert.equal(res.status, 200, JSON.stringify(res.body))
  assert.equal(storageRequests(rin).length, 3, '两张图，其中一次断线重发')
  assert.equal(updateRequests(rin).length, 1)
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), PUBLISHED_RECORD + '- 2026-11-06 18:30 Rin 博客更新 18\n')
})

test('网络一直断：报错写明是哪张图、什么原因，几次后放弃；新建文章断线不重发，不会出现两篇', async t => {
  const brokenStorage = await startFakeRin(t, { routes: LIVE_18, storage: hangUp })
  const beer = await publishedBeer(t, brokenStorage)
  const res = await beer.api('POST', '/publish/update', { path: INDEX })
  assert.equal(res.status, 502)
  assert.equal(res.body.error.code, 'rin_unreachable')
  assert.match(res.body.error.message, /连不上 Rin 博客/)
  assert.match(res.body.error.message, /上传图片「(封面|副图)\.png」/)
  assert.match(res.body.error.message, /断开/)
  assert.equal(storageRequests(brokenStorage).length, 3, '同一张图试 3 次就停')
  assert.equal(updateRequests(brokenStorage).length, 0)
  assert.equal(await readFile(join(beer.vault, RECORD), 'utf8'), PUBLISHED_RECORD)

  const brokenFeed = await startFakeRin(t, { feed: hangUp })
  const fresh = await newBeer(t, brokenFeed)
  const created = await fresh.api('POST', '/publish/confirm', { path: INDEX })
  assert.equal(created.status, 502)
  assert.equal(created.body.error.code, 'rin_unreachable')
  assert.match(created.body.error.message, /新建文章/)
  assert.equal(feedRequests(brokenFeed).length, 1, '新建文章不能重发')
  assert.ok(!(await vaultFiles(fresh)).includes(RECORD))
})
