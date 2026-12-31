import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const code = await readFile(new URL('../client/beer-client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

test('活动面板启动即读，按目录时间刷新，隐藏后暂停，恢复与手动立即复核，卸载丢弃晚到的响应', async () => {
  let factory, timer, delay
  const document = new EventTarget()
  const window = new EventTarget()
  window.__ModuleLoader__ = { load: module => { factory = module.factory } }
  vm.runInNewContext(code, { window, document,
    setTimeout(fn, ms) { timer = fn; delay = ms },
    clearTimeout() { timer = undefined },
  })
  const seen = []
  const late = Promise.withResolvers()
  let calls = 0
  const watcher = factory.watchCatalog(async () => {
    calls++
    return calls === 6 ? late.promise : { state: 'current', refreshAfter: 42 }
  }, value => seen.push(value.state))
  await tick()
  assert.equal(calls, 1)
  assert.equal(delay, 42000)
  await timer()
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(timer, undefined)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  await tick()
  window.dispatchEvent(new Event('online'))
  await tick()
  await watcher.refresh()
  assert.equal(calls, 5)
  window.dispatchEvent(new Event('focus'))
  watcher.stop()
  late.resolve({ state: 'unauthorized' })
  await tick()
  window.dispatchEvent(new Event('focus'))
  assert.equal(timer, undefined)
  assert.equal(calls, 6)
  assert.equal(seen.length, 5)
})

test('首页和任务中心区分停用、离线、无权和不兼容，不把远端文案变成操作', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const status = factory.catalogStatus
  assert.equal(status({ state: 'unset' }), '')
  assert.match(status({ state: 'unknown' }), /未知/)
  assert.match(status({ state: 'invalid' }), /无效/)
  assert.doesNotMatch(status({ state: 'invalid' }), /录音转写/)
  const previous = status({ state: 'invalid', transcription: { state: 'invalid', title: 'hostile' } })
  assert.match(previous, /录音转写.*目录无效/)
  assert.doesNotMatch(previous, /hostile|可用/)
  assert.match(status({ state: 'unauthorized' }), /授权/)
  const label = (state, reason) => status({ state: 'current', transcription: { state, reason } })
  assert.match(label('unavailable', 'paused'), /暂停/)
  assert.match(label('unsupported'), /升级/)
  assert.match(label('unauthorized'), /请核对语音服务/)
  assert.match(label('ready'), /可用/)
  assert.doesNotMatch(label('unavailable', 'hostile'), /hostile/)
})

test('托管任务只展示本地状态，提示可选字幕缺失和处理设备暂时连不上', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const status = factory.transcriptionStatus
  assert.match(status({ status: 'queued' }), /排队/)
  assert.match(status({ status: 'succeeded', missingSubtitles: true }), /缺少字幕/)
  assert.equal(status({ status: 'submission_unknown' }), '正在确认提交')
  assert.match(status({ status: 'waiting', reason: 'node_unverified' }), /处理设备暂时连不上，恢复后自动继续/)
  assert.doesNotMatch(status({ status: 'hostile', reason: 'hostile' }), /hostile/)
})

test('首页与任务中心共用交付状态，确认丢失优先于服务端已确认，不把异地已领显示为本地已入库', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const status = factory.managedTaskStatus
  const row = { status: 'succeeded', target: 'work', delivery: 'acknowledged' }
  assert.match(status({ status: 'running', target: 'work', id: 'local' }), /转写中/)
  assert.match(status(row), /已存进其他资料库/)
  assert.match(status({ ...row, delivery: 'pending' }), /等待存入/)
  assert.match(status({ ...row, local: { status: 'pending_ack' } }), /已入库/)
  assert.match(status({ ...row, local: { status: 'acknowledged', missing: ['subtitles.srt'] } }), /已入库.*缺少字幕/)
})

test('只授权会议时可见，摘要按版本和阶段显示，手改对照标出差异行', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const catalog = { state: 'current', transcription: { state: 'unauthorized' }, minutes: { state: 'ready' } }
  assert.match(factory.catalogStatus(catalog), /会议纪要可用/)
  const run = { id: 'meeting', operation: 'meeting.minutes', step: 'summary', attempt: 2, status: 'failed' }
  assert.match(factory.managedTaskStatus(run), /会议纪要.*摘要失败/)
  assert.match(factory.managedTaskStatus({ ...run, status: 'running' }), /生成摘要/)
  assert.doesNotMatch(factory.managedTaskStatus({ ...run, status: 'waiting' }), /转写失败/)
  assert.equal(factory.summaryDiff('标题\n原版\n结尾', '标题\n手改\n结尾'), '第 2 行起\n- 原版\n+ 手改')
  assert.equal(factory.summaryDiff('相同', '相同'), '')
})

test('长纪要的差异在预览范围外时，不把相同开头判为整份一致', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  assert.match(factory.summaryDiff('开头', '开头', true), /预览.*完整/)
  assert.equal(factory.summaryDiff('开头', '开头', false), '')
})

test('改过摘要的会议纪要说明已保留用户的版本', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const status = factory.managedTaskStatus({ delivery: 'pending', local: { operation: 'meeting.minutes', status: 'conflict' } })
  assert.match(status, /会议纪要.*已入库，你改过摘要，已保留你的版本/)
})

test('短文任务区分失败和处理中，不使用节点提供的文案', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const run = { operation: 'research.essay', id: 'id', title: '<img src=x>', status: 'failed', step: 'essay' }
  assert.match(factory.managedTaskStatus(run), /研究短文.*失败/)
  assert.doesNotMatch(factory.managedTaskStatus(run), /录音|转写|<img/)
  assert.match(factory.managedTaskStatus({ ...run, status: 'waiting' }), /处理中/)
  assert.match(factory.managedTaskStatus({ delivery: 'acknowledged', local: { operation: run.operation } }), /研究短文/)
})

test('短文、引用和网址只做文本展示，不执行 HTML、加载图片或跳转', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const texts = []
  const createElement = (tag, props, ...children) => {
    assert.ok(['div', 'button', 'h3', 'pre', 'p', 'b'].includes(tag))
    for (const key of Object.keys(props ?? {})) assert.ok(['className', 'key', 'style'].includes(key) || (key === 'onClick' && tag === 'button'))
    texts.push(...children.filter(value => typeof value === 'string'))
  }
  const title = '<img src=x onerror=alert(1)>'
  const text = '[1] <script>alert(2)</script> ![](https://example.org/pixel)'
  factory.essayPreview(createElement, { title, text, references: [
    { n: 1, title: '<a href="javascript:x">', url: 'https://example.org/', accessed_at: '2026-01-01' },
  ] }, () => {})
  assert.ok(texts.includes(title) && texts.includes(text) && texts.some(value => value.includes('https://example.org/')))
})

test('首页同时列出获准的录音、纪要、图文、混合链接和短文，撤权仅移除对应操作', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const ready = { state: 'ready' }
  const catalog = { state: 'current', transcription: ready, minutes: ready, article: ready, mixed: ready, essay: ready }
  assert.match(factory.catalogStatus(catalog), /录音转写.*会议纪要.*保存图文.*整理链接.*研究短文.*可用/)
  const remaining = factory.catalogStatus({ ...catalog, article: { state: 'unauthorized' } })
  assert.doesNotMatch(remaining, /保存图文/)
  assert.match(remaining, /整理链接.*研究短文/)
})

test('任务列表的一句话状态区分处理中、等用户、出错和完成，摘要失败不算完成', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const state = (row, automatic) => {
    const { tone, text, note } = factory.taskState({ id: 'a', status: 'succeeded', target: 'work', ...row }, automatic)
    return [tone, text, note].join('|')
  }
  const local = { status: 'acknowledged' }
  assert.equal(state({ status: 'running' }), 'run|转写中|')
  assert.equal(state({ status: 'submission_unknown' }), 'run|正在确认提交|')
  assert.equal(state({ status: 'failed', operation: 'video.transcribe', reason: 'no_audio' }), 'bad|转写失败|视频没有声音')
  assert.equal(state({ delivery: 'pending' }), 'todo|等你存入|')
  assert.equal(state({ status: 'queued', delivery: 'pending' }), 'todo|等你存入|')
  assert.equal(state({ delivery: 'pending' }, 'work'), 'run|正在存入|')
  assert.equal(state({ delivery: 'pending' }, 'other'), 'todo|等你存入|')
  assert.equal(state({ delivery: 'acknowledged' }), '|已存进其他资料库|')
  assert.equal(state({ delivery: 'pending', problem: '素材里已有同名内容' }), 'bad|没有入库|素材里已有同名内容')
  assert.equal(state({ status: 'waiting', reason: 'node_unverified' }), 'run|处理中|处理设备暂时连不上，恢复后自动继续')
  assert.equal(state({ local: { status: 'conflict' } }), 'ok|已入库|')
  assert.equal(state({ local: { status: 'pending_ack' } }), 'ok|已入库|')
  assert.equal(state({ local }), 'ok|已入库|')
  assert.equal(state({ local, summary: { status: 'wanted' } }), 'run|正在生成摘要|')
  assert.equal(state({ local, summary: { status: 'succeeded' } }), 'run|正在生成摘要|')
  assert.equal(state({ local, summary: { status: 'succeeded', received: true } }), 'ok|已入库|')
  assert.equal(state({ local, summary: { status: 'failed', reason: 'summary_failed' } }), 'bad|摘要失败|摘要出错')
  assert.match(state({ local, summary: { status: 'held', held: 'destination_changed' } }), /^bad\|摘要失败\|/)
})

test('不能重试或一直处理中的任务可以重新提交，写明去向', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const { taskState, resubmission } = factory
  assert.equal(taskState({ id: 'a', status: 'cancelled' }).text, '已取消')
  const offer = (...uses) => ({ state: 'ready', targets: ['work'], uses })
  const catalog = { transcription: offer('语音'), minutes: offer('语音', '模型'), mixed: offer('站点', '媒体'),
    article: { ...offer('站点'), model: '视觉模型' }, video: offer('视频站', '媒体'), summary: offer('模型') }
  const uses = row => resubmission({ target: 'work', ...row }, catalog)?.join('、')
  const failed = { status: 'failed', retryable: false, runId: 'r', name: 'a.wav' }
  assert.equal(uses(failed), '语音')
  assert.equal(uses({ ...failed, summary: {} }), '语音、模型')
  assert.equal(uses({ ...failed, operation: 'meeting.minutes' }), '语音、模型')
  assert.equal(uses({ ...failed, retryable: true }), undefined)
  assert.equal(uses({ ...failed, reason: 'read_interrupted' }), '语音')
  assert.equal(uses({ ...failed, target: 'other' }), undefined)
  assert.equal(uses({ status: 'rejected', name: 'a.wav' }), undefined)
  assert.equal(uses({ status: 'rejected', url: 'u', operation: 'link.organize' }), '站点、媒体')
  assert.equal(uses({ status: 'cancelled', url: 'u', operation: 'article.save', readImages: true }), '站点、视觉模型')
  assert.equal(uses({ status: 'failed', url: 'u', operation: 'video.transcribe' }), '视频站、媒体')
  assert.equal(uses({ status: 'waiting', url: 'u', operation: 'video.transcribe' }), '视频站、媒体')
  assert.equal(uses({ status: 'running', url: 'u', operation: 'video.transcribe' }), undefined)
})

test('素材按来源找到播放入口：托管录音、旧录音、视频原链接，正文里的同名文字不算', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const media = (head, body = '') => JSON.stringify(factory.mediaOf('---\n' + head + '\n---\n' + body))
  const run = 'a'.repeat(32)
  assert.equal(media('类型: 录音\n运行编号: ' + run), JSON.stringify({ audio: '/managed/originals/' + run }))
  assert.equal(media('类型: 会议\n录音编号: old_1'), JSON.stringify({ audio: '/managed/history/old_1/audio' }))
  assert.equal(media('类型: 视频\n来源: "https://example.com/v?p=1"\n运行编号: ' + run), JSON.stringify({ video: 'https://example.com/v?p=1' }))
  assert.equal(media('类型: 视频\n来源: https://example.com/v'), JSON.stringify({ video: 'https://example.com/v' }))
  assert.equal(media('类型: 视频\n来源: "javascript:alert(1)"'), undefined)
  assert.equal(media('类型: 图文\n运行编号: ' + run), undefined)
  assert.equal(media('类型: 文字', '类型: 录音\n运行编号: ' + run), undefined)
})

test('未知之境的进度给出对应操作，写好后不留按钮，被改过时说明去处', () => {
  let factory
  vm.runInNewContext(code, { window: { __ModuleLoader__: { load: module => { factory = module.factory } } } })
  const state = run => {
    const { tone, text, actions } = factory.unknownRunState(run)
    return [tone, text, ...actions].join('|')
  }
  assert.equal(factory.unknownRunState(undefined), undefined)
  assert.equal(state({ status: 'queued' }), 'run|排队中|cancel')
  assert.equal(state({ status: 'running' }), 'run|正在撰写|cancel')
  assert.equal(state({ status: 'succeeded' }), 'run|写好了，正在存入')
  assert.equal(state({ status: 'succeeded', received: '内容库/未知之境/2026-02-01.md' }), 'ok|已写好')
  assert.match(state({ status: 'succeeded', received: '内容库/素材/a/index.md' }), /^todo\|.*存进了素材\|again$/)
  assert.match(state({ status: 'failed', retryable: true, reason: 'essay_failed' }), /^bad\|写作失败.*\|retry$/)
  assert.match(state({ status: 'failed', retryable: false, reason: 'essay_failed' }), /\|again$/)
  assert.equal(state({ status: 'submission_unknown' }), 'run|正在确认提交')
  assert.equal(state({ status: 'cancelled' }), '|已取消|again')
})
