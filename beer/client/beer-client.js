// Beer 业务面板（官方 DSH 主面板 + 紧凑顶栏）。手写单文件，不需要构建；
// 只 require 宿主共享的 react。布局以 docs/layouts/v3.html 为准。
;(() => {
  // 各页上次读到的内容，只放内存。切页时先显示它，再到后台更新；换资料库就清空。
  // - 本机写入完成后，写入前读到的内容一律丢掉，写入期间发出的读取也会重读，不会把旧内容显示回来。
  // - 同一个地址同时只有一个请求，后来的等同一个结果，避免轮询堆积。
  function createPageStore() {
    const LIMIT = 60
    const data = new Map()
    const pending = new Map()
    let writes = 0
    let scope
    let generation = 0

    function clear() {
      generation++
      data.clear()
      pending.clear()
    }
    return {
      clear,
      get scope() { return scope },
      use(next) {
        if (next === scope) return
        scope = next
        clear()
      },
      peek: key => data.get(key),
      /** read 发请求；key 是存放的位置。 */
      get(path, read, key = path) {
        if (pending.has(path)) return pending.get(path)
        const born = generation
        const run = async () => {
          for (;;) {
            const before = writes
            const value = await read()
            if (born !== generation) return value
            if (before !== writes) continue
            data.delete(key)
            data.set(key, value)
            if (data.size > LIMIT) data.delete(data.keys().next().value)
            return value
          }
        }
        const task = run().finally(() => { if (pending.get(path) === task) pending.delete(path) })
        pending.set(path, task)
        return task
      },
      /** 一次写入完成（成功或失败都算，失败时可能已经写了一部分）。返回要重读的整页地址。 */
      wrote(path) {
        if (path.startsWith('/settings/managed/') || /^\/(panel|vault)\b/.test(path)) return []
        const schedule = path.startsWith('/schedule')
        writes++
        const dropped = []
        for (const key of [...data.keys()]) {
          if (schedule && !/^\/(home|schedule)\b/.test(key)) continue
          data.delete(key)
          if (!key.includes('?')) dropped.push(key)
        }
        return dropped
      },
    }
  }

  // 任务失败、被拒绝或没有开始的原因。
  const taskCauses = {
    no_speech: '没有识别到语音', video_unavailable: '视频已删除或不公开', login_required: '网站要求登录，请联系管理员更新登录状态',
    subtitles_unavailable: '这个视频没有可用的平台字幕', site_failed: '网站暂时出错，稍后可重试', site_restricted: '网站限制访问',
    download_failed: '下载失败，稍后可重试', node_tool_missing: '语音服务缺少下载工具，请联系管理员', no_audio: '视频没有声音',
    file_too_large: '文件过大', link_rejected: '这个链接无法处理', media_expired: '媒体地址过期', transcription_failed: '转写出错',
    summary_failed: '摘要出错', insufficient_storage: 'Home 存储空间不足，等待恢复', storage_unavailable: 'Home 存储暂不可用',
    read_interrupted: '处理设备连接中断，恢复后自动继续', probe_interrupted: '处理设备连接中断',
    result_invalid: '处理结果不能用，可以重试', destination_changed: '处理模型连续更换，可以重试', submission_unknown: '处理设备没有回应，可以重试',
    resolve_interrupted: '链接解析中断，可以重试', essay_failed: '写作出错', resolve_failed: '链接解析失败',
    UNSUPPORTED_LINK: '链接不支持', PLATFORM_UNAVAILABLE: 'Home 暂时处理不了这个平台', UNSUPPORTED_FORMAT: '文件格式不支持',
    TOO_LARGE: '文件过大', INVALID_MATERIAL: '材料不符合要求', PLAN_MISMATCH: 'Home 版本不匹配，请升级',
    summary_too_large: '内容太长', summary_empty: '没有可以总结的文字',
  }

  const offline = '处理设备暂时连不上，恢复后自动继续'
  function transcriptionStatus(run) {
    const labels = {
      archive_unavailable: 'NAS 归档失败', upload_unknown: '正在确认上传', uploaded: '正在提交', submission_unknown: '正在确认提交',
      queued: '排队中', running: '转写中', waiting: '处理中', succeeded: run.missingSubtitles ? '已完成，缺少字幕' : '已完成',
      rejected: '没有提交成功', unsent: '没有提交成功', expired: '没有提交成功', failed: '转写失败', cancelled: '已取消',
      wanted: '等原内容入库后开始', held: '没有开始',
    }
    if (run.step === 'summary') Object.assign(labels, { running: '正在生成摘要', failed: '摘要失败', queued: '摘要排队中' })
    if (run.operation === 'research.essay') Object.assign(labels, { running: '正在撰写', failed: '写作失败' })
    if (run.operation === 'video.transcribe') Object.assign(labels, { running: '正在转写视频' })
    const reasons = { ...taskCauses, approval_required: offline, node_unverified: offline }
    if (run.operation === 'article.save' || run.operation === 'link.organize') {
      const step = { resolve: '解析链接', collect: '采集正文', images: '保存原图', read_images: '读图',
        refresh: '刷新媒体地址', transcription: '转写视频' }[run.step]
      if (step) Object.assign(labels, { running: '正在' + step, failed: step + '失败' })
      Object.assign(labels, { skipped: '无需处理' })
      Object.assign(reasons, { images_unread: '有图片没识别出来', unsupported_kind: '此链接不是纯图文',
        collection_expired: '原图已过期，重试会重新采集', checking_source: '正在检查原图' })
    }
    const cause = run.reason ?? run.refusal ?? run.held
    const reason = run.status === 'cancelled' ? '' : Object.hasOwn(reasons, cause) ? ' · ' + reasons[cause] : ''
    return (Object.hasOwn(labels, run.status) ? labels[run.status] : '状态不明') + reason
  }

  function managedTaskStatus(row) {
    const status = row.id ? transcriptionStatus(row) : '原样收件或另行交付'
    const local = row.local?.status
    const receipt = local === 'conflict' ? '已入库，你改过摘要，已保留你的版本'
      : local === 'pending_ack' || local === 'acknowledged' ? '已入库'
      : row.delivery === 'acknowledged' ? '已存进其他资料库'
      : row.problem ? '没有入库，' + row.problem
      : row.delivery === 'pending' ? '等待存入' : ''
    const missing = row.local?.missing?.includes('subtitles.srt') && !row.missingSubtitles ? '缺少字幕' : ''
    const meeting = row.operation === 'meeting.minutes' || row.local?.operation === 'meeting.minutes'
    const essay = row.operation === 'research.essay' || row.local?.operation === 'research.essay'
    const article = row.operation === 'article.save' || row.local?.operation === 'article.save'
    const mixed = row.operation === 'link.organize' || row.local?.operation === 'link.organize'
    const video = row.operation === 'video.transcribe' || row.local?.operation === 'video.transcribe'
    const branches = []
    for (const [key, label] of [['article', '图文'], ['video', '视频']]) {
      const branch = row.branches?.[key]
      if (!mixed || !branch) continue
      const attempt = branch.attempt ? '第 ' + branch.attempt + ' 次' : ''
      branches.push([label, attempt, transcriptionStatus({ ...branch, operation: 'link.organize' })].filter(Boolean).join(' '))
    }
    const unread = row.local?.missing?.filter(name => name.startsWith('ocr-')).length
    return [essay && '研究短文 v1', meeting && '会议纪要 v1', article && '保存图文', mixed && '整理链接', video && '视频转写', status, ...branches, receipt, missing, unread && '读图缺 ' + unread + ' 张', row.target].filter(Boolean).join(' · ')
  }

  // 任务列表里的一句话状态：颜色、短文字和补充说明。完整状态在「⋯」里。
  function taskState(row, automatic) {
    const [text, ...rest] = transcriptionStatus(row).split(' · ')
    const state = (tone, label = text, note = rest.join(' · ')) => ({ tone, text: label, note })
    // 成果已经到了，只是还没查到任务的最终状态。
    if (['queued', 'running'].includes(row.status) && (row.delivery || row.local)) return taskState({ ...row, status: 'succeeded' }, automatic)
    if (['queued', 'running'].includes(row.status)) return state('run')
    if (row.status === 'cancelled') return state('')
    if (['waiting', 'submission_unknown', 'upload_unknown', 'uploaded'].includes(row.status)) return state('run')
    if (row.status !== 'succeeded') return state('bad')
    const local = row.local?.status
    if (local) {
      const { summary } = row
      if (!summary || summary.received || summary.status === 'cancelled') return state('ok', '已入库')
      if (summary.status === 'wanted') return state('run', '正在生成摘要', '')
      const next = taskState({ ...summary, step: 'summary', delivery: undefined, local: undefined }, automatic)
      if (next.tone === 'bad') return { ...next, text: '摘要失败', note: [next.text !== '摘要失败' && next.text, next.note].filter(Boolean).join(' · ') }
      return next.tone === 'ok' ? state('run', '正在生成摘要', '') : next
    }
    if (row.problem) return state('bad', '没有入库', row.problem)
    if (row.delivery === 'pending') return automatic === row.target ? state('run', '正在存入') : state('todo', '等你存入')
    if (row.delivery === 'acknowledged') return state('', '已存进其他资料库')
    return state('ok')
  }

  /** 今天这篇的进度，以及能做的操作。写回本页后不再显示。 */
  function unknownRunState(run) {
    if (!run) return
    const of = (tone, text, ...actions) => ({ tone, text, actions })
    if (run.received) {
      return run.received.startsWith('内容库/未知之境/') ? of('ok', '已写好') : of('todo', '写好了。今天的文件已被改过，新文章存进了素材', 'again')
    }
    if (run.status === 'succeeded') return of('run', '写好了，正在存入')
    if (run.status === 'cancelled') return of('', '已取消', 'again')
    const text = transcriptionStatus({ ...run, operation: 'research.essay' })
    if (run.status === 'failed') return of('bad', text, run.retryable ? 'retry' : 'again')
    if (['rejected', 'unsent'].includes(run.status)) return of('bad', text, 'again')
    if (['queued', 'running'].includes(run.status)) return of('run', text, 'cancel')
    return of('run', text, ...(run.runId ? ['cancel'] : []))
  }

  /** 从素材的开头属性里找能播放的来源：托管录音按运行编号，旧录音按历史编号，视频回原链接。 */
  function mediaOf(content) {
    const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)?.[1] ?? ''
    const field = name => new RegExp('^' + name + ':[ \\t]*"?(.*?)"?[ \\t]*\\r?$', 'm').exec(head)?.[1]
    if (field('类型') === '视频') {
      const video = field('来源')
      return /^https?:\/\/\S+$/.test(video) ? { video } : undefined
    }
    const old = field('录音编号')
    if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(old ?? '')) return { audio: '/managed/history/' + old + '/audio' }
    const run = field('运行编号')
    if (field('类型') === '录音' && /^[a-f0-9]{32}$/.test(run ?? '')) return { audio: '/managed/originals/' + run }
  }

  /** 失败、取消或卡住的任务可以用同一内容重新提交，返回要写明的去向。 */
  function resubmission(row, catalog) {
    const ready = name => catalog[name]?.state === 'ready' && catalog[name].targets.includes(row.target) ? catalog[name] : undefined
    const summary = row.summary && ready('summary') ? ready('summary').uses : []
    const stopped = (row.status === 'failed' && !row.retryable) || ['cancelled', 'waiting'].includes(row.status)
    if (row.url) {
      if (!stopped && !['rejected', 'unsent'].includes(row.status)) return
      const mixed = !row.readImages && ready('mixed')
      const offer = row.operation === 'video.transcribe' ? ready('video') : mixed || ready('article')
      return offer && [...new Set([...offer.uses, ...(row.readImages && offer.model ? [offer.model] : []), ...summary])]
    }
    // 录音要先从 Home 取回原件，没有建单的只能重新选择文件。
    if (!stopped || !row.runId || !row.name || ![undefined, 'meeting.minutes'].includes(row.operation)) return
    const offer = ready(row.operation ? 'minutes' : 'transcription')
    return offer && [...new Set([...offer.uses, ...(row.operation ? [] : summary)])]
  }

  // 标出首末差异之间的整段，避免在长逐字稿上执行二次复杂度的比对。
  function summaryDiff(original, summary, changed) {
    if (original === summary) return changed ? '预览内容相同，但完整摘要有差异，请打开素材看全文。' : ''
    const before = original.split('\n'), after = summary.split('\n')
    let start = 0
    while (before[start] === after[start]) start++
    while (before.length > start && after.length > start && before.at(-1) === after.at(-1)) {
      before.pop()
      after.pop()
    }
    return ['第 ' + (start + 1) + ' 行起', ...before.slice(start).map(line => '- ' + line),
      ...after.slice(start).map(line => '+ ' + line)].join('\n')
  }

  function essayPreview(h, data, close) {
    // 不调用 Markdown 预览器，引用网址保留为纯文本，不加载图片、不导航。
    return h('div', { style: { overflowWrap: 'anywhere' } },
      h('button', { className: 'beer-btn', onClick: close }, '收起'),
      h('h3', null, data.title),
      data.edited && h('p', { className: 'beer-muted' }, '正文有本地修改，以下引用来自交付原稿。'),
      data.truncated && h('p', { className: 'beer-muted' }, '仅预览正文前 64 KiB，全文在素材目录中。'),
      h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: 360, overflow: 'auto' } }, data.text),
      h('b', null, '参考文献'),
      data.references.map(ref => h('p', { key: ref.n },
        '[' + ref.n + '] ' + [ref.author, ref.title, ref.site, ref.published_at, ref.url,
          '访问于 ' + ref.accessed_at].filter(Boolean).join(' · '))))
  }

  function catalogStatus(catalog) {
    if (!catalog || catalog.state === 'unset') return ''
    if (catalog.state === 'invalid') {
      const prefix = catalog.transcription?.state === 'invalid' ? '录音转写已停用。' : ''
      return prefix + '目录无效，请核对 Home 实例和版本'
    }
    if (catalog.state === 'unauthorized') return '设备授权不可用，请在设置中重新核验'
    const item = catalog.transcription
    if (catalog.state !== 'current' || !item) return '状态未知，请检查网络和连接'
    const available = [item.state === 'ready' && '录音转写', catalog.minutes?.state === 'ready' && '会议纪要',
      catalog.article?.state === 'ready' && '保存图文', catalog.mixed?.state === 'ready' && '整理链接',
      catalog.video?.state === 'ready' && '视频转写', catalog.summary?.state === 'ready' && '摘要',
      catalog.essay?.state === 'ready' && '研究短文'].filter(Boolean)
    if (available.length) return available.join(available.length === 2 ? '和' : '、') + '可用'
    if (item.state === 'unauthorized') return '录音转写暂不可用，请核对语音服务'
    if (item.state === 'unsupported') return '录音转写需要升级 Beer'
    if (item.reason === 'paused') return '录音转写已暂停'
    if (item.reason === 'node_unavailable') return '语音服务暂不可用'
    if (item.reason === 'template_pending') return '转写服务尚未开放'
    return '录音转写暂不可用'
  }

  // 在途目录由服务端合并。断开、切库或卸载后不再采用早先的响应。
  function watchCatalog(read, show) {
    let timer, version = 0
    async function refresh() {
      const current = ++version
      clearTimeout(timer)
      if (document.hidden) return
      let result
      try { result = await read() } catch { result = { state: 'unknown' } }
      if (version !== current) return
      show(result)
      timer = setTimeout(refresh, (result.refreshAfter || 30) * 1000)
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    refresh()
    return { refresh, stop() {
      ++version
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
    } }
  }

  // 每次选库创建一个独立的组件树。旧窗口和未完成的请求始终保留原资料库标识。
  function createBusinessPanel(React, hostCtx, pages) {
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React
    const API = '/api/beer'

    const CSS = `
.beer{--bg:#f5f1ea;--paper:#fbf9f5;--line:#ebe5db;--ink:#2b2621;--ink2:#665d53;--ink3:#877d72;--accent:#cb5c3b;--accent-soft:#fbebe4;--accent-ink:#a94426;--bad:#b9322b;--bad-soft:#fbe8e5;--warn:#b7791f;
  position:relative;flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--paper);color:var(--ink);font:14px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Hiragino Sans GB",sans-serif;overflow:hidden;--ok:#4f7a4a;--sh:0 1px 2px rgba(72,52,30,.05),0 3px 12px rgba(72,52,30,.045);-webkit-font-smoothing:antialiased}
.beer *{box-sizing:border-box}
/* 对话栏里是宿主的原生组件，下面几条通用样式不碰它 */
.beer input[type=checkbox]:not(:where(.beer-chat-mount *)){accent-color:var(--accent);width:15px;height:15px}
.beer select:not(:where(.beer-chat-mount *)){appearance:none;height:30px;border:1px solid var(--line);border-radius:8px;padding:0 28px 0 12px;font:inherit;font-size:13px;color:var(--ink);background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6' fill='none' stroke='%23877d72' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m1 1 4 4 4-4'/%3E%3C/svg%3E") no-repeat right 11px center}
.beer :focus-visible:not(:where(.beer-chat-mount *)){outline:2px solid var(--accent);outline-offset:1px}
.beer button:not(:where(.beer-chat-mount *)){transition:background-color .12s,border-color .12s,color .12s}
.beer-top{position:sticky;top:0;z-index:3;display:flex;gap:10px;align-items:center;padding:8px 14px;padding-inline-start:max(14px,var(--dsh-frame-leading-clearance,0px));border-bottom:0;background:var(--paper);min-width:0;padding-block:10px}
.beer-top>*{flex:none}
.beer-ttl{font-weight:700;font-size:17px;white-space:nowrap;letter-spacing:-.01em}
.beer-search{flex:0 8 260px;min-width:90px;border:1px solid var(--line);border-radius:9px;background:#fff;padding:0 12px;color:var(--ink);font:inherit;font-size:13px;height:32px}
.beer-search::placeholder{color:var(--ink3)}
.beer-search:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.beer-vault{flex:0 1 auto;margin-left:auto;display:flex;gap:6px;align-items:center;min-width:0;font-size:12px;color:var(--ink2)}
.beer-vault span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:260px}
.beer-btn{border:1px solid var(--line);background:#fff;border-radius:8px;padding:0 12px;font:inherit;font-size:13px;color:var(--ink);cursor:pointer;white-space:nowrap;height:30px;display:inline-flex;align-items:center;justify-content:center}
.beer-btn.pri{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.beer-btn.ghost{background:transparent;border-color:transparent;color:var(--ink2)}
.beer-btn:disabled{opacity:.6;cursor:default}
.beer-body{flex:1;display:flex;min-height:0;min-width:0}
.beer-biz{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0}
.beer-tabs{display:flex;gap:2px;padding:2px 12px 0;border-bottom:1px solid var(--line);flex:none;min-width:0;position:relative}
.beer-tabs-measure{position:absolute;inset:0 0 auto 0;height:0;overflow:hidden;visibility:hidden;display:flex;gap:2px;pointer-events:none}
.beer-tabs-measure>*{flex:none}
.beer-tab,.beer-tab-add{flex:none}
.beer-menu{position:relative;display:inline-flex;min-width:0}
.beer-menu-pop{position:absolute;top:calc(100% + 4px);right:0;z-index:6;min-width:140px;max-width:260px;max-height:320px;overflow-y:auto;display:flex;flex-direction:column;gap:1px;padding:5px;border:1px solid var(--line);border-radius:12px;background:#fff;box-shadow:0 8px 28px rgba(72,52,30,.14)}
.beer-menu-pop button{border:0;background:transparent;border-radius:8px;padding:6px 10px;font:inherit;font-size:13px;color:var(--ink);text-align:left;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:none}
.beer-menu-pop button:hover:not(:disabled),.beer-menu-pop button:focus-visible{background:var(--bg)}
.beer-menu-pop button:disabled{opacity:.6;cursor:default}
.beer-menu .beer-btn{min-width:0;max-width:180px;padding:0 8px}
.beer-menu .beer-btn span{max-width:none;min-width:0}
.beer-menu i{flex:none;width:6px;height:6px;margin:-3px 2px 0 7px;border:solid currentColor;border-width:0 1.5px 1.5px 0;transform:rotate(45deg);display:inline-block;vertical-align:middle}
.beer-tab{padding:6px 11px;border:1px solid transparent;border-radius:9px 9px 0 0;background:transparent;color:var(--ink2);white-space:nowrap;font:inherit;cursor:pointer}
.beer-tab.on{background:#fff;border-color:var(--line);border-bottom-color:#fff;margin-bottom:-1px;color:var(--ink);font-weight:600}
.beer-tab:not(.on):hover{background:var(--bg);color:var(--ink)}
.beer-tabs-sep{width:1px;height:18px;background:var(--line);margin:0 6px 7px;flex:none;align-self:flex-end}
.beer-tab-add{padding:6px 9px;border:1px solid transparent;border-radius:8px 8px 0 0;background:transparent;color:var(--ink3);font:inherit;cursor:pointer}
.beer-tab-add:hover{color:var(--accent-ink);border-color:var(--accent)}
.beer-tab-form{display:flex;flex-wrap:wrap;gap:8px 10px;align-items:flex-end;padding:10px 14px;border-bottom:1px solid var(--line);background:var(--bg);flex:none}
.beer-tab-form label{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--ink2)}
.beer-tab-form input,.beer-tab-form select{min-width:160px}
.beer-tab-form input{height:30px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:0 12px;font:inherit;font-size:13px;color:var(--ink)}
.beer-tab-form .acts{display:flex;gap:6px;margin-left:auto}
.beer-tab-form .beer-err{flex-basis:100%;margin:0}
.beer-tab-form .beer-muted{flex-basis:100%}
.beer-custom-bar{display:flex;align-items:center;gap:8px;margin-bottom:12px;font-size:12px;color:var(--ink2);min-width:0}
.beer-custom-bar span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-custom-bar .beer-btn{margin-left:auto;flex:none}
.beer-grid-view{display:flex;flex-direction:column;gap:12px;min-width:0}
.beer-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.beer-tile{border:1px solid var(--line);border-radius:10px;background:#fff;padding:10px 12px;text-align:left;font:inherit;color:var(--ink);cursor:pointer;min-width:0}
.beer-tile:hover{border-color:var(--accent);background:var(--accent-soft)}
.beer-tile.on{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-ink)}
.beer-tile b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-tile small{color:var(--ink3);font-size:11px}
.beer-tile:disabled{opacity:.55;cursor:default}
.beer-tile:disabled:hover{border-color:var(--line);background:#fff}
.beer-content{flex:1;overflow:auto;padding:16px 22px 32px;min-width:0}
.beer-card{border:1px solid var(--line);border-radius:14px;background:#fff;padding:14px 16px;max-width:560px;box-shadow:var(--sh)}
.beer-card h2{font-size:16px;margin:0 0 6px}
.beer-muted{color:var(--ink3);font-size:13px}
.beer-err{background:var(--bad-soft);color:var(--bad);border-radius:8px;padding:6px 10px;margin:8px 0;font-size:12px}
.beer-chat{position:relative;z-index:0;isolation:isolate;flex:none;display:flex;flex-direction:column;border-left:1px solid var(--line);background:#fff;min-height:0}
.beer-chat-hd{display:flex;align-items:center;gap:6px;padding:8px 12px;border-bottom:0;flex:none}
.beer-chat-mount{flex:1;min-height:0;display:flex;flex-direction:column}
.beer-chat-empty{padding:16px 14px;display:flex;flex-direction:column;gap:8px;align-items:flex-start}
.beer-chat-new{margin-left:auto}
.beer-chat-long{flex:none;margin:8px 10px 0;padding:5px 10px;border-radius:8px;background:var(--accent-soft);color:var(--accent-ink);font-size:12px}
.beer-chat.mini .beer-chat-hd{flex-direction:column;border:none;padding-top:10px}
.beer-chat-hd b{font-size:15px}
.beer-chat.mini .beer-v{writing-mode:vertical-rl;color:var(--ink2);font-size:12px;letter-spacing:.2em}
.beer-lib{display:flex;gap:16px;min-height:100%;min-width:0}
.beer-lib.narrow{flex-direction:column;overflow:auto}
.beer-pane{border:1px solid var(--line);border-radius:14px;background:#fff;min-width:0;box-shadow:var(--sh)}
.beer-list{width:260px;flex:none;padding:14px 12px;overflow:auto}
.beer-lib.narrow .beer-list{width:auto;max-height:40vh}
.beer-crumbs{display:flex;flex-wrap:wrap;gap:2px;align-items:center;padding:0 6px 6px;font-size:12px;color:var(--ink2);overflow-wrap:anywhere}
.beer-crumbs button{border:none;background:none;padding:0 2px;font:inherit;color:var(--accent-ink);cursor:pointer}
.beer-item{display:flex;gap:6px;align-items:center;width:100%;text-align:left;border:none;background:none;border-radius:7px;padding:4px 8px;font:inherit;color:var(--ink);cursor:pointer;min-width:0}
.beer-item span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-item:hover{background:var(--bg)}
.beer-item.on{background:var(--accent-soft);color:var(--accent-ink);font-weight:600}
.beer-item:disabled{color:var(--ink3);cursor:default;background:none}
.beer-row{display:flex;gap:2px;align-items:center;min-width:0}
.beer-row .beer-item{flex:1;min-width:0}
.beer-del{padding:2px 6px;color:var(--bad);opacity:.6;flex:none}
.beer-row:hover .beer-del,.beer-del:focus{opacity:1}
.beer-trash{display:flex;flex-direction:column;gap:8px;max-width:760px}
.beer-trash-hd{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:2px}
.beer-trash-hd .beer-muted{flex:1 1 220px;min-width:0}
.beer-trash-item{display:flex;gap:10px;align-items:center;border:1px solid var(--line);border-radius:14px;background:#fff;padding:12px 18px;min-width:0;box-shadow:var(--sh)}
.beer-trash-main{flex:1;min-width:0;display:flex;flex-direction:column}
.beer-trash-main b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.beer-doc{flex:1;display:flex;flex-direction:column;min-width:0}
.beer-doc>.beer-prev,.beer-unk-main .beer-prev{width:100%;max-width:728px;margin-inline:auto}
.beer-doc-hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:8px 12px;border-bottom:1px solid var(--line)}
.beer-doc-hd b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 120px}
.beer-chip{font-size:12px;border-radius:999px;padding:1px 9px;background:var(--bg);color:var(--ink2);white-space:nowrap}
.beer-chip.bad{background:var(--bad-soft);color:var(--bad)}
.beer-prev{padding:26px 24px 48px;overflow:auto;overflow-wrap:anywhere;font-size:16px;line-height:1.85}
.beer-prev h1,.beer-prev h2,.beer-prev h3,.beer-prev h4{margin:.8em 0 .4em;line-height:1.35}
.beer-prev h1{font-size:25px}.beer-prev h2{font-size:19px;margin-top:1.5em}.beer-prev h3{font-size:16px}
.beer-prev p{margin:.75em 0}
.beer-prev pre{background:var(--bg);border-radius:8px;padding:8px 10px;overflow:auto;font-size:12px}
.beer-prev code{background:var(--bg);border-radius:4px;padding:0 3px;font-size:12px}
.beer-prev blockquote{margin:.5em 0;padding-left:10px;border-left:3px solid var(--line);color:var(--ink2)}
.beer-player{margin:10px 0}
.beer-props{background:transparent;border-radius:0;padding:0 0 14px;font-size:13px;color:var(--ink3);white-space:pre-wrap;margin-bottom:22px;border-bottom:1px solid var(--line)}
.beer-wiki{color:var(--accent-ink)}
.beer-prev img{max-width:100%;height:auto;border-radius:6px;vertical-align:middle}
.beer-prev p>img:only-child{display:block;margin:.4em 0}
.beer-img-missing{display:inline-block;color:var(--muted);background:var(--bg);border-radius:4px;padding:0 6px;font-size:12px}
.beer-live{display:flex;flex-direction:column;padding:0;overflow:hidden}
.beer-live>.cm-editor{flex:1;min-height:0}
.beer-editor{flex:1;min-height:320px;border:none;outline:none;resize:none;padding:12px 16px;font:13px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink);background:#fff;border-radius:0 0 12px 12px}
.beer-conflict{margin:10px 12px 0;border:1px solid var(--bad);background:var(--bad-soft);border-radius:10px;padding:10px 12px;font-size:13px}
.beer-conflict b{color:var(--bad)}
.beer-quota{display:inline-flex;gap:4px;align-items:center;border:1px solid transparent;border-radius:999px;background:var(--bg);padding:0 12px;font:inherit;font-size:12px;color:var(--ink2);white-space:nowrap;cursor:pointer;height:28px}
.beer-quota b{color:var(--ink);font-weight:600}
.beer-quota .full{color:var(--bad)}
.beer-quota.bad{background:var(--bad-soft);border-color:var(--bad-soft);color:var(--bad)}
.beer-top.compact .beer-quota{padding:0 10px}
.beer-top.compact .beer-quota>span:not(.peak){display:none}
.beer-top.compact .beer-quota>span i{display:none}
.beer-quota i{font-style:normal}
.beer-playchip{border:1px solid var(--line);background:#fff;cursor:pointer;font:inherit;font-size:11px;color:var(--ink2);border-radius:999px;padding:1px 8px;white-space:nowrap}
.beer-playchip:hover{border-color:var(--accent);color:var(--accent-ink);background:var(--accent-soft)}
.beer-bar{height:5px;border-radius:999px;background:var(--bg);overflow:hidden}
.beer-bar>i{display:block;height:100%;background:var(--accent);transition:width .2s}
.beer-art-new{display:flex;gap:6px;padding:0 0 8px}
.beer-art-new form{display:flex;gap:6px;width:100%;min-width:0}
.beer-art-new input{flex:1;min-width:0;border:1px solid var(--line);border-radius:8px;background:#fff;padding:4px 12px;font:inherit;font-size:13px;color:var(--ink);height:32px}
.beer-filters{display:flex;flex-wrap:wrap;gap:4px;padding:0 0 12px}
.beer-filter{border:1px solid transparent;background:var(--bg);border-radius:999px;padding:3px 10px;font:inherit;font-size:13px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.beer-filter.on{background:var(--accent-soft);border-color:transparent;color:var(--accent-ink);font-weight:600}
.beer-art{display:flex;flex-direction:column;gap:3px;width:100%;text-align:left;border:1px solid transparent;background:none;padding:10px 12px;font:inherit;color:var(--ink);cursor:pointer;border-radius:10px;min-width:0}
.beer-art:hover{background:var(--bg)}
.beer-art.on{background:var(--accent-soft);border-color:transparent}
.beer-art b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px}
.beer-art .row{display:flex;gap:6px;align-items:center;min-width:0}
.beer-art-title{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:16px 24px 4px;border-bottom:0}
.beer-art-title b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 160px;font-size:17px}
.beer-art-title input{flex:1 1 180px;min-width:0;border:1px solid var(--line);border-radius:7px;background:#fff;padding:3px 8px;font:inherit;font-size:13px;color:var(--ink)}
.beer-art-title+.beer-muted{padding:0 24px 4px!important}
.beer-art-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center;padding:4px 24px 14px;border-bottom:1px solid var(--line)}
.beer-art-actions .beer-muted{flex:1 1 180px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-assist{display:flex;gap:4px;flex-wrap:wrap;align-items:center;padding:9px 24px;border-bottom:1px solid var(--line);background:transparent;border-top:1px solid var(--line)}
.beer-assist textarea{width:100%;min-height:70px;border:1px solid var(--line);border-radius:8px;padding:6px 8px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink);background:#fff;resize:vertical}
.beer-assist .beer-btn{border-color:transparent;background:transparent;color:var(--ink2)}
.beer-assist .beer-btn:hover{background:var(--bg)!important;color:var(--ink)}
.beer-versions{border-bottom:1px solid var(--line);background:#fff;padding:14px 24px;display:flex;flex-direction:column;gap:6px}
.beer-version-hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}
.beer-version-hd b{flex:1 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-version{display:flex;gap:6px;align-items:center;flex-wrap:wrap;border:1px solid var(--line);border-radius:10px;padding:7px 12px}
.beer-version .name{font-weight:600}
.beer-chip.warn{background:var(--accent-soft);color:var(--accent-ink)}
.beer-version-diff{border:1px solid var(--line);border-radius:8px;background:var(--bg);padding:5px 8px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;max-height:180px}
.beer-version-diff .add{color:var(--ink)}
.beer-version-diff .del{color:var(--bad);text-decoration:line-through}
.beer-version-prev{border:1px solid var(--line);border-radius:8px;max-height:260px;overflow:auto}
.beer-version-prev .beer-prev{padding:8px 12px;font-size:14px;line-height:1.75}
.beer-prev.beer-muted{font-size:14px;color:var(--ink3)}
.beer-rules{display:flex;flex-direction:column;gap:16px;max-width:860px;min-width:0}
.beer-rule-head{display:flex;gap:10px;align-items:flex-start;flex-wrap:wrap;border:1px solid var(--line);border-radius:14px;background:#fff;padding:16px 20px;box-shadow:var(--sh)}
.beer-rule-head>div{flex:1 1 260px;min-width:0}
.beer-rule-head b{font-size:16px}
.beer-switch{display:inline-flex;gap:6px;align-items:center;font-size:12px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.beer-switch input{accent-color:var(--accent);margin:0}
.beer-rule-group{border:1px solid var(--line);border-radius:14px;background:#fff;padding:16px 20px 12px;display:flex;flex-direction:column;gap:0;box-shadow:var(--sh)}
.beer-rule-group>b{font-size:15px;padding-bottom:6px}
.beer-rule-item{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border:0;border-radius:0;padding:10px 0;min-width:0;border-top:1px solid var(--line)}
.beer-rule-text{flex:1 1 220px;min-width:0;overflow-wrap:anywhere}
.beer-rule-warns{border:1px solid var(--accent);background:var(--accent-soft);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--accent-ink);display:flex;flex-direction:column;gap:3px}
.beer-mat{display:flex;flex-direction:column;gap:14px;min-height:100%}
.beer-mat-filters{display:flex;flex-direction:column;gap:10px;border:0;border-radius:12px;background:transparent;padding:0}
.beer-rowo{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}
.beer-flabel{font-size:13px;color:var(--ink3);flex:none;width:32px}
.beer-pill{border:1px solid transparent;border-radius:999px;background:var(--bg);padding:3px 13px;font:inherit;font-size:13px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.beer-pill.on{background:var(--accent-soft);border-color:transparent;color:var(--accent-ink);font-weight:600}
.beer-mat-select{border:1px solid var(--line);border-radius:7px;background:#fff;padding:3px 8px;font:inherit;font-size:12px;color:var(--ink);max-width:180px}
.beer-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.beer-matcard{display:flex;flex-direction:column;gap:5px;text-align:left;border:1px solid var(--line);border-radius:12px;background:#fff;padding:10px 12px;font:inherit;color:var(--ink);cursor:pointer;min-width:0}
.beer-matcard:hover{border-color:var(--accent);box-shadow:0 1px 6px rgba(0,0,0,.04)}
.beer-matcard-hd{display:flex;gap:6px;align-items:flex-start;min-width:0}
.beer-matcard-hd b{font-size:14px;line-height:1.4;flex:1;min-width:0;overflow-wrap:anywhere}
/* 素材分页的卡片（#79）：外框是 .beer-mcell；上半部分是点开详情的按钮，底栏（类型 · 时间 · 状态 · 删除）钉在卡片底部，
   同一行卡片等高、底栏对齐。删除在底栏里占自己的位置，点了整条底栏换成确认条。 */
.beer-mgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(230px,1fr));gap:14px}
.beer-mcell{display:flex;flex-direction:column;min-width:0;border:1px solid var(--line);border-radius:14px;background:#fff;overflow:hidden;box-shadow:var(--sh)}
.beer-mcell:hover{border-color:#d8cfc1;box-shadow:0 2px 4px rgba(72,52,30,.06),0 8px 22px rgba(72,52,30,.09)}
.beer-mcell.on{border-color:var(--accent);background:var(--accent-soft)}
.beer-mcard{flex:1;display:flex;flex-direction:column;gap:7px;text-align:left;border:none;background:transparent;padding:16px 18px 12px;font:inherit;color:var(--ink);cursor:pointer;min-width:0}
.beer-mcard:focus-visible{outline:2px solid var(--accent);outline-offset:-2px;border-radius:12px}
.beer-mcard-hd{display:flex;gap:8px;align-items:flex-start;min-width:0}
.beer-mcard-hd b{font-size:15px;line-height:1.45;flex:1;min-width:0;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.beer-mcard .beer-matcheck{margin-top:2px}
.beer-mcard .beer-sum{order:1;line-height:1.65}
.beer-mcard .beer-mtags{order:2;color:var(--ink3);margin-top:auto;padding-top:2px}
.beer-mtags{display:flex;flex-wrap:wrap;gap:2px 8px;font-size:13px;color:var(--ink2)}
.beer-sum.none{color:var(--ink3);font-style:italic}
.beer-mmeta{display:flex;flex-wrap:wrap;gap:2px 4px;align-items:center;min-width:0;margin:0 18px;padding:10px 0 12px;border-top:1px solid var(--line);font-size:13px;color:var(--ink3)}
.beer-mmeta .sp{flex:1 0 0}
.beer-mmeta.confirming{flex-wrap:nowrap;gap:6px}
.beer-mmeta .when{white-space:nowrap;font-variant-numeric:tabular-nums}
.beer-mtype{flex:none;font-size:12px;font-weight:600;border-radius:6px;padding:0 8px;line-height:20px;background:var(--bg);color:var(--ink2);white-space:nowrap}
.beer-mtype.t-video{background:#fbe7df;color:#b4482b}
.beer-mtype.t-note{background:#e0eff1;color:#2f6f7a}
.beer-mtype.t-audio{background:#f1ead3;color:#6a5a2a}
.beer-mstatus{white-space:nowrap}
.beer-mstatus.todo{color:var(--accent-ink)}
.beer-mdel{flex:none;margin-left:auto;border:none;background:transparent;font:inherit;font-size:12px;color:var(--ink3);padding:0 4px;border-radius:5px;cursor:pointer;opacity:0}
.beer-mcell:hover .beer-mdel,.beer-mdel:focus-visible{opacity:1}
.beer-mdel:hover{color:var(--bad);background:var(--bad-soft)}
.beer-mdel:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
@media (hover:none){.beer-mdel{opacity:1}}
.beer-mmeta.confirming{margin:0;padding:7px 12px 8px;border-top-color:var(--bad-soft);background:var(--bad-soft)}
.beer-mmeta.confirming b{font-size:12px;color:var(--bad);white-space:nowrap}
.beer-mmeta.confirming .beer-btn{padding:1px 10px}
.beer-mmeta.confirming .beer-btn.danger{background:var(--bad);border-color:var(--bad);color:#fff}
.beer-mat-head{display:flex;gap:6px;align-items:center;flex-wrap:wrap;min-width:0}
.beer-mat-head .beer-muted{margin-right:auto}
.beer-mat-pills{display:flex;gap:6px;overflow-x:auto;min-width:0;flex:1;scrollbar-width:none}
.beer-mat-pills::-webkit-scrollbar{display:none}
.beer-mat-pills .beer-pill{flex:none}
.beer-pill:hover,.beer-filter:hover{color:var(--ink);background:#ede7dc}
.beer-tags{display:flex;flex-wrap:wrap;gap:4px}
.beer-sum{font-size:13px;color:var(--ink2);overflow:hidden;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow-wrap:anywhere}
.beer-capture input,.beer-capture textarea{font:inherit;color:var(--ink);min-width:0;width:100%;border:1px solid var(--line);border-radius:7px;background:var(--paper);padding:6px 8px}
.beer-capture textarea{min-height:120px;resize:vertical}
.beer-tagbar{border:1px solid var(--line);border-radius:12px;background:#fff;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.beer-tagchip{display:inline-flex;gap:2px;align-items:center;font-size:12px;border-radius:999px;background:var(--bg);color:var(--ink2);padding:1px 4px 1px 9px}
.beer-tagchip button{border:none;background:none;color:var(--ink3);cursor:pointer;font:inherit;padding:0 4px;line-height:1.2}
.beer-tagchip button:hover{color:var(--bad)}
.beer-taginput{border:1px solid var(--line);border-radius:7px;background:#fff;padding:3px 8px;font:inherit;font-size:13px;min-width:120px}
.beer-mat-detail{display:flex;flex-direction:column;gap:10px;min-height:100%}
.beer-mat-bar{display:flex;gap:8px;align-items:center;min-width:0}
.beer-mat-bar b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.beer-matcard.on{border-color:var(--accent);background:var(--accent-soft)}
.beer-matcheck{flex:none;width:16px;height:16px;border:1px solid var(--line);border-radius:4px;display:inline-flex;align-items:center;justify-content:center;font-size:11px;background:#fff;color:var(--accent-ink)}
.beer-matcard.on .beer-matcheck{border-color:var(--accent);background:var(--accent);color:#fff}
.beer-matselectbar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border-radius:12px;background:var(--bg);color:var(--ink);padding:9px 14px}
.beer-matselectbar .beer-mat-select{max-width:260px}
.beer input:not([type=checkbox]).beer-mat-select{height:32px;border-radius:8px;font-size:13px;padding-inline:12px}
.beer-topics{display:flex;flex-direction:column;gap:16px;min-height:100%;min-width:0}
.beer-topic-hd{display:flex;gap:8px;align-items:center;flex-wrap:wrap;border:0;border-radius:14px;background:transparent;padding:0;box-shadow:none}
.beer-topic-hd .beer-muted{flex:1 1 200px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-topic-hd>b{font-size:20px}
.beer-topic-sec{font-size:13px;color:var(--ink3);padding:0 2px}
.beer-unk{display:flex;flex-direction:column;gap:16px;min-height:100%;min-width:0}
.beer-unk-write{max-width:none;display:flex;flex-direction:column;gap:10px}
.beer-unk-write form input{flex:1 1 240px;min-width:0;font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:10px;background:#fff;color:inherit}
.beer-unk-daily{display:flex;gap:10px;align-items:flex-start;padding-top:10px;border-top:1px solid var(--line);cursor:pointer}
.beer-unk-daily small{display:block;margin-top:2px}
.beer-unk-body{display:flex;gap:16px;min-width:0;align-items:flex-start}
.beer-unk-body.narrow{flex-direction:column}
.beer-unk-main{flex:1 1 auto;min-width:0;border:1px solid var(--line);border-radius:14px;background:#fff;padding:6px 12px 12px;box-shadow:var(--sh)}
.beer-unk-side{flex:0 0 220px;min-width:0;border:1px solid var(--line);border-radius:14px;background:#fff;padding:10px;box-shadow:var(--sh)}
.beer-unk-body.narrow .beer-unk-side{flex:none;width:100%}
.beer-unk-side .beer-art.on{background:var(--accent-soft);border-color:transparent}
.beer-art.on .beer-chip{background:#fff}
.beer-topic-list{display:flex;flex-direction:column;gap:2px;border:1px solid var(--line);border-radius:14px;background:#fff;padding:6px;box-shadow:var(--sh)}
.beer-topic-brief{border:1px solid var(--line);border-radius:12px;background:#fff;padding:0 12px 8px;max-height:420px;overflow:auto}
.beer-topic-brief summary{cursor:pointer;padding:9px 0;font-weight:600}
.beer-overlay{position:absolute;inset:0;z-index:8;display:flex;justify-content:center;align-items:flex-start;padding:56px 16px 16px;background:rgba(40,30,20,.22)}
.beer-modal{width:min(680px,100%);max-height:100%;display:flex;flex-direction:column;background:#fff;border:0;border-radius:16px;box-shadow:0 18px 50px rgba(0,0,0,.18);overflow:hidden}
.beer-searchhd{display:flex;gap:8px;align-items:center;padding:12px 18px;border-bottom:1px solid var(--line);flex:none;flex-wrap:wrap}
.beer-searchhd input{flex:1 1 220px;min-width:0;border:none;outline:none;font:inherit;font-size:15px;color:var(--ink);background:transparent}
.beer-searchhd input:focus-visible{outline:none}
.beer-searchhd .beer-muted{white-space:nowrap}
.beer-sr{flex:1;overflow:auto;padding:4px 6px 8px;min-height:80px}
.beer-sr-group{font-size:11px;color:var(--ink3);letter-spacing:.04em;margin:8px 10px 2px}
.beer-hit{display:block;width:100%;text-align:left;border:none;background:none;border-radius:10px;padding:9px 14px;font:inherit;color:var(--ink);cursor:pointer;min-width:0}
.beer-hit:hover{background:var(--bg)}
.beer-hit.on{background:var(--accent-soft)}
.beer-hit-t{display:flex;gap:6px;align-items:center;min-width:0}
.beer-hit-t b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.beer-hit-t .beer-muted{margin-left:auto;white-space:nowrap;flex:none;font-size:11px}
.beer-hit-s{font-size:12px;color:var(--ink2);margin-top:2px;overflow-wrap:anywhere}
.beer-hit-s mark{background:#fde9c8;border-radius:2px;color:inherit;padding:0 1px}
.beer-hit-act{display:flex;gap:6px;margin-top:4px;align-items:center;flex-wrap:wrap}
.beer-hit-act button{border:1px solid var(--line);background:#fff;border-radius:6px;padding:1px 7px;font:inherit;font-size:11px;color:var(--ink2);cursor:pointer}
.beer-hit-act button:hover{border-color:var(--accent);color:var(--accent-ink)}
.beer-searchft{display:flex;gap:10px;align-items:center;padding:7px 12px;border-top:1px solid var(--line);background:var(--paper);font-size:11px;color:var(--ink3);flex-wrap:wrap;flex:none}
.beer-kbd{border:1px solid var(--line);border-bottom-width:2px;border-radius:4px;background:#fff;padding:0 4px;font-size:10px;color:var(--ink2)}
.beer-gear{border:1px solid transparent;background:transparent;border-radius:999px;width:30px;height:30px;font:inherit;font-size:16px;line-height:1;color:var(--ink2);cursor:pointer;flex:none}
.beer-gear:hover,.beer-gear[aria-expanded=true]{border-color:var(--accent);color:var(--accent-ink)}
.beer-gear:hover{background:var(--bg)}
.tc{display:flex;flex-direction:column;gap:28px;max-width:880px;margin:0 auto;padding-top:8px;container-type:inline-size;overflow-wrap:anywhere}
.tc h2{font-size:16px;line-height:24px;margin:0;font-weight:650;letter-spacing:-.01em}
.tc-hd{display:flex;align-items:center;gap:10px;min-height:32px;margin-bottom:10px;flex-wrap:wrap}
.tc .sp{flex:1}
.tc-link{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--ink3)}
.tc-dot{width:7px;height:7px;border-radius:50%;background:var(--warn);flex:none}.tc-dot.ok{background:var(--ok)}
.tc .beer-card{max-width:none;padding:0;overflow:hidden}
.tc-form{padding:20px 22px 18px;display:flex;flex-direction:column;gap:14px}
.tc-form>*{min-width:0}
.tc-box{border:1px solid var(--line);border-radius:12px;background:var(--paper);transition:border-color .12s,background-color .12s}
.tc-box:focus-within{background:#fff;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.tc-box.over{border-color:var(--accent);background:#fdf6f2}
.tc-box textarea,.tc-box textarea:focus-visible{display:block;width:100%;min-height:84px;border:0;outline:0;background:none;padding:16px 18px 6px;resize:none;font:inherit;font-size:15px;line-height:1.7;color:var(--ink);field-sizing:content;max-height:240px}
.tc-box ::placeholder{color:#8d8276}
.tc-bar{display:flex;align-items:center;gap:12px;padding:6px 10px 10px;min-height:46px;flex-wrap:wrap;font-size:13px;color:var(--ink3)}
.tc svg{width:17px;height:17px;flex:none}
.tc-bar .beer-btn svg{width:16px;height:16px;margin-right:7px;color:var(--accent)}
.tc-items{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:12px;overflow:hidden}
.tc-items li{display:flex;align-items:center;gap:10px;padding:9px 14px;font-size:13px;color:var(--ink2);min-width:0}
.tc-items li+li{border-top:1px solid var(--line)}
.tc-items li>svg{color:var(--ink3)}
.tc-items li>span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tc-items li.no{color:var(--bad);background:var(--bad-soft)}.tc-items li.no>svg{color:var(--bad)}
.tc-opts{display:flex;align-items:center;gap:10px 18px;flex-wrap:wrap}
.tc-opts label{display:inline-flex;align-items:center;gap:8px;font-size:13px;color:var(--ink2);cursor:pointer}
.tc-foot{display:flex;align-items:center;gap:18px}
.tc-foot>.beer-muted,.tc-foot>.tc-opts{flex:1;min-width:0}
.tc-foot .beer-btn{height:36px;padding:0 18px;font-size:14px;flex:none}
.tc-foot .beer-btn.pri:disabled{background:var(--bg);border-color:var(--bg);color:var(--ink3);opacity:1}
.tc-part{padding:12px 22px;border-top:1px solid var(--line);font-size:13px}
.tc-part progress{accent-color:var(--accent);flex:1;min-width:80px}
.tc-task+.tc-task{border-top:1px solid var(--line)}
.tc-row{display:flex;align-items:center;gap:14px;padding:14px 20px;min-width:0}
.tc-row .m{flex:1;min-width:0}
.tc-row .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
.tc-row .s{font-size:13px;color:var(--ink3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tc-row .ri{width:34px;height:34px;border-radius:9px;background:var(--bg);color:var(--ink2);display:grid;place-items:center;flex:none}
.tc-st{display:inline-flex;align-items:center;gap:7px;font-size:13px;color:var(--ink2);white-space:nowrap}
.tc-st i{width:7px;height:7px;border-radius:50%;background:var(--ink3)}
.tc-st.ok i{background:var(--ok)}.tc-st.bad{color:var(--bad)}.tc-st.bad i{background:var(--bad)}.tc-st.todo{color:var(--accent-ink)}.tc-st.todo i{background:var(--accent)}
.tc-st.run i{background:var(--warn);animation:tc-pulse 1.4s ease-in-out infinite}
@keyframes tc-pulse{50%{opacity:.3}}@media(prefers-reduced-motion:reduce){.tc-st.run i{animation:none}}
.tc-row .a{display:flex;justify-content:flex-end;min-width:92px}
.tc-more{border:0;background:none;color:var(--ink3);font:inherit;width:30px;height:30px;border-radius:8px;cursor:pointer;flex:none}
.tc-more:hover,.tc-more[aria-expanded=true]{background:var(--bg);color:var(--ink)}
.tc-det{padding:0 20px 16px 68px;font-size:13px;color:var(--ink3);display:flex;flex-direction:column;gap:10px}
.tc-task>.beer-err{margin:0 20px 14px 68px}
.tc-view{padding:0 20px 16px 68px}
.tc-empty{padding:30px 20px;text-align:center;color:var(--ink3)}.tc-empty b{display:block;color:var(--ink2);font-weight:600}
.tc-empty .beer-rowo{justify-content:center;margin-top:14px}
.tc-note{display:flex;align-items:center;gap:14px;margin-bottom:10px;padding:10px 12px 10px 16px;border-radius:12px;background:var(--accent-soft);color:var(--accent-ink);font-size:13px}.tc-note span{flex:1}
.beer input.tc-sw{appearance:none;flex:none;width:34px;height:20px;border:0;border-radius:999px;background:#d8cfc1;position:relative;margin:0;cursor:pointer;transition:background-color .15s}
.tc-sw::after{content:"";position:absolute;width:16px;height:16px;border-radius:50%;background:#fff;top:2px;left:2px;transition:left .15s}
.beer input.tc-sw:checked{background:var(--ok)}.tc-sw:checked::after{left:16px}.tc-sw:disabled{opacity:.5}
@container (max-width:560px){.tc-row{gap:8px 12px;padding:14px 16px}.tc-row:not(.flat){flex-wrap:wrap}.tc-row:not(.flat) .m{flex:1 1 calc(100% - 46px)}.tc-row .tc-st{flex:1;padding-left:46px}.tc-row .a{min-width:0}.tc-det,.tc-view{padding-left:16px;padding-right:16px}.tc-task>.beer-err{margin-left:16px}.tc-form{padding:16px}.tc-foot{flex-wrap:wrap}.tc-foot>.beer-muted{flex-basis:100%}.tc-foot .beer-btn{margin-left:auto}}
.st-modal{width:min(820px,100%);height:min(600px,100%)}
.st{flex:1;display:grid;grid-template-columns:216px minmax(0,1fr);min-height:0}
.st-nav{background:var(--paper);border-right:1px solid var(--line);padding:14px 10px;overflow:auto}
.st-nav h4{margin:14px 10px 6px;font-size:12px;font-weight:500;color:var(--ink3)}.st-nav h4:first-child{margin-top:0}
.st-nav button{display:flex;align-items:center;gap:10px;width:100%;height:38px;padding:0 10px;border:0;border-radius:9px;background:none;font:inherit;font-size:14px;color:var(--ink2);cursor:pointer;text-align:left}
.st-nav button:hover{background:var(--bg)}.st-nav button[aria-current=true]{background:#fff;color:var(--ink);font-weight:600;box-shadow:0 1px 3px rgba(72,52,30,.12)}
.st-nav button span{flex:1}.st-nav i{width:7px;height:7px;border-radius:50%;background:#d0c6b8;flex:none}.st-nav i.ok{background:var(--ok)}.st-nav i.todo{background:var(--accent)}
.st-main{padding:22px 26px 26px;overflow:auto;min-width:0;overflow-wrap:anywhere}
.st-h{display:flex;align-items:center;gap:10px;min-height:32px}.st-h h3{margin:0;font-size:17px;font-weight:650}.st-h .beer-btn,.st-h .tc-sw{margin-left:auto!important}
.st-d{margin:6px 0 22px;color:var(--ink2);line-height:1.65;max-width:52ch}
.st-f{margin-bottom:20px}.st-f .lb{display:flex;align-items:center;gap:8px;margin-bottom:7px;font-size:13px;font-weight:600}
.st-f .lb em{font-style:normal;font-weight:400;color:var(--ink3)}.st-f .lb em.ok{color:var(--ok)}.st-f .lb em.bad{color:var(--bad)}
.st-f form{display:flex;gap:8px;margin:0}
.st-f input{flex:1;min-width:0;height:38px;border:1px solid #ddd4c7;border-radius:9px;padding:0 12px;font:inherit;font-size:14px;background:#fff;color:var(--ink)}
.beer .st-f input:focus{outline:0;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}.st-f input::placeholder{color:#8d8276}
.st-f .beer-btn{height:38px;padding:0 16px;font-size:14px;flex:none}
.st-hint{display:block;margin-top:7px;font-size:13px;line-height:1.6;color:var(--ink3)}
.st-kv{display:grid;grid-template-columns:76px minmax(0,1fr);gap:10px 14px;margin:0 0 18px}.st-kv dt{color:var(--ink3)}.st-kv dd{margin:0}
.st-code{font-size:26px;font-weight:650;letter-spacing:.1em;font-variant-numeric:tabular-nums;margin:0 0 14px}
.st-act{display:flex;gap:8px;align-items:center;margin-top:18px;flex-wrap:wrap}.st-act .beer-btn{height:36px;padding:0 14px}
@media(max-width:700px){.st{grid-template-columns:1fr;grid-template-rows:auto 1fr}.st-nav{display:flex;gap:4px;border-right:0;border-bottom:1px solid var(--line);padding:8px}.st-nav h4{display:none}.st-nav button{width:auto;white-space:nowrap}.st-main{padding:18px}.st-f form{flex-wrap:wrap}}
.beer-chip.ok{background:#e3f1e7;color:#2f7a48}
.beer-cfg{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;font-size:12px;border:1px solid var(--line);border-radius:10px;padding:8px 10px;background:var(--paper)}
.beer-cfg dt{color:var(--ink2)}
.beer-cfg dd{margin:0;overflow-wrap:anywhere;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.beer-linkbtn{border:none;background:none;color:var(--accent-ink);font:inherit;font-size:13px;cursor:pointer;padding:0;margin-left:auto}
.beer-libwrap{display:flex;flex-direction:column;gap:8px;height:100%;min-height:0;min-width:0}
.beer-libwrap>.beer-lib{flex:1;min-height:0}
.beer-libsearch{display:flex;gap:6px;align-items:center;flex:none}
.beer-libsearch input{flex:0 1 300px;min-width:110px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:3px 10px;font:inherit;font-size:12px;color:var(--ink)}
.beer-libsearch input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.beer-toast{position:relative;z-index:9;background:var(--accent-soft);color:var(--accent-ink);border-radius:8px;padding:5px 10px;margin:6px 0 0;font-size:12px}
.beer-pub{display:flex;gap:16px;min-height:100%;min-width:0}
.beer-pub.narrow{flex-direction:column;overflow:auto}
.beer-pub-doc{flex:1;min-width:0;display:flex;flex-direction:column}
.beer-pub-doc>.beer-muted{padding:2px 24px 12px}
.beer-pub-hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:16px 24px 12px;border-bottom:0}
.beer-pub-hd b{flex:1 1 200px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:17px}
.beer-pub-acts{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:4px 24px 12px;border-bottom:0;background:transparent}
.beer-pub-acts .beer-muted{flex:1 1 220px;min-width:0}
.beer-pub-body{padding:8px 24px 24px;display:flex;flex-direction:column;gap:16px;overflow:auto}
.beer-pub-block{border:1px solid var(--line);border-radius:12px;background:#fff;min-width:0}
.beer-pub-block-hd{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--line);font-size:13px;color:var(--ink2)}
.beer-pub-block-hd b{color:var(--ink);font-size:14px}
.beer-pub-main{max-height:280px;overflow:auto}
.beer-pub-main .beer-prev{padding:14px 18px 20px;font-size:15px}
.beer-pub-diff{font:14px/1.75 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;background:#fff;border-radius:0 0 10px 10px;padding:10px 16px;overflow:auto;max-height:420px;white-space:pre-wrap;overflow-wrap:anywhere}
.beer-pub-diff .same{color:var(--ink2)}
.beer-pub-diff .added{color:#31582d;background:#eaf3e7}
.beer-pub-diff .removed{color:var(--ink3);background:transparent;text-decoration:line-through;text-decoration-color:#d99a92}
.beer-pub-diff>div{padding:1px 8px;border-radius:4px}
.beer-pub-empty{padding:24px 14px;color:var(--ink3);font-size:12px}
.beer-pub.narrow .beer-list{width:auto;max-height:40vh}
.beer-pub-list .beer-item span:first-child{flex:1 1 auto}
.beer-pub-list .beer-item .beer-chip{flex:none}
.beer-pub-list .beer-item{padding:9px 12px;border-radius:10px;font-weight:600}
.beer-pub-list .beer-trash-hd{padding:2px 4px 8px}
.beer-pub-list .beer-item.on .beer-chip{background:#fff}
.beer-pub-toggle{display:flex;gap:4px;align-items:center;font-size:12px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.beer-pub-pack-body{padding:8px 10px;display:flex;flex-direction:column;gap:6px;font-size:12px;min-width:0}
.beer-pub-path{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);border-radius:6px;padding:4px 8px;overflow-wrap:anywhere;user-select:all}
.beer-pub-img{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--ink2);overflow-wrap:anywhere}
.beer-pub-record{font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--bg);border-radius:0 0 10px 10px;padding:6px 10px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:160px;overflow:auto;color:var(--ink2)}
.beer-pub-url{flex:1 1 240px;min-width:140px;border:1px solid var(--line);border-radius:8px;background:#fff;padding:3px 12px;font:inherit;font-size:13px;color:var(--ink);height:32px}
.beer-pub-url:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 2px var(--accent-soft)}
.beer-pub-select{border:1px solid var(--line);border-radius:7px;background:#fff;padding:3px 6px;font:inherit;font-size:12px;color:var(--ink)}
.beer-pub-link{color:var(--accent-ink);overflow-wrap:anywhere}
/* 日程与待办（#49）：独立卡片，方便 #47 的两栏首页直接放进左栏 */
.beer-sched{display:flex;flex-direction:column;gap:8px;min-width:0}
.beer-sched-hd{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.beer-sched-seg{display:flex;border:0;border-radius:8px;overflow:hidden;margin-left:auto;flex:none;background:var(--bg);padding:2px;gap:2px}
.beer-sched-seg button{border:0;background:transparent;padding:3px 10px;font:inherit;font-size:12px;color:var(--ink2);cursor:pointer;white-space:nowrap;border-radius:6px}
.beer-sched-seg button.on{background:#fff;color:var(--ink);font-weight:600;box-shadow:0 1px 2px rgba(72,52,30,.14)}
.beer-sched-add{display:flex;gap:6px;min-width:0;margin:2px 0 4px}
.beer-sched-add input{flex:1;min-width:0;border:1px solid transparent;border-radius:10px;padding:0 14px;font:inherit;font-size:13px;background:var(--bg);color:var(--ink);height:38px;text-overflow:ellipsis}
.beer-sched-add input:focus{outline:none;border-color:var(--accent);background:#fff}
.beer-sched-add input:disabled{opacity:.6}
.beer-sched-add .beer-btn{flex:none;white-space:nowrap;height:38px;border-radius:10px}
.beer-btn:not(.pri):not(.ghost):not(:disabled):hover{border-color:#d8cfc1;background:var(--paper)}
.beer-btn.pri:not(:disabled):hover{background:var(--accent-ink);border-color:var(--accent-ink)}
.beer-btn.ghost:not(:disabled):hover{background:var(--bg);color:var(--ink)}
.beer-sched-groups{display:flex;flex-direction:column;gap:3px;min-width:0}
.beer-sched-group{display:flex;flex-direction:column;gap:1px;min-width:0}
.beer-sched-gt{display:flex;gap:6px;align-items:center;padding:4px 6px 3px;border:0;background:none;font:inherit;font-size:13px;font-weight:600;color:var(--ink3);text-align:left;cursor:default}
.beer-sched-gt.click{cursor:pointer}
.beer-sched-gt.bad{color:var(--bad)}
.beer-sched-gt .muted{font-weight:400;color:var(--ink3)}
.beer-sched-item{display:flex;gap:10px;align-items:flex-start;padding:5px 6px;border-radius:9px;min-width:0;position:relative}
.beer-sched-item:hover{background:var(--paper)}
.beer-sched-item.past{opacity:.55}
.beer-sched-box{flex:none;width:18px;height:18px;margin-top:3px;border:1.5px solid #c5bbae;border-radius:5px;background:#fff;color:#fff;font-size:11px;line-height:1;padding:0;cursor:pointer}
.beer-sched-box.on{background:#4f7a4a;border-color:#4f7a4a}
.beer-sched-box:disabled{opacity:.6;cursor:default}
.beer-sched-box:hover{border-color:var(--ok)}
.beer-sched-dot{flex:none;width:18px;text-align:center;color:var(--accent);font-weight:700;line-height:1.7;height:18px;margin-top:4px;font-size:0;display:grid;place-items:center}
.beer-sched-dot::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent)}
.beer-sched-when{flex:none;width:96px;text-autospace:no-autospace;padding-top:1px;font-size:13px;color:var(--ink2);font-variant-numeric:tabular-nums}
.beer-sched-day{display:block;font-size:11px;color:var(--ink3)}
.beer-sched-when.bad{color:var(--bad);font-weight:500}
.beer-sched-when.plan{color:var(--ink2)}
.beer-sched-when.muted{color:var(--ink3)}
.beer-sched-body{flex:1;min-width:0}
.beer-sched-title{font-weight:600;overflow-wrap:anywhere;font-size:15px;line-height:1.55}
.beer-sched-item.done .beer-sched-title{text-decoration:line-through;color:var(--ink3)}
.beer-sched-meta{display:flex;gap:6px;flex-wrap:wrap;margin-top:1px;align-items:center}
.beer-sched-ico{font-size:11px;color:var(--ink3)}
.beer-sched-ico.bad{color:var(--bad)}
.beer-sched-ico.acc{color:var(--accent-ink)}
.beer-sched-del{flex:none;border:0;background:none;color:var(--ink3);font:inherit;font-size:12px;cursor:pointer;padding:2px 4px;opacity:0;white-space:nowrap}
.beer-sched-item:hover .beer-sched-del,.beer-sched-del:focus{opacity:1}
.beer-sched-del:hover{color:var(--bad)}
.beer-sched-del:disabled{opacity:.4;cursor:default}
.beer-sched-empty{color:var(--ink3);font-size:12px;padding:4px 0}
.beer-sched-item.selected{background:var(--accent-soft);box-shadow:inset 0 0 0 1px var(--accent)}
.beer-sched-item:hover .beer-sched-planbtn,.beer-sched-item:hover .beer-sched-splan,.beer-sched-planbtn:focus-visible,.beer-sched-splan:focus-visible,.beer-sched-planbtn[aria-expanded=true]{opacity:1}
.beer-sched-jump{border:1px solid var(--accent);border-radius:999px;background:var(--accent-soft);color:var(--accent-ink);font:inherit;font-size:11px;padding:1px 8px;cursor:pointer;white-space:nowrap}
/* 首页小月历（#52）：周一开头，今天是实心圆，橘点 = 有时刻，黄点 = 只有截止日，红字 = 有逾期 */
.beer-cal{display:flex;flex-direction:column;gap:6px;min-width:0}
.beer-cal-hd{display:flex;gap:8px;align-items:baseline;min-width:0}
.beer-cal-hd b{font-size:16px}
.beer-cal-nav{margin-left:auto;display:flex;gap:2px;flex:none}
.beer-cal-nav button{border:1px solid transparent;background:transparent;border-radius:7px;width:28px;height:28px;padding:0;font:inherit;font-size:14px;line-height:1;color:var(--ink2);cursor:pointer}
.beer-cal-nav button:hover{border-color:var(--accent);color:var(--accent-ink);background:var(--bg)}
.beer-cal-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:2px;min-width:0}
.beer-cal-h{text-align:center;font-size:12px;color:var(--ink3);padding:1px 0 2px}
.beer-cal-day{position:relative;display:flex;align-items:center;justify-content:center;min-width:0;border:0;border-radius:9px;background:none;padding:0 0 4px;font:inherit;font-size:13px;color:var(--ink);cursor:pointer;font-variant-numeric:tabular-nums;height:33px;isolation:isolate}
.beer-cal-day:hover{background:var(--bg)}
.beer-cal-day.out{color:var(--ink3);opacity:.65}
.beer-cal-day.today{color:#fff;font-weight:700;box-shadow:none}
.beer-cal-day.overdue{color:var(--bad);font-weight:700}
.beer-cal-day.today.overdue{color:#fff}
.beer-cal-day.selected{background:var(--accent-soft);box-shadow:none}
.beer-cal-day.today::before{content:"";corner-shape:round;position:absolute;z-index:-1;width:27px;height:27px;border-radius:50%;background:var(--accent);top:1px;left:calc(50% - 13.5px)}
.beer-cal-dots{position:absolute;left:0;right:0;bottom:1px;display:flex;gap:2px;justify-content:center;pointer-events:none}
.beer-cal-dots i,.beer-cal-legend i{display:inline-block;width:5px;height:5px;border-radius:50%}
.beer-cal-dots i.ev,.beer-cal-legend i.ev{background:var(--accent)}
.beer-cal-dots i.dl,.beer-cal-legend i.dl{background:var(--warn)}
.beer-cal-legend{display:flex;gap:10px;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--ink3);padding-top:4px}
.beer-cal-legend span{display:inline-flex;align-items:center;gap:4px}
.beer-cal-legend .late{color:var(--bad)}
/* 没排期 / 子步骤 / 排到…（#54） */
.beer-sched-group.nodate{margin-top:4px;padding-top:10px;border-top:1px solid var(--line)}
.beer-sched-gt .beer-sched-sub{font-weight:400;color:var(--ink3);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-sched-itemwrap{display:flex;flex-direction:column;min-width:0}
.beer-sched-planbtn{flex:none;align-self:center;font-size:12px;padding:0 8px;opacity:0;position:absolute;right:46px;top:6px;height:26px}
.beer-sched-planmenu{display:flex;gap:4px;flex-wrap:wrap;align-items:center;margin:0 0 4px 92px;padding:5px 7px;border:1px dashed var(--line);border-radius:8px;background:var(--paper)}
.beer-sched-planmenu button{border:1px solid var(--line);border-radius:6px;background:#fff;padding:2px 7px;font:inherit;font-size:11px;color:var(--ink2);cursor:pointer;white-space:nowrap}
.beer-sched-planmenu button.on{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-ink);font-weight:600}
.beer-sched-planmenu button.clear{color:var(--ink3)}
.beer-sched-planmenu button:disabled{opacity:.5;cursor:default}
.beer-sched-steps{display:flex;flex-direction:column;gap:5px;margin:4px 0 2px;padding-left:2px;min-width:0;margin-top:6px}
.beer-sched-stepwrap{display:flex;flex-direction:column;min-width:0}
.beer-sched-step{display:flex;gap:7px;align-items:center;font-size:13px;color:var(--ink3);min-width:0}
.beer-sched-step.on{color:var(--ink2)}
.beer-sched-step.done .beer-sched-steptitle{text-decoration:line-through;color:var(--ink3)}
.beer-sched-sbox{flex:none;width:15px;height:15px;border:1.5px solid #c5bbae;border-radius:4px;background:#fff;color:#fff;font-size:9px;line-height:1;padding:0;cursor:pointer}
.beer-sched-sbox.on{background:var(--ok,#4f7a4a);border-color:var(--ok,#4f7a4a)}
.beer-sched-sbox:disabled{opacity:.55;cursor:default}
.beer-sched-steptitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.beer-sched-sest{flex:none;font-size:12px;color:var(--ink3)}
.beer-sched-splan{flex:none;margin-left:auto;border:0;background:none;font:inherit;font-size:12px;color:var(--ink3);cursor:pointer;padding:1px 4px;white-space:nowrap;opacity:0}
.beer-sched-splan:hover{color:var(--accent-ink)}
.beer-sched-stepctx{font-weight:400;color:var(--ink3);font-size:12px}
.beer-home{display:flex;flex-direction:column;gap:14px;min-height:100%;min-width:0}
.beer-home-head{display:flex;align-items:baseline;gap:6px 14px;flex-wrap:wrap;min-width:0}
.beer-home-head h1{font-size:26px;margin:0;line-height:1.3;letter-spacing:-.01em}
.beer-home-sum{color:var(--ink2)}
.beer-home-sum b{color:var(--bad);font-weight:600}
.beer-home-week{margin-left:auto;font-size:13px;color:var(--ink3)}
.beer-home.narrow .beer-home-week{margin-left:0;flex-basis:100%}
/* 日程卡片很窄时，日期单独一行，标题换到下面 */
.beer-sched{container-type:inline-size}
@container (max-width:370px){
.beer-sched-item{flex-wrap:wrap;gap:0 10px}
.beer-sched-when{width:auto;flex:1 0 calc(100% - 80px)}
.beer-sched-body{flex:1 1 calc(100% - 28px);margin-left:28px}
.beer-sched-planmenu{margin-left:34px}
.beer-sched-del{position:absolute;right:6px;top:5px}
.beer-sched-step{flex-wrap:wrap}
.beer-sched-steptitle{flex:1 1 calc(100% - 22px)}
.beer-sched-sest{margin-left:22px}
}
.beer-home-grid{display:grid;grid-template-columns:minmax(0,1.7fr) minmax(260px,1fr);gap:16px;align-items:start;min-width:0}
.beer-home.narrow .beer-home-grid{grid-template-columns:1fr;display:flex;flex-direction:column;align-items:stretch}
.beer-home.narrow .beer-home-col{display:contents}
.beer-home.narrow .beer-home-col>*{order:3}
.beer-home.narrow .beer-home-col>:has(>.beer-wait .beer-wait-row){order:-1}
.beer-home-col{display:flex;flex-direction:column;gap:16px;min-width:0}
.beer-home-card{border:1px solid var(--line);border-radius:14px;background:#fff;padding:15px 18px;display:flex;flex-direction:column;gap:8px;min-width:0;box-shadow:var(--sh)}
.beer-home-card .beer-chip{font-variant-numeric:tabular-nums}
.beer-home-card-hd{display:flex;gap:8px;align-items:center;flex-wrap:wrap;min-width:0}
.beer-home-card-hd>b{font-size:16px}
.beer-home-card-hd .beer-linkbtn{margin-left:auto}
.beer-home-empty{color:var(--ink3);font-size:13px;padding:2px 0}
.beer-home-todo{display:flex;gap:8px;align-items:center;border:1px solid var(--line);border-radius:10px;background:var(--paper);padding:6px 9px;text-align:left;font:inherit;font-size:13px;color:var(--ink);cursor:pointer;min-width:0}
.beer-home-todo:hover{border-color:var(--accent);background:var(--accent-soft)}
.beer-home-todo b{flex:1 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.beer-home-go{flex:none;color:var(--accent-ink);font-size:12px}
.beer-home-brieftitle{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:normal;min-width:0;font-size:15px}
.beer-home-art{display:flex;gap:8px;align-items:center;width:100%;border:0;border-top:1px solid var(--bg);background:none;padding:10px 0;text-align:left;font:inherit;font-size:14px;color:var(--ink);cursor:pointer;min-width:0;border-top-color:var(--line)}
.beer-home-art:first-of-type{border-top:0}
.beer-home-art b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.beer-home-art .beer-bar{flex:0 0 64px;height:4px;background:var(--bg)}
.beer-home-art:hover b{color:var(--accent-ink)}
.beer-home-rec{display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--ink2);border:1px solid var(--line);border-radius:12px;background:#fff;padding:10px 16px;min-width:0;box-shadow:var(--sh)}
.beer-home-rec>b{color:var(--ink)}
.beer-home-rec .beer-bar{flex:0 0 90px}
.beer-home-rec .beer-linkbtn{white-space:nowrap}
.beer-linkbtn:hover{text-decoration:underline;text-underline-offset:3px}
/* 等你处理（#48）：类型图标 + 状态行 + 平台版本状态 + 具体动作 */
.beer-wait{display:flex;flex-direction:column;gap:2px;min-width:0}
.beer-wait-longest{margin-left:auto}
.beer-wait-row{display:flex;gap:10px;padding:12px 0 4px;border-top:0;min-width:0;flex-wrap:nowrap}
.beer-wait-row:first-of-type{border-top:0;padding-top:2px}
.beer-wait-ic{flex:none;width:30px;height:30px;border-radius:9px;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700;background:var(--accent-soft);color:var(--accent-ink)}
.beer-wait-ic.ok{background:#e3f1e7;color:#2f7a48}
.beer-wait-ic.bad{background:var(--bad-soft);color:var(--bad)}
.beer-wait-bd{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.beer-wait-tt{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:normal;min-width:0;font-size:14px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.beer-wait-sub{font-size:12px;color:var(--ink2);overflow-wrap:anywhere}
.beer-wait-sub b{color:var(--bad);font-weight:600}
.beer-wait-plats{display:flex;gap:4px;flex-wrap:wrap;margin-top:3px}
.beer-wait-plat{font-size:11px;border-radius:6px;padding:1px 6px;border:1px solid transparent;color:var(--ink2);background:var(--paper);white-space:nowrap}
.beer-wait-plat.y{border-color:transparent;background:#eef5eb;color:#4f7a4a;padding:1px 6px;font-size:11px}
.beer-wait-plat.n{border-style:dashed;color:var(--ink3)}
.beer-wait-plat.p{border-color:transparent;background:#fbf0d9;color:#b7791f;padding:1px 6px;font-size:11px}
.beer-wait-act{flex:none;align-self:flex-start;margin-top:2px;padding:0 11px}
@media (hover:none){.beer-sched-del,.beer-sched-planbtn,.beer-sched-splan{opacity:1}.beer-sched-planbtn{position:static}}
`

    let scope
    const scopedHeaders = () => scope ? { 'x-beer-vault': scope } : {}

    async function api(method, path, body) {
      try {
        return await request(method, path, body)
      } catch (e) {
        if (e.code === 'vault_changed') pages.clear()
        throw e
      } finally {
        if (method !== 'GET') wrote(path)
      }
    }

    // ---- 页面缓存：cachedPage 取上次的内容（没有就是 undefined），getPage 读最新的 ----

    const cachedPage = key => (pages.scope === scope ? pages.peek(key) : undefined)
    const getPage = (path, key) => (pages.scope === scope
      ? pages.get(path, () => api('GET', path), key) : api('GET', path))

    // 写入后把看过的页面在后台重读一遍，切过去时已经是新的。连续写入只重读一次。
    const REFRESH_DELAY_MS = 300
    const toRefresh = new Set()
    let refreshTimer
    function wrote(path) {
      if (pages.scope !== scope) return
      for (const key of pages.wrote(path)) toRefresh.add(key)
      if (!toRefresh.size) return
      clearTimeout(refreshTimer)
      refreshTimer = setTimeout(() => {
        const keys = [...toRefresh]
        toRefresh.clear()
        if (pages.scope !== scope) return
        for (const key of keys) if (!cachedPage(key)) getPage(key).catch(() => {})
      }, REFRESH_DELAY_MS)
    }

    async function request(method, path, body) {
      const res = await fetch(API + path, {
        method,
        credentials: 'same-origin',
        headers: {
          ...(path === '/vault' ? {} : scopedHeaders()),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        const err = new Error(data?.error?.message || `请求失败（${res.status}）`)
        err.status = res.status
        err.code = data?.error?.code
        err.body = data
        throw err
      }
      return data
    }

    // ---- 搜索结果的共用小函数（标签、时间、把内容放进对话草稿 / 剪贴板） ----

    const IS_MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '')
    const SEARCH_KEY = IS_MAC ? '⌘K' : 'Ctrl+K'
    const KIND_LABELS = { article: '文章', material: '素材', transcript: '文字稿', brief: '选题简报', unknown: '未知之境', rule: '规则', note: '笔记' }
    const MATCHED_LABELS = { title: '命中标题', body: '命中正文', tags: '命中标签', status: '命中状态', type: '命中类型' }

    /** 一条搜索结果的引用文字：路径 + 文字稿时间点 + 命中片段。 */
    function hitReference(hit) {
      const lines = [`参考资料：${hit.path}`]
      if (hit.playAt != null) lines.push(`（文字稿约 ${formatClock(hit.playAt)} 处）`)
      if (hit.snippet) lines.push('> ' + hit.snippet)
      return lines.join('\n')
    }

    function formatClock(seconds) {
      const s = Math.max(0, Math.floor(seconds))
      const h = Math.floor(s / 3600)
      const m = Math.floor((s % 3600) / 60)
      const sec = String(s % 60).padStart(2, '0')
      return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
    }

    /** 复制到剪贴板；宿主不允许剪贴板 API 时退回 textarea + execCommand。 */
    async function copyText(text) {
      try {
        if (globalThis.navigator?.clipboard?.writeText) {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch {}
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = document.execCommand('copy')
        area.remove()
        return ok
      } catch { return false }
    }

    /** 宿主导出的对话输入框；没有可用会话或宿主没开放时返回 null。 */
    function conversationInputOf(sessionId) {
      try {
        const sessions = hostCtx?.sessions ?? (typeof hostCtx?.get === 'function' ? hostCtx.get('sessions') : null)
        if (!sessions || !sessionId || typeof sessions.scope !== 'function') return null
        const scoped = sessions.scope(sessionId)
        const conversation = scoped?.get?.('conversation')
        const input = conversation?.input?.for?.(scoped)
        return typeof input?.setDraft === 'function' ? input : null
      } catch { return null }
    }

    /** 把一段文字接在对话草稿后面（不自动发送）。 */
    function appendToDraft(input, text) {
      const draft = input.state?.getSnapshot?.()?.draft ?? ''
      input.setDraft(draft.trim() ? `${draft}\n\n${text}` : text)
    }

    // 只认当前资料库、同一个工作区、未归档且工作目录仍相符的会话。
    // 订阅工作区与会话列表，用户在 DSH 改目录、归档或删除时随即解除绑定。
    function subscribeOwnership(listener) {
      const offSessions = hostCtx.sessions.list.subscribe(listener)
      const offWorkspaces = hostCtx.workspaces.list.subscribe(listener)
      return () => { offSessions(); offWorkspaces() }
    }

    function ownedSession({ workspaceId, sessionId, workspacePath } = {}) {
      if (!workspaceId || !sessionId || !workspacePath) return null
      const { workspaces, sessions } = hostCtx
      const { items, archivedSessionIds } = workspaces.list.getSnapshot()
      const ws = items.find(w => w.workspaceId === workspaceId)
      if (ws?.path !== workspacePath || !ws.sessionIds.includes(sessionId) || archivedSessionIds.includes(sessionId)) return null
      const env = workspaces.environments.getSnapshot().find(e => e.environmentId === ws.defaultEnvironmentId)
      if (env?.resources[0]?.path !== workspacePath || sessions.list.getSnapshot().byId[sessionId]?.cwd !== workspacePath) return null
      return sessionId
    }

    function useBeerSession(panel, setError) {
      const id = React.useSyncExternalStore(subscribeOwnership, () => ownedSession(panel ?? undefined))
      const [session, setSession] = useState(null)
      // Desktop 可以在还没有会话清单时切到主面板，重开需主动请求一次清单。
      useEffect(() => {
        if (!panel?.sessionId || hostCtx.sessions.list.getSnapshot().phase === 'ready') return
        let active = true
        hostCtx.sessions.refresh().catch(e => { if (active) setError(e.message) })
        return () => { active = false }
      }, [panel?.sessionId, setError])
      useEffect(() => {
        if (!id) return
        const ref = hostCtx.sessions.retain(id, { source: 'beer', facets: { conversation: true } })
        let active = true
        ref.ready.then(() => { if (active) setSession(ref) }, e => { if (active) setError(e.message) })
        return () => { active = false; ref.release(); setSession(null) }
      }, [id, setError])
      return session?.sessionId === id ? session : null
    }

    // 当前会话超过这个 token 数时，对话栏提示可以点「新对话」（11-08 定，issue #28）。
    const LONG_CHAT_TOKENS = 150_000

    /**
     * 宿主给每个会话算的上下文占用（对话框下方圆环用的同一份 contextPressure 数据），
     * 从 sessions.list 快照的 projectionsBySession 里读。拿不到时返回 null，不报错。
     */
    function readContextTokens(sessionId) {
      try {
        const sessions = hostCtx?.sessions ?? (typeof hostCtx?.get === 'function' ? hostCtx.get('sessions') : null)
        const pressure = sessions?.list?.getSnapshot?.()?.projectionsBySession?.[sessionId]?.values?.contextPressure
        const tokens = pressure?.projectedTokens ?? pressure?.pressureTokens
        return Number.isFinite(tokens) ? tokens : null
      } catch { return null }
    }

    function useContextTokens(sessionId) {
      const [tokens, setTokens] = useState(() => sessionId ? readContextTokens(sessionId) : null)
      useEffect(() => {
        const read = () => setTokens(sessionId ? readContextTokens(sessionId) : null)
        read()
        if (!sessionId) return undefined
        let off
        try {
          const sessions = hostCtx?.sessions ?? (typeof hostCtx?.get === 'function' ? hostCtx.get('sessions') : null)
          off = sessions?.list?.subscribe?.(read)
        } catch {}
        return typeof off === 'function' ? off : undefined
      }, [sessionId])
      return tokens
    }

    function useContainerWidth(ref) {
      const [width, setWidth] = useState(1200)
      useEffect(() => {
        const el = ref.current
        if (!el || typeof ResizeObserver !== 'function') return
        const ro = new ResizeObserver(entries => setWidth(entries[0].contentRect.width))
        ro.observe(el)
        return () => ro.disconnect()
      }, [])
      return width
    }

    /** 小下拉菜单：点外面、按 Esc 或选中一项就收起。items：[{ key, label, onClick, disabled }]。 */
    function Menu({ label, title, className, items }) {
      const [open, setOpen] = useState(false)
      const ref = useRef(null)
      useEffect(() => {
        if (!open) return undefined
        const away = e => { if (!ref.current?.contains(e.target)) setOpen(false) }
        document.addEventListener('pointerdown', away)
        return () => document.removeEventListener('pointerdown', away)
      }, [open])
      return h('div', {
        className: 'beer-menu', ref,
        onKeyDown: e => {
          if (e.key !== 'Escape' || !open) return
          e.stopPropagation()
          setOpen(false)
          ref.current?.querySelector('button')?.focus()
        },
      },
        h('button', {
          type: 'button', className, title, 'aria-label': title, 'aria-haspopup': 'menu', 'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        }, h('span', null, label), h('i', { 'aria-hidden': true })),
        open && h('div', { className: 'beer-menu-pop', role: 'menu' }, items.map(item => h('button', {
          key: item.key, type: 'button', role: 'menuitem', disabled: item.disabled, title: item.title,
          onClick: () => { setOpen(false); item.onClick() },
        }, item.label))))
    }

    /** 分页栏：按实际宽度排，放不下的收进「更多」。当前分页总在外面，不出现滚动条。 */
    function TabBar({ tabs, tab, onSelect, canAdd, formOpen, onToggleForm }) {
      const navRef = useRef(null)
      const measureRef = useRef(null)
      const [shown, setShown] = useState(tabs.length)
      const label = t => (t.id === 'home' ? '⌂ ' : '') + t.title
      const names = tabs.map(t => label(t) + (t.custom ? '*' : '')).join('|')

      React.useLayoutEffect(() => {
        const nav = navRef.current
        if (!nav) return undefined
        const GAP = 2
        const fit = () => {
          const style = getComputedStyle(nav)
          const room = nav.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
          const widthOf = el => { const s = getComputedStyle(el); return el.offsetWidth + parseFloat(s.marginLeft) + parseFloat(s.marginRight) + GAP }
          const [more, add, sep, ...cells] = [...measureRef.current.children].map(widthOf)
          const firstCustom = tabs.findIndex(t => t.custom)
          const active = tabs.findIndex(t => t.id === tab)
          // 前 count 个加上当前分页排在一起要多宽
          const need = count => {
            const on = cells.map((_, i) => i < count || i === active)
            const total = cells.reduce((sum, w, i) => sum + (on[i] ? w : 0), 0)
            const custom = firstCustom >= 0 && on.some((v, i) => v && i >= firstCustom)
            return total + (custom ? sep : 0) + (canAdd ? add : 0) + (on.includes(false) ? more : 0)
          }
          let count = cells.length
          while (count > 0 && need(count) > room) count--
          setShown(count)
        }
        fit()
        if (typeof ResizeObserver !== 'function') return undefined
        const ro = new ResizeObserver(fit)
        ro.observe(nav)
        ro.observe(measureRef.current.lastElementChild) // 字体换了宽度也会变
        return () => ro.disconnect()
      }, [names, tab, canAdd])

      const visible = tabs.filter((t, i) => i < shown || t.id === tab)
      const hidden = tabs.filter(t => !visible.includes(t))
      const renderTab = t => h('button', {
        key: t.id, role: 'tab', 'aria-selected': t.id === tab,
        className: 'beer-tab' + (t.id === tab ? ' on' : ''), onClick: () => onSelect(t.id),
        title: t.custom ? `自定义分页 · ${t.folder}` : undefined,
      }, label(t))
      const customTabs = visible.filter(t => t.custom)
      return h('nav', { className: 'beer-tabs', role: 'tablist', ref: navRef },
        h('div', { className: 'beer-tabs-measure', 'aria-hidden': true, ref: measureRef },
          h('span', { className: 'beer-menu' }, h('span', { className: 'beer-tab' }, '更多', h('i'))),
          h('span', { className: 'beer-tab-add' }, '＋'),
          h('span', { className: 'beer-tabs-sep' }),
          // 都按选中时的粗体量，切换分页时不会忽然放不下
          tabs.map(t => h('span', { key: t.id, className: 'beer-tab on' }, label(t)))),
        visible.filter(t => !t.custom).map(renderTab),
        customTabs.length > 0 && h('span', { key: 'sep', className: 'beer-tabs-sep', 'aria-hidden': true }),
        customTabs.map(renderTab),
        hidden.length > 0 && h(Menu, {
          key: 'more', label: '更多', title: '更多分页', className: 'beer-tab',
          items: hidden.map(t => ({ key: t.id, label: t.title, title: t.custom ? `自定义分页 · ${t.folder}` : undefined, onClick: () => onSelect(t.id) })),
        }),
        canAdd && h('button', {
          key: 'add', type: 'button', className: 'beer-tab-add',
          onClick: onToggleForm, 'aria-expanded': formOpen,
          title: '添加自定义分页', 'aria-label': '添加自定义分页',
        }, '＋'))
    }

    // ---- 库访问：分页绑定文件夹的列表 + 预览 / 编辑 / 保存（冲突时只提示，不覆盖） ----

    const fmtTime = iso => {
      try { return new Date(iso).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) } catch { return iso }
    }

    const fmtSize = n => {
      if (!Number.isFinite(n) || n < 0) return '大小未知'
      if (n < 1024) return `${n} B`
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
      return `${(n / 1024 / 1024).toFixed(1)} MB`
    }

    const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i

    /** 图片地址：http(s) 原样用；库里的图片走 /library/asset，按笔记所在文件夹解析。 */
    function imageSrc(target, base) {
      const src = String(target).trim()
      if (/^(https?:|data:image\/)/i.test(src)) return src
      const params = new URLSearchParams({ path: src })
      if (base) params.set('from', base)
      if (scope) params.set('beerVault', scope)
      return `${API}/library/asset?${params}`
    }

    const Connections = React.createContext({})
    function PreviewImage({ src, alt, width }) {
      const { web } = React.useContext(Connections)
      const [failed, setFailed] = useState(false)
      useEffect(() => setFailed(false), [src])
      if (!web && /^https?:/i.test(src)) {
        return h('a', { href: src, className: 'beer-img-missing', target: '_blank', rel: 'noreferrer' }, alt || '查看外链图片')
      }
      if (failed) return h('span', { className: 'beer-img-missing', title: src }, `图片没找到：${alt || src}`)
      return h('img', { src, referrerPolicy: 'no-referrer', alt: alt || '', loading: 'lazy', style: width ? { width: `${width}px` } : undefined, onError: () => setFailed(true) })
    }

    /** ![[文件.png|300]] → { target, width }；不是图片返回 null（当普通双链显示）。 */
    function wikiEmbed(inner) {
      const [target, ...rest] = inner.split('|')
      const clean = target.split('#')[0].trim()
      if (!IMAGE_EXT.test(clean)) return null
      const size = /^(\d+)(x\d+)?$/.exec((rest[rest.length - 1] ?? '').trim())
      return { target: clean, width: size ? Number(size[1]) : undefined, alt: size ? '' : rest.join('|').trim() }
    }

    function renderInline(text, keyBase, base) {
      const out = []
      // <https://…> 是 Markdown 的自动链接：未知之境的参考文献（#92）就这样写，Obsidian 里也能点
      const re = /(`[^`]+`|!\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)|\[[^\]]+\]\((?:https?:[^)\s]+|[^)\s:/]+\.(?:md|srt|txt|json|bin))\)|<https?:\/\/[^\s<>]+>|\*\*[^*]+\*\*|\[\[[^\]]+\]\]|\*[^*\s][^*]*\*)/g
      let last = 0
      let m
      let i = 0
      while ((m = re.exec(text))) {
        if (m.index > last) out.push(text.slice(last, m.index))
        const tok = m[0]
        const key = `${keyBase}-${i++}`
        if (tok.startsWith('`')) out.push(h('code', { key }, tok.slice(1, -1)))
        else if (tok.startsWith('![[')) {
          const embed = wikiEmbed(tok.slice(3, -2))
          out.push(embed
            ? h(PreviewImage, { key, src: imageSrc(embed.target, base), alt: embed.alt || embed.target, width: embed.width })
            : h('span', { key, className: 'beer-wiki' }, tok.slice(3, -2).split('|').pop()))
        } else if (tok.startsWith('![')) {
          const m = /^!\[([^\]]*)\]\(([^)\s]+)/.exec(tok)
          const [alt, size] = m[1].split('|')
          const width = /^\d+$/.test((size ?? '').trim()) ? Number(size.trim()) : undefined
          out.push(h(PreviewImage, { key, src: imageSrc(m[2], base), alt, width }))
        } else if (tok.startsWith('[') && !tok.startsWith('[[')) {
          const m = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok)
          // 同一条素材里的文件从左侧列表打开，这里只显示名字。
          out.push(/^https?:/.test(m[2]) ? h('a', { key, href: m[2], target: '_blank', rel: 'noopener noreferrer' }, m[1])
            : h('span', { key, className: 'beer-wiki', title: m[2] }, m[1]))
        } else if (tok.startsWith('<')) {
          const href = tok.slice(1, -1)
          out.push(h('a', { key, href, target: '_blank', rel: 'noopener noreferrer' }, href))
        } else if (tok.startsWith('**')) out.push(h('strong', { key }, tok.slice(2, -2)))
        else if (tok.startsWith('[[')) out.push(h('span', { key, className: 'beer-wiki' }, tok.slice(2, -2).split('|').pop()))
        else out.push(h('em', { key }, tok.slice(1, -1)))
        last = m.index + tok.length
      }
      if (last < text.length) out.push(text.slice(last))
      return out
    }

    // ---- 编辑器：CodeMirror 6 实时预览（服务端 /client/editor.js 按需加载），加载失败退回纯文字框 ----

    let editorModule = null
    function loadEditorModule() {
      if (!editorModule) {
        editorModule = import(/* webpackIgnore: true */ `${API}/client/editor.js`).catch(e => {
          editorModule = null
          throw e
        })
      }
      return editorModule
    }

    /** 编辑器里粘贴 / 拖入的图片：存到笔记旁边的 images/，返回写进正文的相对路径。 */
    async function uploadAttachment(file, notePath) {
      const params = new URLSearchParams({ from: notePath })
      if (file.name && !/^image\.\w+$/.test(file.name)) params.set('name', file.name) // 截图粘贴时浏览器给的 image.png 不要
      const res = await fetch(`${API}/library/attachment?${params}`, {
        method: 'POST', credentials: 'same-origin', headers: { ...scopedHeaders(), 'content-type': file.type || 'application/octet-stream' }, body: file,
      })
      const data = await res.json().catch(() => ({}))
      wrote('/library/attachment')
      if (!res.ok) throw new Error(data?.error?.message || `图片没有保存成功（${res.status}）`)
      return data.link
    }

    function LiveEditor({ value, onChange, onSave, onError, base, ariaLabel }) {
      const { web } = React.useContext(Connections)
      const hostRef = useRef(null)
      const editorRef = useRef(null)
      const [failed, setFailed] = useState(false)
      const emitted = useRef(value) // 编辑器自己最后报出去的内容
      const callbacks = useRef({ onChange, onSave, onError })
      callbacks.current = { onChange, onSave, onError }

      useEffect(() => {
        let cancelled = false
        loadEditorModule().then(mod => {
          if (cancelled || !hostRef.current) return
          editorRef.current = mod.createLiveEditor({
            parent: hostRef.current,
            doc: value,
            ariaLabel,
            imageUrl: src => !web && /^https?:/i.test(src.trim()) ? 'data:,' : imageSrc(src, base),
            uploadImage: base ? file => uploadAttachment(file, base) : undefined,
            onError: msg => callbacks.current.onError?.(msg),
            onChange: text => { emitted.current = text; callbacks.current.onChange?.(text) },
            onSave: () => callbacks.current.onSave?.(),
          })
        }).catch(() => { if (!cancelled) setFailed(true) })
        return () => {
          cancelled = true
          editorRef.current?.destroy()
          editorRef.current = null
        }
      }, [base, web])

      // 外面换了内容（比如冲突后重新读）才同步进编辑器；自己打字引起的 value 变化不回写
      useEffect(() => {
        if (value === emitted.current) return
        emitted.current = value
        editorRef.current?.setValue(value)
      }, [value])

      if (failed) {
        return h('textarea', {
          className: 'beer-editor', value, spellCheck: false, 'aria-label': ariaLabel,
          onChange: e => onChange(e.target.value),
          onKeyDown: e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); onSave?.() } },
        })
      }
      return h('div', { className: 'beer-editor beer-live', ref: hostRef })
    }

    const LIST_ITEM = /^\s*([-*+]|\d+[.)])\s+/

    // 只做常用的 Markdown 预览（开头属性、标题、段落、列表、引用、代码、粗体、[[链接]]），
    // 全部用 React 元素生成，不插入 HTML。
    function MarkdownPreview({ source, base }) {
      let lines = source.replace(/\r\n?/g, '\n').split('\n')
      const blocks = []
      if (lines[0] === '---') {
        const end = lines.indexOf('---', 1)
        if (end > 0) {
          blocks.push(h('div', { key: 'props', className: 'beer-props' }, lines.slice(1, end).join('\n')))
          lines = lines.slice(end + 1)
        }
      }
      let i = 0
      let k = 0
      while (i < lines.length) {
        const line = lines[i]
        const key = `b${k++}`
        if (/^```/.test(line)) {
          const body = []
          i++
          while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++])
          i++
          blocks.push(h('pre', { key }, body.join('\n')))
          continue
        }
        const head = /^(#{1,6})\s+(.*)$/.exec(line)
        if (head) {
          blocks.push(h('h' + Math.min(head[1].length, 4), { key }, renderInline(head[2], key, base)))
          i++
          continue
        }
        if (LIST_ITEM.test(line)) {
          const ordered = /^\s*\d/.test(line)
          const items = []
          while (i < lines.length && LIST_ITEM.test(lines[i])) {
            items.push(h('li', { key: i }, renderInline(lines[i].replace(LIST_ITEM, ''), `${key}-${i}`, base)))
            i++
          }
          blocks.push(h(ordered ? 'ol' : 'ul', { key }, items))
          continue
        }
        if (/^>\s?/.test(line)) {
          const body = []
          while (i < lines.length && /^>\s?/.test(lines[i])) body.push(lines[i++].replace(/^>\s?/, ''))
          blocks.push(h('blockquote', { key }, renderInline(body.join(' '), key, base)))
          continue
        }
        if (!line.trim()) { i++; continue }
        const para = []
        while (i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|>)/.test(lines[i]) && !LIST_ITEM.test(lines[i])) para.push(lines[i++])
        blocks.push(h('p', { key }, renderInline(para.join(' '), key, base)))
      }
      return h('div', { className: 'beer-prev' }, blocks.length ? blocks : h('p', { className: 'beer-muted' }, '（空文件）'))
    }

    const folderPage = path => '/library/folder?path=' + encodeURIComponent(path)

    function LibraryView({ folder, tabId, tabTitle, narrow, onError, openRequest }) {
      const [dir, setDir] = useState(folder)
      const [listing, setListing] = useState(() => cachedPage(folderPage(folder)) ?? null)
      const [doc, setDoc] = useState(null) // { path, content, version, modifiedAt, openedAt }
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState('')
      const [conflict, setConflict] = useState(null) // { current: { version, modifiedAt } | null }
      const [saving, setSaving] = useState(false)
      const [localInput, setLocalInput] = useState('')
      const [localResults, setLocalResults] = useState(null)
      const [localBusy, setLocalBusy] = useState(false)
      const localToken = useRef(0)
      const handledOpen = useRef(null)

      const loadDir = useCallback(async path => {
        try {
          setListing(await getPage(folderPage(path)))
          setDir(path)
        } catch (e) { onError(e.message) }
      }, [onError])
      useEffect(() => { loadDir(folder) }, [folder, loadDir])

      const dirty = editing && doc && draft !== doc.content
      const leaveEditor = () => !dirty || window.confirm('还有没保存的改动，确定放弃吗？')

      // 每次打开都重新读，拿到最新内容和版本标记（同一个文件正在编辑时不打断）。
      const openFile = async path => {
        if (editing && doc?.path === path) return
        if (!leaveEditor()) return
        try {
          const d = await api('GET', '/library/file?path=' + encodeURIComponent(path))
          setDoc({ ...d, openedAt: new Date().toISOString() })
          setEditing(false)
          setConflict(null)
        } catch (e) {
          if (e.code === 'not_found') { setDoc(null); setEditing(false); setConflict(null); loadDir(dir) }
          onError(e.message)
        }
      }

      const startEdit = () => { setDraft(doc.content); setEditing(true); setConflict(null) }
      // 取消编辑后重新读一次文件，冲突时预览显示的是别处改过之后的内容。
      const cancelEdit = () => {
        if (!leaveEditor()) return
        setEditing(false)
        const path = doc.path
        setConflict(null)
        api('GET', '/library/file?path=' + encodeURIComponent(path))
          .then(d => setDoc({ ...d, openedAt: new Date().toISOString() }))
          .catch(e => {
            if (e.code === 'not_found') { setDoc(null); loadDir(dir) }
            onError(e.message)
          })
      }

      const save = async () => {
        if (!doc || saving) return
        setSaving(true)
        try {
          const r = await api('PUT', '/library/file', { path: doc.path, content: draft, baseVersion: doc.version })
          setDoc({ ...doc, content: draft, version: r.version, modifiedAt: r.modifiedAt, openedAt: new Date().toISOString() })
          setEditing(false)
          setConflict(null)
          onError('')
        } catch (e) {
          if (e.code === 'edit_conflict') setConflict({ current: e.body?.current ?? null })
          else onError(e.message)
        } finally { setSaving(false) }
      }

      // 从搜索结果打开：先把所在文件夹列出来（面包屑跟上），再读文件。
      const loadNoteAt = async (path, keepSearch = false) => {
        if (!leaveEditor()) return
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : folder
        try {
          const [nextListing, nextDoc] = await Promise.all([
            api('GET', '/library/folder?path=' + encodeURIComponent(parent)),
            api('GET', '/library/file?path=' + encodeURIComponent(path)),
          ])
          setListing(nextListing)
          setDir(parent)
          setDoc({ ...nextDoc, openedAt: new Date().toISOString() })
          setEditing(false)
          setConflict(null)
          if (!keepSearch) setLocalInput('')
        } catch (e) {
          if (e.code === 'not_found') { setDoc(null); setEditing(false); setConflict(null); loadDir(dir) }
          onError(e.message)
        }
      }

      useEffect(() => {
        if (!openRequest || handledOpen.current === openRequest.nonce) return
        handledOpen.current = openRequest.nonce
        loadNoteAt(openRequest.path)
      }, [openRequest])

      // 本页搜索：输入停下来 250 毫秒后查询，scope 限定当前分页；清空恢复原列表。
      const runLocalSearch = useCallback(async query => {
        const token = ++localToken.current
        setLocalBusy(true)
        try {
          const result = await api('GET', '/search?q=' + encodeURIComponent(query) + '&scope=' + encodeURIComponent(tabId))
          if (localToken.current === token) setLocalResults(result)
        } catch (e) {
          if (localToken.current === token) setLocalResults({ query, total: 0, groups: [], error: e.message })
        } finally {
          if (localToken.current === token) setLocalBusy(false)
        }
      }, [tabId])
      useEffect(() => {
        const query = localInput.trim()
        if (!query) { localToken.current++; setLocalResults(null); setLocalBusy(false); return }
        const timer = setTimeout(() => runLocalSearch(query), 250)
        return () => clearTimeout(timer)
      }, [localInput, runLocalSearch])

      // 删除 = 移到库里的 .trash，先确认；删完刷新列表，正在看的东西跟着清掉。
      const trashEntry = async entry => {
        const affectsDoc = doc && (doc.path === entry.path || doc.path.startsWith(entry.path + '/'))
        if (affectsDoc && !leaveEditor()) return
        if (!window.confirm(`把「${entry.name}」移到回收站？之后可以在回收站里恢复。`)) return
        try {
          await api('POST', '/library/trash', { path: entry.path })
          if (affectsDoc) {
            setDoc(null)
            setEditing(false)
            setConflict(null)
          }
          if (dir === entry.path || dir.startsWith(entry.path + '/')) loadDir(folder)
          else loadDir(dir)
          onError('')
        } catch (e) { onError(e.message) }
      }

      const crumbs = []
      if (dir !== folder && dir.startsWith(folder + '/')) {
        const rel = dir.slice(folder.length + 1).split('/')
        crumbs.push(h('button', { key: 'root', onClick: () => loadDir(folder) }, folder.split('/').pop()))
        rel.forEach((name, idx) => {
          const target = folder + '/' + rel.slice(0, idx + 1).join('/')
          crumbs.push(h('span', { key: 's' + idx }, '/'))
          crumbs.push(idx === rel.length - 1 ? h('b', { key: target }, name) : h('button', { key: target, onClick: () => loadDir(target) }, name))
        })
      } else if (dir === folder) crumbs.push(h('b', { key: 'root' }, folder))
      else crumbs.push(h('b', { key: 'outside', title: dir }, dir)) // 打开的是分页文件夹之外的文件，面包屑原样显示路径

      const entries = listing?.entries ?? []
      const hint = text => h('div', { className: 'beer-muted', style: { padding: '0 8px' } }, text)
      const localGroups = localResults?.groups ?? []
      const localCount = localGroups.reduce((sum, group) => sum + group.hits.length, 0)
      const list = h('div', { className: 'beer-pane beer-list' },
        localInput.trim()
          ? h('div', { className: 'beer-crumbs' },
            h('b', null, `本页搜索：${localInput.trim()}`),
            h('span', null, localBusy ? ' · 搜索中…' : localResults ? ` · ${localCount} 条` : ''))
          : h('div', { className: 'beer-crumbs', title: dir }, crumbs),
        localInput.trim()
          ? (localBusy && !localResults ? hint('搜索中…')
            : localResults?.error ? hint(localResults.error)
              : !localCount ? hint('本页没有命中。')
                : localGroups.map(group => [
                  h('div', { key: group.tabId + '-h', className: 'beer-sr-group' }, `${group.title} · ${group.hits.length}`),
                  ...group.hits.map(hit => h('button', {
                    key: hit.path,
                    className: 'beer-item' + (doc?.path === hit.path ? ' on' : ''),
                    title: hit.path,
                    onClick: () => loadNoteAt(hit.path, true),
                  }, h('span', null, hit.title))),
                ]))
          : !listing ? hint('加载中…')
            : !listing.exists ? hint(`库里还没有「${dir}」这个文件夹。`)
              : !entries.length ? hint('这个文件夹是空的。')
                : entries.map(e => {
                  const md = e.kind === 'file' && /\.md$/i.test(e.name)
                  return h('div', { key: e.path, className: 'beer-row' },
                    h('button', {
                      className: 'beer-item' + (doc?.path === e.path ? ' on' : ''),
                      disabled: e.kind === 'file' && !md,
                      title: e.kind === 'file' && !md ? `${e.name}（只能打开 Markdown 文件）` : e.name,
                      onClick: () => (e.kind === 'folder' ? loadDir(e.path) : openFile(e.path)),
                    }, h('span', null, e.kind === 'folder' ? '▸ ' + e.name : e.name)),
                    h('button', {
                      className: 'beer-btn ghost beer-del',
                      title: `把「${e.name}」移到回收站`,
                      'aria-label': `移到回收站：${e.name}`,
                      onClick: () => trashEntry(e),
                    }, '删除'))
                }))

      let pane
      if (!doc) pane = h('div', { className: 'beer-pane beer-doc' }, h('div', { className: 'beer-prev beer-muted' }, '从左边选一个 Markdown 文件预览。'))
      else {
        const name = doc.path.split('/').pop()
        pane = h('div', { className: 'beer-pane beer-doc' },
          h('div', { className: 'beer-doc-hd' },
            h('b', { title: doc.path }, name),
            editing && h('span', { className: 'beer-chip' }, dirty ? '编辑中 · 未保存' : '编辑中'),
            conflict && h('span', { className: 'beer-chip bad' }, '冲突'),
            editing
              ? [h('button', { key: 'c', className: 'beer-btn', onClick: cancelEdit }, '取消'),
                h('button', { key: 's', className: 'beer-btn pri', onClick: save, disabled: saving }, saving ? '保存中…' : '保存 ⌘S')]
              : h('button', { className: 'beer-btn pri', onClick: startEdit }, '编辑')),
          conflict && h('div', { className: 'beer-conflict', role: 'alert' },
            h('b', null, conflict.current ? '这个文件在别处被改过，没有保存' : '这个文件在别处被删掉了，没有保存'),
            h('div', null, conflict.current
              ? `你 ${fmtTime(doc.openedAt)} 打开它；之后它在 ${fmtTime(conflict.current.modifiedAt)} 被别处（例如 Obsidian）修改。`
              : `你 ${fmtTime(doc.openedAt)} 打开它之后，它被移走或删除了。`),
            h('div', { className: 'beer-muted' }, '原文件没有被覆盖，你的改动还在下面的编辑框里。冲突后怎么处理（合并、覆盖、放弃、另存副本）还没定，这一版只提示。')),
          editing
            ? h(LiveEditor, { value: draft, onChange: setDraft, onSave: save, onError, base: doc.path, ariaLabel: `编辑 ${name}` })
            : h(MarkdownPreview, { source: doc.content, base: doc.path }))
      }

      return h('div', { className: 'beer-libwrap' },
        h('div', { className: 'beer-libsearch' },
          h('input', {
            value: localInput,
            placeholder: '只搜本页…',
            'aria-label': `在「${tabTitle || '本页'}」里搜索`,
            onChange: e => setLocalInput(e.target.value),
            onKeyDown: e => { if (e.key === 'Escape' && localInput) { e.stopPropagation(); setLocalInput('') } },
          }),
          localInput && h('button', { className: 'beer-btn ghost', onClick: () => setLocalInput('') }, '清空')),
        h('div', { className: 'beer-lib' + (narrow ? ' narrow' : '') }, list, pane))
    }

    // 顶栏搜索浮层：⌘K 聚焦顶栏输入框，回车打开这里；结果按分页分组，命中处高亮。
    function Highlighted({ text, ranges }) {
      if (!ranges?.length) return text
      const parts = []
      let last = 0
      ranges.forEach((range, i) => {
        if (range.start > last) parts.push(text.slice(last, range.start))
        parts.push(h('mark', { key: i }, text.slice(range.start, range.end)))
        last = range.end
      })
      if (last < text.length) parts.push(text.slice(last))
      return h(React.Fragment, null, ...parts)
    }

    function SearchOverlay({ initialQuery, onClose, onOpen, onAttach, onAskAI, onPlayFrom }) {
      const [text, setText] = useState(initialQuery || '')
      const [includeTrash, setIncludeTrash] = useState(false)
      const [results, setResults] = useState(null) // { query, total, groups } | 带 error
      const [busy, setBusy] = useState(false)
      const [selected, setSelected] = useState(0)
      const [rebuild, setRebuild] = useState(null) // null | { busy } | { text }
      const inputRef = useRef(null)
      const searched = useRef(null)

      useEffect(() => { inputRef.current?.focus() }, [])

      const flat = []
      for (const group of results?.groups ?? []) for (const hit of group.hits) flat.push({ hit, groupTitle: group.title })

      const run = useCallback(async (query, withTrash) => {
        const q = query.trim()
        if (!q) { setResults({ query: '', total: 0, groups: [] }); searched.current = ''; return }
        setBusy(true)
        try {
          const page = await api('GET', '/search?q=' + encodeURIComponent(q) + (withTrash ? '&includeTrash=1' : ''))
          setResults(page)
          searched.current = page.query
          setSelected(0)
        } catch (e) {
          setResults({ query: q, total: 0, groups: [], error: e.message })
        } finally { setBusy(false) }
      }, [])

      // 顶栏里已经输入了词再按回车：直接带着它搜一次。
      useEffect(() => {
        const q = (initialQuery || '').trim()
        if (q) run(q, false)
      }, [])

      const onKeyDown = e => {
        if (e.nativeEvent?.isComposing || e.keyCode === 229) return // 中文输入法组字时不抢回车
        if (e.key === 'Escape') { e.preventDefault(); onClose(); return }
        if (e.key === 'ArrowDown') { e.preventDefault(); setSelected(i => Math.min(i + 1, Math.max(0, flat.length - 1))); return }
        if (e.key === 'ArrowUp') { e.preventDefault(); setSelected(i => Math.max(i - 1, 0)); return }
        if (e.key === 'Enter') {
          e.preventDefault()
          if (busy) return
          const query = text.trim()
          if (results && searched.current === query && flat.length) {
            onOpen(flat[Math.min(selected, flat.length - 1)].hit)
            return
          }
          run(query, includeTrash)
        }
      }

      const toggleTrash = e => {
        const next = e.target.checked
        setIncludeTrash(next)
        if (searched.current) run(searched.current, next)
      }

      const rebuildCache = async () => {
        setRebuild({ busy: true })
        inputRef.current?.focus() // 按钮禁用后会丢焦点，Esc 和方向键就失灵了
        try {
          const { files, ms } = await api('POST', '/search/rebuild')
          setRebuild({ text: `已重新读取 ${files} 个文件，用时 ${ms} 毫秒` })
          if (searched.current) await run(searched.current, includeTrash)
        } catch (e) { setRebuild({ text: e.message }) }
      }

      return h('div', {
        className: 'beer-overlay', 'data-dsh-no-drag': '', onKeyDown,
        onClick: e => { if (e.target === e.currentTarget) onClose() },
      },
      h('div', { className: 'beer-modal', role: 'dialog', 'aria-label': '搜索资料库' },
        h('div', { className: 'beer-searchhd' },
          h('span', { className: 'beer-muted' }, '⌕'),
          h('input', {
            ref: inputRef, value: text, 'aria-label': '搜索关键词',
            placeholder: '搜索整个库，或输入 #标签、状态:成稿、类型:链接',
            onChange: e => {
              setText(e.target.value)
              if (!e.target.value.trim()) { setResults(null); searched.current = null }
            },
          }),
          h('span', { className: 'beer-muted' }, busy ? '搜索中…' : results ? `共 ${results.total} 条` : ''),
          h('label', { className: 'beer-muted', style: { display: 'flex', gap: 4, alignItems: 'center' } },
            h('input', { type: 'checkbox', checked: includeTrash, onChange: toggleTrash }),
            '包括回收站')),
        h('div', { className: 'beer-sr' },
          !results && h('div', { className: 'beer-muted', style: { padding: '12px 10px' } },
            `输入关键词或条件，回车搜索；${SEARCH_KEY} 打开搜索，Esc 关闭。`),
          results?.error && h('div', { className: 'beer-err', style: { margin: '8px 10px' } }, results.error),
          results && !results.error && !results.total && h('div', { className: 'beer-muted', style: { padding: '12px 10px' } },
            '没有找到。试试更短的关键词，或者让 AI 在库里按意思找。'),
          (results?.groups ?? []).map(group => [
            h('div', { key: group.tabId + '-g', className: 'beer-sr-group' }, `${group.title} · ${group.hits.length}`),
            ...group.hits.map(hit => {
              const index = flat.findIndex(item => item.hit.path === hit.path && item.hit.tabId === hit.tabId)
              return h('div', {
                key: hit.path,
                className: 'beer-hit' + (index === selected ? ' on' : ''),
                role: 'option', tabIndex: -1, 'aria-selected': index === selected,
                onClick: () => onOpen(hit),
                onMouseEnter: () => setSelected(index),
              },
              h('div', { className: 'beer-hit-t' },
                h('b', null, hit.title),
                h('span', { className: 'beer-chip' }, KIND_LABELS[hit.kind] ?? '笔记'),
                onPlayFrom && hit.playAt != null && h('button', {
                  type: 'button',
                  className: 'beer-playchip',
                  title: `从文字稿 ${formatClock(hit.playAt)} 处开始播放`,
                  onClick: e => { e.stopPropagation(); onPlayFrom(hit) },
                }, `▶ ${formatClock(hit.playAt)}`),
                h('span', { className: 'beer-muted' },
                  (hit.matchedIn ?? []).map(field => MATCHED_LABELS[field]).filter(Boolean).join(' · '))),
              hit.snippet && h('div', { className: 'beer-hit-s' }, h(Highlighted, { text: hit.snippet, ranges: hit.highlights })),
              h('div', { className: 'beer-hit-act' },
                h('span', { className: 'beer-muted', style: { fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } }, hit.path),
                h('button', { onClick: e => { e.stopPropagation(); onAttach(hit) } }, '附到对话')))
            }),
          ])),
        h('div', { className: 'beer-searchft' },
          h('span', null, h('span', { className: 'beer-kbd' }, '↑↓'), ' 选择'),
          h('span', null, h('span', { className: 'beer-kbd' }, '↵'), ' 在工作台打开'),
          h('span', null, h('span', { className: 'beer-kbd' }, 'Esc'), ' 关闭'),
          h('button', {
            type: 'button', className: 'beer-linkbtn', style: { marginLeft: 0, fontSize: 'inherit', color: 'inherit' },
            title: '清掉搜索缓存，重新读取整个资料库', disabled: rebuild?.busy, onClick: rebuildCache,
            onKeyDown: e => { if (e.key === 'Enter') e.stopPropagation() }, // 回车是点按钮，不是打开选中的结果
          }, rebuild?.busy ? '重建中…' : '重建搜索'),
          rebuild?.text && h('span', { role: 'status' }, rebuild.text),
          h('button', { className: 'beer-linkbtn', onClick: () => onAskAI(text) }, '找不到？让 AI 在库里找 →'))))
    }

    // 自定义分页的「条目列表」样式：只读浏览，文件夹在前、可进入，Markdown 点开预览，不做编辑器。
    function EntryListView({ folder, tabId, tabTitle, onError, openRequest }) {
      const [dir, setDir] = useState(folder)
      const [listing, setListing] = useState(() => cachedPage(folderPage(folder)) ?? null)
      const [doc, setDoc] = useState(null)
      const [localInput, setLocalInput] = useState('')
      const [localResults, setLocalResults] = useState(null)
      const [localBusy, setLocalBusy] = useState(false)
      const localToken = useRef(0)
      const handledOpen = useRef(null)

      const loadDir = useCallback(async path => {
        // 先关掉预览再读列表：列表读回来之前点开的文件不能被关掉。
        setDoc(null)
        try {
          setListing(await getPage(folderPage(path)))
          setDir(path)
        } catch (e) { onError(e.message) }
      }, [onError])
      useEffect(() => { loadDir(folder) }, [folder, loadDir])

      const openFile = async path => {
        try { setDoc(await api('GET', '/library/file?path=' + encodeURIComponent(path))) }
        catch (e) { onError(e.message) }
      }

      // 从顶栏搜索打开这个分页里的文件：只影响右侧预览，不打断文件夹列表。
      useEffect(() => {
        if (!openRequest || handledOpen.current === openRequest.nonce) return
        handledOpen.current = openRequest.nonce
        openFile(openRequest.path)
      }, [openRequest])

      // 本页搜索：和笔记样式一样只搜当前分页绑定的文件夹。
      const runLocalSearch = useCallback(async query => {
        const token = ++localToken.current
        setLocalBusy(true)
        try {
          const result = await api('GET', '/search?q=' + encodeURIComponent(query) + '&scope=' + encodeURIComponent(tabId))
          if (localToken.current === token) setLocalResults(result)
        } catch (e) {
          if (localToken.current === token) setLocalResults({ query, total: 0, groups: [], error: e.message })
        } finally {
          if (localToken.current === token) setLocalBusy(false)
        }
      }, [tabId])
      useEffect(() => {
        const query = localInput.trim()
        if (!query) { localToken.current++; setLocalResults(null); setLocalBusy(false); return }
        const timer = setTimeout(() => runLocalSearch(query), 250)
        return () => clearTimeout(timer)
      }, [localInput, runLocalSearch])

      const crumbs = []
      if (dir !== folder) {
        const rel = dir.slice(folder.length + 1).split('/')
        crumbs.push(h('button', { key: 'root', onClick: () => loadDir(folder) }, folder.split('/').pop()))
        rel.forEach((name, idx) => {
          const target = folder + '/' + rel.slice(0, idx + 1).join('/')
          crumbs.push(h('span', { key: 's' + idx }, '/'))
          crumbs.push(idx === rel.length - 1 ? h('b', { key: target }, name) : h('button', { key: target, onClick: () => loadDir(target) }, name))
        })
      } else crumbs.push(h('b', { key: 'root' }, folder))

      const entries = listing?.entries ?? []
      const hint = text => h('div', { className: 'beer-muted' }, text)
      const searching = !!localInput.trim()
      const localGroups = localResults?.groups ?? []
      const localCount = localGroups.reduce((sum, group) => sum + group.hits.length, 0)
      const grid = searching
        ? (localBusy && !localResults ? hint('搜索中…')
          : localResults?.error ? hint(localResults.error)
            : !localCount ? hint('本页没有命中。')
              : h('div', { className: 'beer-grid' }, localGroups.flatMap(group => group.hits.map(hit => h('button', {
                key: hit.path,
                className: 'beer-tile' + (doc?.path === hit.path ? ' on' : ''),
                title: hit.path,
                onClick: () => openFile(hit.path),
              },
                h('b', null, hit.title),
                h('small', null, `${group.title} · ${(MATCHED_LABELS[hit.matchedIn[0]] ?? '命中')}`))))))
        : !listing ? hint('加载中…')
          : !listing.exists ? hint(`库里还没有「${dir}」这个文件夹。`)
            : !entries.length ? hint('这个文件夹是空的。')
              : h('div', { className: 'beer-grid' }, entries.map(e => {
                const md = e.kind === 'file' && /\.md$/i.test(e.name)
                return h('button', {
                  key: e.path,
                  className: 'beer-tile' + (doc?.path === e.path ? ' on' : ''),
                  disabled: e.kind === 'file' && !md,
                  title: e.kind === 'file' && !md ? `${e.name}（只能预览 Markdown 文件）` : e.path,
                  onClick: () => (e.kind === 'folder' ? loadDir(e.path) : openFile(e.path)),
                },
                  h('b', null, (e.kind === 'folder' ? '▸ ' : '') + e.name),
                  h('small', null, e.kind === 'folder' ? '文件夹' : md ? 'Markdown · ' + fmtTime(e.modifiedAt) : '不能预览'))
              }))

      return h('div', { className: 'beer-grid-view' },
        h('div', { className: 'beer-libsearch' },
          h('input', {
            value: localInput,
            placeholder: '只搜本页…',
            'aria-label': `在「${tabTitle || '本页'}」里搜索`,
            onChange: e => setLocalInput(e.target.value),
            onKeyDown: e => { if (e.key === 'Escape' && localInput) { e.stopPropagation(); setLocalInput('') } },
          }),
          localInput && h('button', { className: 'beer-btn ghost', onClick: () => setLocalInput('') }, '清空')),
        searching
          ? h('div', { className: 'beer-crumbs' },
            h('b', null, `本页搜索：${localInput.trim()}`),
            h('span', null, localBusy ? ' · 搜索中…' : localResults ? ` · ${localCount} 条` : ''))
          : h('div', { className: 'beer-crumbs', title: dir }, crumbs),
        grid,
        doc && h('div', { className: 'beer-pane beer-doc' },
          h('div', { className: 'beer-doc-hd' },
            h('b', { title: doc.path }, doc.path.split('/').pop()),
            h('button', { className: 'beer-btn', onClick: () => setDoc(null) }, '关闭预览')),
          h(MarkdownPreview, { source: doc.content, base: doc.path })))
    }

    // 「＋」新建自定义分页的小表单；文件夹可以填库里还不存在的路径，服务端会校验。
    function TabForm({ onCreate, onCancel }) {
      const [title, setTitle] = useState('')
      const [folder, setFolder] = useState('')
      const [style, setStyle] = useState('note')
      const [err, setErr] = useState('')
      const [busy, setBusy] = useState(false)

      const submit = async e => {
        e.preventDefault()
        if (busy) return
        if (!title.trim()) { setErr('标题不能为空'); return }
        if (!folder.trim()) { setErr('文件夹必须填库内的相对路径'); return }
        setBusy(true)
        try {
          const tab = await api('POST', '/panel/tabs', { title: title.trim(), folder: folder.trim(), style })
          await onCreate(tab)
        } catch (e) {
          setErr(e.message)
        } finally { setBusy(false) }
      }

      return h('form', { className: 'beer-tab-form', onSubmit: submit },
        h('label', null, '标题',
          h('input', {
            value: title, maxLength: 40, autoFocus: true, placeholder: '例如 读书笔记',
            onChange: e => setTitle(e.target.value), 'aria-label': '新分页标题',
          })),
        h('label', null, '库内文件夹',
          h('input', {
            value: folder, placeholder: '例如 内容库/读书笔记',
            onChange: e => setFolder(e.target.value), 'aria-label': '新分页文件夹',
          })),
        h('label', null, '样式',
          h('select', { value: style, onChange: e => setStyle(e.target.value), 'aria-label': '新分页样式' },
            h('option', { value: 'note' }, '笔记'),
            h('option', { value: 'list' }, '条目列表'))),
        h('div', { className: 'acts' },
          h('button', { type: 'button', className: 'beer-btn', onClick: onCancel }, '取消'),
          h('button', { type: 'submit', className: 'beer-btn pri', disabled: busy }, busy ? '创建中…' : '创建分页')),
        err && h('div', { className: 'beer-err', role: 'alert' }, err),
        h('div', { className: 'beer-muted' }, '文件夹用 / 分隔，可以填库里还没有的文件夹；创建分页不会新建或删除任何文件。'))
    }

    // ---- 文章分页：按状态筛选、新建、改状态 / 改标题、归档、删除、叫 AI 帮手 ----
    // 主稿正文由用户自己写；这里改状态只动开头属性，改标题只动正文第一个 # 行。
    const ARTICLE_FILTERS = [['', '全部'], ['选题', '选题'], ['草稿', '草稿'], ['成稿', '成稿'], ['已确认', '已确认'], ['已发布', '已发布'], ['已归档', '已归档']]
    const MANUAL_ARTICLE_STATUSES = ['选题', '草稿', '成稿']
    const ARTICLES_ARCHIVE = '内容库/文章/_归档'
    const ASSIST_KINDS = [['outline', '列提纲'], ['facts', '查事实'], ['counter', '提反对意见'], ['titles', '拟标题']]

    function firstHeading(content) {
      const m = /^#\s+(.+)$/m.exec(content || '')
      return m ? m[1].trim() : ''
    }

    /** 平台版本文件预览：frontmatter 由面板单独显示，这里只给正文。 */
    function withoutFrontmatter(content) {
      const text = content || ''
      if (!text.startsWith('---')) return text
      const end = text.indexOf('\n---', 3)
      return end < 0 ? text : text.slice(end + 4).replace(/^\n/, '')
    }

    // 把 prompt 追加到宿主对话草稿（用户自己发送）；拿不到会话或输入框时返回 false，由调用方退回剪贴板。
    function insertIntoDraft(sessionId, prompt) {
      const input = conversationInputOf(sessionId)
      if (!input) return false
      try { appendToDraft(input, prompt); return true } catch { return false }
    }

    function ArticlesView({ sessionId, narrow, onError, openRequest }) {
      const { opencode } = React.useContext(Connections)
      const [filter, setFilter] = useState('')
      const [articles, setArticles] = useState(() => cachedPage('/articles')?.articles ?? null)
      const [selectedPath, setSelectedPath] = useState(null)
      const [doc, setDoc] = useState(null) // { path, content, version, modifiedAt, openedAt }
      const [newTitle, setNewTitle] = useState('')
      const [titleDraft, setTitleDraft] = useState(null)
      const [editing, setEditing] = useState(false)
      const [bodyDraft, setBodyDraft] = useState('')
      const [busy, setBusy] = useState(false)
      const [hint, setHint] = useState('')
      const [assistPrompt, setAssistPrompt] = useState('')
      const [versions, setVersions] = useState(null) // 成稿的平台版本列表
      const [versionsBusy, setVersionsBusy] = useState(false)
      const [versionPreview, setVersionPreview] = useState(null) // { platform, path, content }
      const [versionDiff, setVersionDiff] = useState(null) // { platform, added, removed }
      const [hardWarnings, setHardWarnings] = useState([]) // 生成后硬规则检查的提醒
      const [hardCheckError, setHardCheckError] = useState('')

      const wanted = useRef('')
      const load = useCallback(async f => {
        const path = '/articles' + (f ? '?status=' + encodeURIComponent(f) : '')
        wanted.current = path
        const cached = cachedPage(path)
        if (cached) setArticles(cached.articles)
        try {
          const data = await getPage(path)
          if (wanted.current === path) setArticles(data.articles)
          return data.articles
        } catch (e) { onError(e.message); return [] }
      }, [onError])
      useEffect(() => { load(filter) }, [filter, load])

      const loadVersions = useCallback(async path => {
        try {
          const data = await api('GET', '/articles/versions?path=' + encodeURIComponent(path))
          setVersions(data.versions)
        } catch (e) {
          setVersions([])
          onError(e.message)
        }
      }, [onError])

      // 搜索浮层按「文章」分页打开某条结果：切到对应筛选并加载那一份文件。
      useEffect(() => {
        const path = openRequest?.path
        if (!path) return
        let cancelled = false
        setFilter(path.startsWith(ARTICLES_ARCHIVE + '/') ? '已归档' : '')
        ;(async () => {
          try {
            const d = await api('GET', '/library/file?path=' + encodeURIComponent(path))
            if (cancelled) return
            setSelectedPath(path)
            setDoc({ ...d, openedAt: new Date().toISOString() })
            setTitleDraft(null)
            setEditing(false)
            setHint('')
            setAssistPrompt('')
            onError('')
          } catch (e) { if (!cancelled) onError(e.message) }
        })()
        return () => { cancelled = true }
      }, [openRequest, onError])

      const article = articles?.find(a => a.path === selectedPath) ?? null
      const currentStatus = article?.status ?? ''
      const locked = currentStatus === '已确认' || currentStatus === '已发布'
      const canManual = MANUAL_ARTICLE_STATUSES.includes(currentStatus)
      const shownTitle = doc ? (firstHeading(doc.content) || article?.title || '') : ''

      // 成稿才显示平台版本；主稿重新读入或保存后（版本标记变了）也刷新一次。
      useEffect(() => {
        setVersionPreview(null)
        setVersionDiff(null)
        setVersions(null)
        setHardWarnings([])
        setHardCheckError('')
        if (doc && currentStatus === '成稿') loadVersions(doc.path)
      }, [doc?.path, doc?.version, currentStatus, loadVersions])

      const openArticle = async item => {
        if (editing && !window.confirm('还有没保存的改动，确定放弃吗？')) return
        try {
          const d = await api('GET', '/library/file?path=' + encodeURIComponent(item.path))
          setSelectedPath(item.path)
          setDoc({ ...d, openedAt: new Date().toISOString() })
          setTitleDraft(null)
          setEditing(false)
          setHint('')
          setAssistPrompt('')
          onError('')
        } catch (e) {
          onError(e.message)
          await load(filter)
        }
      }

      const reloadDoc = async path => {
        try {
          const d = await api('GET', '/library/file?path=' + encodeURIComponent(path))
          setDoc({ ...d, openedAt: new Date().toISOString() })
          return d
        } catch (e) { onError(e.message); return null }
      }

      const refresh = async path => {
        const list = await load(filter)
        const item = list.find(a => a.path === path)
        if (item) {
          setSelectedPath(item.path)
          await reloadDoc(item.path)
        } else {
          setSelectedPath(null)
          setDoc(null)
        }
        return item
      }

      const create = async e => {
        e.preventDefault()
        if (busy) return
        if (editing && !window.confirm('还有没保存的改动，确定放弃吗？')) return
        const title = newTitle.trim()
        if (!title) { onError('文章标题不能为空'); return }
        setBusy(true)
        try {
          const created = await api('POST', '/articles', { title })
          setNewTitle('')
          setFilter('')
          await load('')
          const d = await api('GET', '/library/file?path=' + encodeURIComponent(created.path))
          setSelectedPath(created.path)
          setDoc({ ...d, openedAt: new Date().toISOString() })
          setTitleDraft(null)
          setEditing(false)
          setAssistPrompt('')
          setHint('已新建并打开。正文由你自己写。')
          onError('')
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      // 改状态 / 改标题 / 归档 / 删除都会重新读文件，编辑中的正文草稿会丢；先让用户保存或取消。
      const requireNotEditing = () => {
        if (!editing) return true
        onError('正在编辑正文：先保存或取消，再改状态、标题、归档或删除。')
        return false
      }

      // 切到「成稿」时先问一句：确认了才顺手生成平台版本，绝不自动生成。
      const changeStatus = async status => {
        if (!doc || !article || busy || status === article.status) return
        if (!requireNotEditing()) return
        const wantGenerate = opencode && status === '成稿' ? window.confirm('状态改为成稿。要现在生成平台版本吗？不生成也不影响主稿。') : false
        setBusy(true)
        try {
          const res = await api('POST', '/articles/status', { path: doc.path, status, baseVersion: doc.version })
          await refresh(doc.path)
          if (res.askGeneratePlatformVersions) {
            if (wantGenerate) await generateVersions(undefined, doc.path)
            else setHint('状态已改成成稿。')
          } else {
            setHint('')
          }
          onError('')
        } catch (e) {
          if (e.code === 'edit_conflict') onError('这篇文章在别处被改过，没有改状态；请重新打开后再试。')
          else onError(e.message)
        } finally { setBusy(false) }
      }

      const saveTitle = async e => {
        e.preventDefault()
        if (!doc || busy) return
        if (!requireNotEditing()) return
        const title = (titleDraft ?? '').trim()
        if (!title) { onError('文章标题不能为空'); return }
        setBusy(true)
        try {
          await api('POST', '/articles/title', { path: doc.path, title, baseVersion: doc.version })
          setTitleDraft(null)
          await refresh(doc.path)
          setHint('标题已改：只改了正文标题，文件夹名和开头属性都没动。')
          onError('')
        } catch (e) {
          if (e.code === 'edit_conflict') onError('这篇文章在别处被改过，没有改标题；请重新打开后再试。')
          else onError(e.message)
        } finally { setBusy(false) }
      }

      const startEdit = () => { setBodyDraft(doc.content); setEditing(true); setHint('') }
      const cancelEdit = () => { setEditing(false); setHint('') }
      const saveBody = async () => {
        if (!doc || busy) return
        setBusy(true)
        try {
          const r = await api('PUT', '/library/file', { path: doc.path, content: bodyDraft, baseVersion: doc.version })
          setDoc({ ...doc, content: bodyDraft, version: r.version, modifiedAt: r.modifiedAt, openedAt: new Date().toISOString() })
          setEditing(false)
          await load(filter)
          setHint('已保存。')
          onError('')
        } catch (e) {
          if (e.code === 'edit_conflict') onError('这篇文章在别处被改过，没有保存；原文件保持不变。')
          else onError(e.message)
        } finally { setBusy(false) }
      }

      const archive = async () => {
        if (!doc || busy) return
        if (!requireNotEditing()) return
        if (!window.confirm('把整篇文章移到 文章/_归档？之后可以在「已归档」里找到它。')) return
        setBusy(true)
        try {
          await api('POST', '/articles/archive', { path: doc.path })
          setSelectedPath(null)
          setDoc(null)
          setEditing(false)
          setTitleDraft(null)
          setAssistPrompt('')
          setHint('已归档。')
          await load(filter)
          onError('')
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      const remove = async () => {
        if (!doc || busy || locked) return
        if (!requireNotEditing()) return
        if (!window.confirm('把这篇文章移到回收站？之后可以在「回收站」分页恢复。')) return
        setBusy(true)
        try {
          await api('POST', '/articles/delete', { path: doc.path })
          setSelectedPath(null)
          setDoc(null)
          setEditing(false)
          setTitleDraft(null)
          setAssistPrompt('')
          setHint('已移到回收站。')
          await load(filter)
          onError('')
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      const assist = async kind => {
        if (!doc) return
        try {
          const { prompt } = await api('GET', `/articles/assist?path=${encodeURIComponent(doc.path)}&kind=${kind}`)
          if (insertIntoDraft(sessionId, prompt)) {
            setAssistPrompt('')
            setHint('已把 prompt 放进右侧对话草稿（不会自动发送）。')
          } else {
            const copied = await copyText(prompt)
            setAssistPrompt(prompt)
            setHint(copied
              ? '没有可用的对话会话，prompt 已复制到剪贴板，粘贴到对话里即可。'
              : '没有可用的对话会话，剪贴板也不可用，请手动复制下面的 prompt。')
          }
          onError('')
        } catch (e) { onError(e.message) }
      }

      // ---- 平台版本：按平台改写主稿，主稿不动；改过的版本只提示、不覆盖 ----
      const showHardWarnings = result => {
        setHardWarnings(Array.isArray(result?.hardRuleWarnings) ? result.hardRuleWarnings : [])
        setHardCheckError(typeof result?.hardRuleCheckError === 'string' ? result.hardRuleCheckError : '')
      }

      const generateVersions = async (platforms, path = doc?.path) => {
        if (!path || versionsBusy) return
        setVersionsBusy(true)
        setVersionDiff(null)
        setVersionPreview(null)
        setHardWarnings([])
        setHardCheckError('')
        try {
          const body = { path }
          if (platforms) body.platforms = platforms
          const result = await api('POST', '/articles/versions/generate', body)
          showHardWarnings(result)
          await loadVersions(path)
          setHint(platforms ? `已生成${platforms.join('、')}版本；主稿没有改动。` : '已生成知乎、小红书版本；主稿没有改动。')
          onError('')
        } catch (e) {
          if (e.code === 'version_user_edited') {
            setVersionDiff({ platform: e.body?.platform || '', ...(e.body?.mainDraftChanges || { added: [], removed: [] }) })
            onError('这个平台版本你改过，没有覆盖；下面是主稿的改动。')
          } else onError(e.message)
        } finally { setVersionsBusy(false) }
      }

      const regenerateVersion = async platform => {
        if (!doc || versionsBusy) return
        setVersionsBusy(true)
        setVersionDiff(null)
        setVersionPreview(null)
        setHardWarnings([])
        setHardCheckError('')
        try {
          const result = await api('POST', '/articles/versions/regenerate', { path: doc.path, platform })
          showHardWarnings(result)
          await loadVersions(doc.path)
          setHint(`已重新生成${platform}版本；主稿没有改动。`)
          onError('')
        } catch (e) {
          if (e.code === 'version_user_edited') {
            setVersionDiff({ platform: e.body?.platform || platform, ...(e.body?.mainDraftChanges || { added: [], removed: [] }) })
            onError(`${platform}版本你改过，没有覆盖；下面是主稿的改动。`)
          } else onError(e.message)
        } finally { setVersionsBusy(false) }
      }

      // 用户改过平台版本（通常在 Obsidian 里）后，把「生成时 → 改后」交给规则学习。
      const observeVersion = async version => {
        if (versionsBusy) return
        setVersionsBusy(true)
        try {
          const result = await api('POST', '/rules/observe', { path: version.path, platform: version.platform })
          if (result.observed) {
            const learned = result.added?.length
              ? `归纳出 ${result.added.length} 条：${result.added.map(item => item.rule).join('；')}`
              : '这次没有归纳出新规则'
            setHint(`已观察「${version.platform}」的改稿，${learned}。${result.pending?.length ? '有规则可以到「规则」分页转正了。' : ''}`)
          } else if (result.reason === 'disabled') {
            setHint('规则学习已关闭；到「规则」分页打开后再观察。')
          } else if (result.reason === 'no_snapshot') {
            setHint('这一版没有生成时的快照，不能学习；先重新生成一次再改稿。')
          } else {
            setHint(`「${version.platform}」版本和生成时一样，没有可学习的改动。`)
          }
          onError('')
        } catch (e) { onError(e.message) } finally { setVersionsBusy(false) }
      }

      const previewVersion = async version => {
        try {
          const d = await api('GET', '/library/file?path=' + encodeURIComponent(version.path))
          setVersionPreview({ platform: version.platform, path: version.path, content: d.content })
          onError('')
        } catch (e) { onError(e.message) }
      }

      const hintLine = text => h('div', { className: 'beer-muted', style: { padding: '0 8px' } }, text)
      const listPane = h('div', { className: 'beer-pane beer-list', style: narrow ? undefined : { width: 300 } },
        h('div', { className: 'beer-art-new' },
          h('form', { onSubmit: create },
            h('input', {
              value: newTitle, maxLength: 120, placeholder: '新文章标题', 'aria-label': '新文章标题',
              onChange: e => setNewTitle(e.target.value),
            }),
            h('button', { className: 'beer-btn pri', type: 'submit', disabled: busy }, '＋ 新建'))),
        h('div', { className: 'beer-filters' }, ARTICLE_FILTERS.map(([value, label]) =>
          h('button', {
            key: value || 'all', type: 'button',
            className: 'beer-filter' + (filter === value ? ' on' : ''),
            'aria-pressed': filter === value,
            onClick: () => {
              if (editing && !window.confirm('还有没保存的改动，确定放弃吗？')) return
              setFilter(value)
              setSelectedPath(null)
              setDoc(null)
              setEditing(false)
              setTitleDraft(null)
              setHint('')
              setAssistPrompt('')
            },
          }, label))),
        !articles ? hintLine('加载中…')
          : !articles.length ? hintLine(filter ? '这个状态下没有文章。' : '还没有文章；在上面输入标题新建一篇。')
            : articles.map(item => h('button', {
              key: item.path,
              className: 'beer-art' + (item.path === selectedPath ? ' on' : ''),
              title: item.folder,
              onClick: () => openArticle(item),
            },
              h('b', null, item.title || '（无标题）'),
              h('span', { className: 'row' },
                h('span', { className: 'beer-chip' }, item.status || '无状态'),
                h('span', { className: 'beer-muted' }, item.date || '')))))

      // 平台版本区：只在成稿显示；改过的版本只给提示和 diff，不提供覆盖。
      const versionsArea = currentStatus === '成稿' && h('div', { className: 'beer-versions' },
        h('div', { className: 'beer-version-hd' },
          h('b', null, '平台版本'),
          !opencode && h('span', { className: 'beer-muted' }, '在设置中连接 OpenCode Go 后可生成版本和归纳规则。'),
          opencode && h('button', { className: 'beer-btn pri', disabled: versionsBusy, onClick: () => generateVersions() },
            versionsBusy ? '处理中…' : '生成平台版本'),
          opencode && h('button', { className: 'beer-btn', disabled: versionsBusy, onClick: () => generateVersions(['知乎']) }, '只生成知乎'),
          opencode && h('button', { className: 'beer-btn', disabled: versionsBusy, onClick: () => generateVersions(['小红书']) }, '只生成小红书')),
        versions === null
          ? h('div', { className: 'beer-muted' }, '加载中…')
          : versions.length === 0
            ? h('div', { className: 'beer-muted' }, '还没有平台版本。生成时按平台改写，主稿不会改动。')
            : versions.map(version => h('div', { key: version.platform, className: 'beer-version' },
              h('span', { className: 'name' }, version.platform),
              h('span', { className: 'beer-muted' }, version.generatedAt ? new Date(version.generatedAt).toLocaleString() : '没有生成记录'),
              version.action === 'regenerate'
                ? h('span', { className: 'beer-chip warn' }, '主稿已更新 · 可重新生成')
                : version.action === 'prompt_only'
                  ? h('span', { className: 'beer-chip bad' }, '主稿已更新 · 你改过，不覆盖')
                  : h('span', { className: 'beer-chip' }, '正常'),
              h('button', { className: 'beer-btn ghost', onClick: () => previewVersion(version) }, '预览'),
              opencode && h('button', { className: 'beer-btn', disabled: versionsBusy, onClick: () => observeVersion(version), title: '在 Obsidian 里改过这一版后，把改动交给规则学习' }, '观察改稿'),
              opencode && h('button', { className: 'beer-btn', disabled: versionsBusy, onClick: () => regenerateVersion(version.platform) }, '重新生成'))),
        (hardWarnings.length > 0 || hardCheckError) && h('div', { className: 'beer-rule-warns' },
          hardWarnings.length > 0 && h('b', null, '硬规则提醒'),
          hardWarnings.map((item, i) => h('div', { key: i },
            `${item.platform ? item.platform + '：' : ''}${item.rule}${item.reason ? ' —— ' + item.reason : ''}`)),
          hardCheckError && h('div', null, `硬规则检查没做完：${hardCheckError}`)),
        versionDiff && h('div', { className: 'beer-version-diff' },
          h('div', null, `主稿改了这些地方（${versionDiff.platform || '平台版本'}不会覆盖）：`),
          (versionDiff.added || []).map((line, i) => h('div', { key: 'a' + i, className: 'add' }, '+ ' + (line || '（空行）'))),
          (versionDiff.removed || []).map((line, i) => h('div', { key: 'r' + i, className: 'del' }, '- ' + (line || '（空行）'))),
          !(versionDiff.added || []).length && !(versionDiff.removed || []).length &&
            h('div', { className: 'beer-muted' }, '生成时的主稿快照不在了，看不出具体改了哪些行。')),
        versionPreview && h('div', { className: 'beer-version-prev' },
          h('div', { className: 'beer-version-hd' },
            h('b', null, versionPreview.platform + '版本预览'),
            h('span', { className: 'beer-muted', title: versionPreview.path }, versionPreview.path),
            h('button', { className: 'beer-btn ghost', onClick: () => setVersionPreview(null) }, '关闭预览')),
          h(MarkdownPreview, { source: withoutFrontmatter(versionPreview.content), base: versionPreview.path })))

      let detail
      if (!doc) {
        detail = h('div', { className: 'beer-pane beer-doc' },
          h('div', { className: 'beer-prev beer-muted' }, '从左边选一篇文章预览；或用「＋ 新建」建一篇，正文由你自己写。'))
      } else {
        const statusControls = canManual
          ? h('select', {
            value: currentStatus, 'aria-label': '文章状态', disabled: busy,
            onChange: e => changeStatus(e.target.value),
          }, MANUAL_ARTICLE_STATUSES.map(s => h('option', { key: s, value: s }, s)))
          : h('span', { className: 'beer-chip' + (locked ? ' ok' : '') }, currentStatus || '无状态')
        detail = h('div', { className: 'beer-pane beer-doc' },
          h('div', { className: 'beer-art-title' },
            titleDraft === null
              ? [h('b', { key: 't', title: doc.path }, shownTitle || article?.title || '（无标题）'),
                h('span', { key: 's' }, statusControls),
                h('button', {
                  key: 'e', className: 'beer-btn ghost',
                  onClick: () => { if (requireNotEditing()) { setTitleDraft(shownTitle || article?.title || ''); setHint('') } },
                }, '改标题')]
              : h('form', { onSubmit: saveTitle, style: { display: 'flex', gap: '6px', flex: '1 1 100%', alignItems: 'center' } },
                h('input', {
                  value: titleDraft, autoFocus: true, 'aria-label': '新的文章标题',
                  onChange: e => setTitleDraft(e.target.value),
                }),
                h('button', { className: 'beer-btn', type: 'button', onClick: () => setTitleDraft(null) }, '取消'),
                h('button', { className: 'beer-btn pri', type: 'submit', disabled: busy }, '保存标题'))),
          !canManual && h('div', { className: 'beer-muted', style: { padding: '0 12px 6px' } },
            locked ? `「${currentStatus}」不能手动改状态，只能由发布流程改。` : '这篇文章开头没有可用的状态，不能在这里改。'),
          h('div', { className: 'beer-art-actions' },
            h('span', { className: 'beer-muted', title: article?.folder || doc.path }, article?.folder || doc.path),
            editing
              ? [h('button', { key: 's', className: 'beer-btn pri', onClick: saveBody, disabled: busy }, '保存 ⌘S'),
                h('button', { key: 'c', className: 'beer-btn', onClick: cancelEdit }, '取消')]
              : h('button', { className: 'beer-btn', onClick: startEdit }, '编辑正文'),
            !article?.archived && h('button', { className: 'beer-btn', onClick: archive, disabled: busy }, '归档'),
            currentStatus === '已发布'
              ? h('button', { className: 'beer-btn', disabled: true, title: '已发布的文章不能删除，只能归档' }, '删除')
              : h('button', { className: 'beer-btn', onClick: remove, disabled: busy }, '删除')),
          h('div', { className: 'beer-assist' },
            h('span', { className: 'beer-muted' }, 'AI 帮手'),
            ASSIST_KINDS.map(([kind, label]) =>
              h('button', { key: kind, className: 'beer-btn', onClick: () => assist(kind) }, label))),
          hint && h('div', { className: 'beer-muted', style: { padding: '5px 12px' } }, hint),
          assistPrompt && h('div', { className: 'beer-assist' },
            h('textarea', {
              readOnly: true, value: assistPrompt, rows: 4, 'aria-label': 'AI 帮手 prompt',
              onFocus: e => e.target.select(),
            }),
            h('button', {
              className: 'beer-btn',
              onClick: () => copyText(assistPrompt),
            }, '再次复制')),
          versionsArea,
          editing
            ? h(LiveEditor, { value: bodyDraft, onChange: setBodyDraft, onSave: saveBody, onError, base: doc.path, ariaLabel: '编辑文章正文' })
            : h(MarkdownPreview, { source: doc.content, base: doc.path }))
      }

      return h('div', { className: 'beer-lib' + (narrow ? ' narrow' : '') }, listPane, detail)
    }

    // ---- 选题分页：「＋ 新建选题」、多选素材放进选题、状态为「选题」的文章 ----
    // 每天的选题简报和 AI 角度在 #92 停用（换成「未知之境」分页），旧简报文件不动，搜索仍能搜到。
    function TopicsView({ onError, onOpenArticles }) {
      const [data, setData] = useState(() => cachedPage('/topics') ?? null)
      const [busy, setBusy] = useState('')
      const [hint, setHint] = useState('')
      const [loadError, setLoadError] = useState('')
      const [matOpen, setMatOpen] = useState(false)
      const [materials, setMaterials] = useState(null)
      const [selectedMats, setSelectedMats] = useState([])
      const [topicPath, setTopicPath] = useState('')
      const [adding, setAdding] = useState(false)
      const [matMsg, setMatMsg] = useState('')
      const [newTitle, setNewTitle] = useState('')
      const newTitleRef = useRef(null)

      const load = useCallback(async () => {
        try {
          setData(await getPage('/topics'))
          setLoadError('')
          onError('')
        } catch (e) {
          setLoadError(e.message)
          onError(e.message)
        }
      }, [onError])
      useEffect(() => { load() }, [load])

      // 每次打开都重新拉素材列表，素材分页里刚加的条目也能勾选。
      const openMatPanel = async () => {
        setMatOpen(true)
        setMatMsg('')
        if (!topicPath && data?.topics?.length) setTopicPath(data.topics[0].path)
        try {
          const list = await getPage('/materials')
          setMaterials(list.entries)
          setSelectedMats(prev => prev.filter(path => list.entries.some(entry => entry.path === path)))
        } catch (e) { onError(e.message) }
      }
      const toggleMatMode = () => (matOpen ? setMatOpen(false) : openMatPanel())
      const startNewTopic = async () => {
        if (!matOpen) await openMatPanel()
        newTitleRef.current?.focus()
      }

      // 手动新建选题：自己填标题，带上当前勾选的素材（可以一条都不勾）。
      const createManualTopic = async e => {
        e.preventDefault()
        const title = newTitle.trim()
        if (!title) { setMatMsg('先填选题标题。'); newTitleRef.current?.focus(); return }
        if (busy) return
        setBusy('new')
        setMatMsg('')
        try {
          const created = await api('POST', '/topics/articles', { title, materials: selectedMats })
          setHint(`已建出选题「${created.title}」${created.materials.length ? `，带 ${created.materials.length} 条素材` : ''}，可以到文章分页继续写。`)
          setNewTitle('')
          setSelectedMats([])
          setTopicPath(created.path)
          onError('')
          await load()
        } catch (e) { setMatMsg(e.message) } finally { setBusy('') }
      }

      const toggleMat = path => setSelectedMats(prev =>
        prev.includes(path) ? prev.filter(item => item !== path) : [...prev, path])

      const addMaterials = async () => {
        if (!topicPath) { setMatMsg('先选一篇「选题」文章。'); return }
        if (!selectedMats.length) { setMatMsg('先勾选要放进去的素材。'); return }
        setAdding(true)
        setMatMsg('')
        try {
          const res = await api('POST', '/topics/materials', { path: topicPath, materials: selectedMats })
          setMatMsg(`已放进选题，现在共 ${res.materials.length} 条素材。`)
          setSelectedMats([])
          onError('')
        } catch (e) { setMatMsg(e.message) } finally { setAdding(false) }
      }

      if (!data) {
        return loadError
          ? h('div', { className: 'beer-card' },
            h('div', { className: 'beer-err' }, loadError),
            h('button', { className: 'beer-btn pri', onClick: () => load() }, '重试'))
          : h('div', { className: 'beer-muted' }, '加载中…')
      }
      const topics = data.topics ?? []

      const topicList = h('div', { className: 'beer-topic-list' },
        topics.length
          ? topics.map(item => h('button', {
            key: item.path, className: 'beer-art', title: item.folder,
            onClick: () => onOpenArticles?.(item.path),
          },
            h('b', null, item.title || '（无标题）'),
            h('span', { className: 'row' },
              h('span', { className: 'beer-chip' }, item.status || '选题'),
              h('span', { className: 'beer-muted' }, item.date || ''))))
          : h('div', { className: 'beer-muted', style: { padding: '4px 8px' } },
            '还没有选题。点上面「＋ 新建选题」自己建一个。'))

      // 勾选素材后两种用法：带着它们新建一个选题，或放进已有的「选题」文章（/topics/materials）。
      const materialPicker = matOpen && h('div', { className: 'beer-topic-brief' },
        h('div', { className: 'beer-rowo', style: { padding: '9px 0 4px' } },
          h('b', null, '选素材'),
          h('span', { className: 'beer-muted' },
            selectedMats.length ? `已选 ${selectedMats.length} 条` : '勾选下面的素材，新建选题或放进已有选题；新建也可以不勾。'),
          h('button', { className: 'beer-btn ghost', style: { marginLeft: 'auto' }, onClick: toggleMatMode }, '收起')),
        h('form', { className: 'beer-matselectbar', style: { marginBottom: 6 }, onSubmit: createManualTopic },
          h('span', { className: 'beer-muted' }, '新建'),
          h('input', {
            ref: newTitleRef, className: 'beer-mat-select', style: { flex: '1 1 200px', maxWidth: 360 },
            value: newTitle, maxLength: 120, placeholder: '选题标题', 'aria-label': '新选题标题',
            onChange: e => setNewTitle(e.target.value),
          }),
          h('button', { className: 'beer-btn pri', type: 'submit', disabled: !!busy || !newTitle.trim() },
            busy === 'new' ? '新建中…' : (selectedMats.length ? `新建选题（带 ${selectedMats.length} 条素材）` : '新建选题'))),
        !topics.length
          ? h('div', { className: 'beer-muted' }, '还没有状态为「选题」的文章，可以用上面一行新建一个。')
          : h('div', { className: 'beer-matselectbar' },
            h('span', { className: 'beer-muted' }, '放进'),
            h('select', {
              className: 'beer-mat-select', value: topicPath, 'aria-label': '放进哪篇选题',
              onChange: e => setTopicPath(e.target.value),
            },
              h('option', { value: '' }, '选择选题…'),
              topics.map(item => h('option', { key: item.path, value: item.path }, item.title || item.path))),
            h('button', {
              className: 'beer-btn pri', disabled: adding || !selectedMats.length || !topicPath,
              onClick: addMaterials,
            }, adding ? '放入中…' : '放进选题'),
            h('button', {
              className: 'beer-btn ghost', onClick: () => setSelectedMats([]),
              disabled: !selectedMats.length,
            }, '清空勾选')),
        matMsg && h('div', { className: 'beer-muted', style: { padding: '4px 0' } }, matMsg),
        !materials
          ? h('div', { className: 'beer-muted' }, '加载素材中…')
          : !materials.length
            ? h('div', { className: 'beer-muted' }, '素材文件夹还是空的。')
            : h('div', { className: 'beer-cards', style: { padding: '8px 0' } }, materials.map(entry => h('button', {
              key: entry.path,
              className: 'beer-matcard' + (selectedMats.includes(entry.path) ? ' on' : ''),
              title: entry.path,
              onClick: () => toggleMat(entry.path),
            },
              h('div', { className: 'beer-matcard-hd' },
                h('span', { className: 'beer-matcheck' }, selectedMats.includes(entry.path) ? '✓' : ''),
                h('b', null, entry.title),
                entry.type && h('span', { className: 'beer-chip' }, entry.type)),
              entry.tags?.length > 0 && h('div', { className: 'beer-tags' },
                entry.tags.map(tag => h('span', { key: tag, className: 'beer-chip' }, '#' + tag))),
              entry.summary && h('div', { className: 'beer-sum' }, entry.summary)))))

      return h('div', { className: 'beer-topics' },
        h('div', { className: 'beer-topic-hd' },
          h('b', null, '选题'),
          h('span', { className: 'beer-muted' }, '状态为「选题」的文章；每天的 AI 文章在「未知之境」分页。'),
          h('button', { className: 'beer-btn', disabled: !!busy, onClick: () => load() }, '刷新'),
          h('button', { className: 'beer-btn pri', disabled: !!busy, onClick: startNewTopic }, '＋ 新建选题'),
          h('button', { className: 'beer-btn', disabled: !!busy, onClick: toggleMatMode }, matOpen ? '收起多选素材' : '多选素材 → 放入选题')),
        hint && h('div', { className: 'beer-muted' }, hint),
        materialPicker,
        h('div', { className: 'beer-topic-sec' }, `已选定的选题（${topics.length}）`),
        topicList)
    }

    /** 本页的写作入口。提交一步完成，只有覆盖当天已有的文章前才确认。 */
    function UnknownWriter({ data, catalog, update }) {
      const offer = catalog?.essay?.state === 'ready' ? catalog.essay : undefined
      const [prompt, setPrompt] = useState('')
      const [target, setTarget] = useState('')
      const [busy, setBusy] = useState('')
      const [error, fail] = useState('')
      const { run, daily } = data
      const chosen = offer && (offer.targets.includes(target) ? target : offer.targets[0])
      const act = async (label, work) => {
        setBusy(label)
        fail('')
        try { await work() } catch (e) { fail(e.message) } finally { setBusy('') }
      }
      const write = (text, note) => {
        if (data.exists && !window.confirm('今天已经有一篇。写好后会覆盖它，确定重写吗？\n如果这期间你改过今天的文件，新文章会存进素材，不会覆盖你的修改。')) return
        return act(note, async () => {
          update(await api('POST', '/unknown/write', { prompt: text, target: chosen, replace: data.exists }))
          setPrompt('')
        })
      }
      const toggle = enabled => act(enabled ? '正在打开…' : '正在关闭…', async () => {
        update(await api('PUT', '/unknown/daily', enabled ? { enabled, target: chosen } : { enabled }))
        if (enabled && (await api('POST', '/unknown/daily/run', {})).submitted) update(await api('GET', '/unknown'))
      })
      const control = (action, label) => act(label, async () => {
        await api('POST', essayPath + '/' + run.id + '/' + action, action === 'retry' ? { attempt: run.attempt } : {})
        update(await api('POST', '/unknown/refresh', {}))
      })
      const polling = !!run?.active
      useEffect(() => {
        if (!polling) return
        let gone = false
        const timer = setInterval(() => api('POST', '/unknown/refresh', {}).then(next => { if (!gone) update(next) }).catch(() => {}), 5000)
        return () => { gone = true; clearInterval(timer) }
      }, [polling])
      const button = (label, onClick, primary, disabled) => h('button', { key: label, type: 'button',
        className: 'beer-btn' + (primary ? ' pri' : ''), disabled: !!busy || disabled, onClick }, label)
      const state = unknownRunState(run)
      const uses = offer?.uses.join('、')
      return h('section', { className: 'beer-card beer-unk-write', 'aria-label': '写一篇' },
        h('form', { className: 'beer-rowo', onSubmit: e => { e.preventDefault(); if (!busy && offer && !polling) write(prompt.trim(), '正在提交…') } },
          h('input', { value: prompt, maxLength: 200, disabled: !offer || !!busy, 'aria-label': '写作方向',
            placeholder: '想读什么方向？留空就随意写一篇', onChange: e => setPrompt(e.target.value) }),
          offer?.targets.length > 1 && h('select', { value: chosen, disabled: !!busy, 'aria-label': '交付目标', onChange: e => setTarget(e.target.value) },
            offer.targets.map(value => h('option', { key: value, value }, value))),
          h('button', { type: 'submit', className: 'beer-btn pri', disabled: !offer || !!busy || polling }, data.exists ? '重写今天这篇' : '写今天这篇')),
        h('div', { className: 'beer-muted' }, offer
          ? '写作方向和近期标题会发往：' + uses + '。使用云端模型写作，并联网检索资料。'
          : '连接 Home 并开通研究短文后，可以在这里写新文章。'),
        (busy || state) && h('div', { className: 'beer-rowo' },
          h('span', { className: 'tc-st ' + (busy ? 'run' : state.tone), role: 'status' }, h('i'), busy || state.text),
          state?.actions.includes('retry') && button('重试', () => control('retry', '正在重试…')),
          state?.actions.includes('again') && offer && button('重新提交', () => write(run.prompt ?? '', '正在提交…')),
          state?.actions.includes('cancel') && button('取消', () => control('cancel', '正在取消…'))),
        error && h('div', { className: 'beer-err', role: 'alert' }, error),
        h('label', { className: 'beer-unk-daily' },
          h('input', { type: 'checkbox', role: 'switch', className: 'tc-sw', checked: !!daily?.enabled, disabled: !!busy || (!offer && !daily?.enabled),
            onChange: e => toggle(e.target.checked) }),
          h('span', null, h('b', null, '每天自动写一篇'),
            h('small', { className: 'beer-muted' }, '打开后，每天第一次打开 Beer 时自动写，不再逐次确认。每次都会使用云端模型和联网检索' + (offer ? '，发往 ' + uses : '') + '。'))))
    }

    function UnknownView({ narrow, onError, catalog, stamp }) {
      const [data, setData] = useState(() => cachedPage('/unknown') ?? null)
      const [loadError, setLoadError] = useState('')
      const [past, setPast] = useState(null) // 正在看的往期 { path, date, essay }

      const load = useCallback(async () => {
        try {
          setData(await getPage('/unknown'))
          setLoadError('')
          onError('')
        } catch (e) {
          setLoadError(e.message)
          onError(e.message)
        }
      }, [onError])
      useEffect(() => { load() }, [load, stamp])

      const openEntry = async entry => {
        if (entry.path === data.path) { setPast(null); return }
        try {
          setPast(await api('GET', `/unknown/entry?path=${encodeURIComponent(entry.path)}`))
          onError('')
        } catch (e) { onError(e.message) }
      }

      if (!data) {
        return loadError
          ? h('div', { className: 'beer-card' },
            h('div', { className: 'beer-err' }, loadError),
            h('button', { className: 'beer-btn pri', onClick: () => load(true) }, '重试'))
          : h('div', { className: 'beer-muted' }, '加载中…')
      }

      const entries = data.entries ?? []
      const shown = past ?? (data.exists ? { path: data.path, date: data.date, essay: data.essay } : null)
      const article = shown
        ? h('div', { className: 'beer-unk-main' },
          past && h('div', { className: 'beer-muted', style: { paddingTop: 8 } },
            `${past.date} 的未知之境 · `,
            h('button', { type: 'button', className: 'beer-linkbtn', onClick: () => setPast(null) }, '回到今天')),
          shown.essay?.prompt && h('div', { className: 'beer-muted', style: { paddingTop: 8 } }, `提示词：${shown.essay.prompt}`),
          h(MarkdownPreview, { source: withoutFrontmatter(shown.essay?.content ?? ''), base: shown.path }))
        : h('div', { className: 'beer-unk-main' },
          h('div', { className: 'beer-muted', style: { padding: '12px 0' } },
            '今天还没有未知之境。'))

      const side = h('div', { className: 'beer-unk-side' },
        h('div', { className: 'beer-topic-sec', style: { padding: '4px 6px' } }, `往期（${entries.length}）`),
        entries.length
          ? entries.map(entry => h('button', {
            key: entry.path, type: 'button', title: entry.path,
            className: 'beer-art' + (shown?.path === entry.path ? ' on' : ''),
            onClick: () => openEntry(entry),
          },
            h('b', null, entry.title),
            h('span', { className: 'beer-muted' }, entry.date)))
          : h('div', { className: 'beer-muted', style: { padding: '4px 6px' } }, '还没有。'))

      return h('div', { className: 'beer-unk' },
        h(UnknownWriter, { data, catalog, update: setData }),
        h('div', { className: 'beer-unk-body' + (narrow ? ' narrow' : '') }, article, side))
    }

    // ---- 发布分页：成稿 / 已确认列表，主稿与平台版本逐行对照，确认后发布到 Rin 博客 ----
    // 主稿只是对照的基准，这里不编辑正文；发布失败时留在「已确认」，可以重试。
    // 知乎、小红书没有自动发布接口：准备发布包（文字进剪贴板、图片复制到库外文件夹）后打开发布页，
    // 用户自己粘贴、上传、点发布；回来填链接写进 发布记录.md。不自动登录、不自动提交。
    function PublishView({ narrow, onError }) {
      const { rin } = React.useContext(Connections)
      const [articles, setArticles] = useState(() => cachedPage('/publish')?.articles ?? null)
      const [selectedPath, setSelectedPath] = useState(null)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null) // { kind: 'ok' | 'bad', text }
      const [showPublished, setShowPublished] = useState(false) // 补记录 / 重看包时把已发布也列出来
      const [pack, setPack] = useState(null) // 最近一次手动准备的发布包
      const [packages, setPackages] = useState(null) // 确认发布后顺手备好的知乎 / 小红书发布包
      const [blockedPackages, setBlockedPackages] = useState([]) // 发布页被浏览器拦住的平台
      const [packageCopyFailed, setPackageCopyFailed] = useState([]) // 文字没能自动复制的平台
      const [packBusy, setPackBusy] = useState('') // 正在准备哪个平台的包
      const [copyFailed, setCopyFailed] = useState(false)
      const [openBlocked, setOpenBlocked] = useState(false)
      const [recordPlatform, setRecordPlatform] = useState('知乎')
      const [recordUrl, setRecordUrl] = useState('')
      const [recordBusy, setRecordBusy] = useState(false)
      const [recordText, setRecordText] = useState(null) // 当前文章的 发布记录.md 内容

      const wanted = useRef('')
      const fetchArticles = useCallback(async includePublished => {
        const path = '/publish' + (includePublished ? '?includePublished=1' : '')
        wanted.current = path
        const cached = cachedPage(path)
        if (cached) setArticles(cached.articles)
        try {
          const data = await getPage(path)
          if (wanted.current === path) setArticles(data.articles)
          return data.articles
        } catch (e) {
          onError(e.message)
          setArticles([])
          return []
        }
      }, [onError])
      const load = useCallback(() => fetchArticles(showPublished), [fetchArticles, showPublished])
      useEffect(() => { load() }, [load])

      // 发布成功后文章不再属于待发布，选中项自动落到下一篇。
      useEffect(() => {
        if (!articles) return
        if (!articles.some(a => a.path === selectedPath)) setSelectedPath(articles[0]?.path ?? null)
      }, [articles, selectedPath])

      const current = articles?.find(a => a.path === selectedPath) ?? null

      // 发布记录：只显示当前文章那一份，记录成功后重新读一次。
      const recordPathOf = path => path.replace(/\/index\.md$/i, '') + '/发布记录.md'
      const loadRecord = useCallback(async path => {
        if (!path) { setRecordText(null); return }
        try {
          const file = await api('GET', '/library/file?path=' + encodeURIComponent(recordPathOf(path)))
          setRecordText(file.content)
        } catch (e) {
          setRecordText(e.status === 404 ? '' : null)
        }
      }, [])
      useEffect(() => { loadRecord(current?.path) }, [current?.path, loadRecord])

      const approve = async () => {
        if (!current || busy) return
        if (!window.confirm('将主稿标为「已确认」并锁定编辑？这一步只修改本地状态。')) return
        setBusy(true)
        try {
          await api('POST', '/publish/approve', { path: current.path, baseVersion: current.version })
          await load()
          setNotice({ kind: 'ok', text: '已确认，可制作发布包或回填平台链接。' })
        } catch (e) { setNotice({ kind: 'bad', text: e.message }) } finally { setBusy(false) }
      }

      const publish = async () => {
        if (!current) return
        setBusy(true)
        setNotice(null)
        const retry = current.status === '已确认'
        let published = false
        try {
          const result = await api('POST', retry ? '/publish/retry' : '/publish/confirm', { path: current.path })
          published = true
          // 确认发布成功时，服务端顺手备好了知乎 / 小红书发布包。先在这些包的发布页上
          // 尝试 window.open（仍然是在这次点击的同一段处理里）；被拦的包下面给可点链接。
          const prepared = Array.isArray(result.packages) ? result.packages : []
          const blocked = []
          for (const pkg of prepared) {
            let opened = null
            try { opened = window.open(pkg.publishUrl, '_blank') } catch {}
            if (!opened) blocked.push(pkg.platform)
          }
          setPackages(prepared)
          setBlockedPackages(blocked)
          setPackageCopyFailed([])
          const packNote = prepared.length
            ? ` 顺手备好了 ${prepared.map(pkg => `「${pkg.platform}」`).join('、')}发布包；文字可在下面复制，发布页没打开时点链接。`
            : ''
          const packError = result.packageError ? ` 发布包没能备好：${result.packageError}` : ''
          setNotice({
            kind: 'ok',
            text: `已发布到 Rin 博客（${result.feedId}），状态改成「已发布」，发布记录写进了 ${result.record}。${packNote}${packError}`,
          })
          onError('')
          // 发布成功后这篇文章变成「已发布」：打开「含已发布」，让它留在列表里，
          // 这样顺手备好的知乎 / 小红书发布包能继续显示，也方便补链接。
          if (!showPublished) setShowPublished(true)
        } catch (e) {
          setNotice({ kind: 'bad', text: `发布失败：${e.message}` })
        } finally {
          setBusy(false)
          await loadRecord(current.path)
          // 成功后要把「已发布」这篇留在列表里给发布包用；失败时按原来的筛选刷新。
          await fetchArticles(published ? true : showPublished)
        }
      }

      // 准备知乎 / 小红书发布包：文字写进剪贴板，图片在库外文件夹，再打开发布页。
      // 已发布的文章：把 Obsidian 里改过的主稿更新到博客上同一篇（#89）。
      // 博客上那篇已被删时服务端会重新发布一篇，回包带 republished。
      const updateBlog = async () => {
        if (!current) return
        if (!window.confirm(`把「${current.title || '这篇文章'}」的最新主稿更新到 Rin 博客？会覆盖博客上的原文。`)) return
        setBusy(true)
        setNotice(null)
        try {
          const result = await api('POST', '/publish/update', { path: current.path })
          const where = result.link || result.feedId
          setNotice({
            kind: 'ok',
            text: result.republished
              ? `${result.republishReason === 'reused'
                ? `博客上的 ${result.previousFeedId} 号已经是另一篇文章（原文删掉后编号被复用），没有覆盖它`
                : '博客上原文已不存在'}，已重新发布（${where}），发布记录写进了 ${result.record}。`
              : `已更新到 Rin 博客（${where}），发布记录写进了 ${result.record}。`,
          })
          onError('')
        } catch (e) {
          setNotice({ kind: 'bad', text: `更新到博客失败：${e.message}` })
        } finally {
          setBusy(false)
          await loadRecord(current.path)
        }
      }

      const openPackage = async platform => {
        if (!current) return
        setPackBusy(platform)
        setNotice(null)
        setRecordPlatform(platform)
        try {
          const result = await api('POST', '/publish/package', { path: current.path, platform })
          setPack(result)
          const copied = await copyText(result.text)
          setCopyFailed(!copied)
          let opened = null
          try { opened = window.open(result.publishUrl, '_blank') } catch {}
          setOpenBlocked(!opened)
          const where = opened ? '发布页已经打开' : '发布页被拦住了，点下面的链接打开'
          setNotice({
            kind: 'ok',
            text: copied
              ? `「${platform}」的文字已复制到剪贴板，${result.images.length} 张图片已备好；${where}。粘贴后自己点发布。`
              : `「${platform}」的文字没能自动复制，请在下框里手动全选复制；${where}。`,
          })
          onError('')
        } catch (e) {
          setNotice({ kind: 'bad', text: `准备发布包失败：${e.message}` })
        } finally {
          setPackBusy('')
        }
      }

      const record = async () => {
        if (!current) return
        const url = recordUrl.trim()
        if (!url) {
          setNotice({ kind: 'bad', text: '先填发布后的链接（http 或 https 开头）' })
          return
        }
        setRecordBusy(true)
        setNotice(null)
        const statusChanged = current.status === '已确认'
        try {
          const result = await api('POST', '/publish/record', { path: current.path, platform: recordPlatform, url })
          setRecordUrl('')
          setNotice({
            kind: 'ok',
            text: `已记到 ${result.record}${result.appended ? '' : '（这条链接之前已经记过，没有重复写）'}${statusChanged ? '，主稿状态改成「已发布」' : ''}。`,
          })
          onError('')
          await loadRecord(result.path)
          // 状态刚变成已发布：打开「含已发布」，让这篇留在列表里，方便继续给另一个平台补链接。
          if (result.status === '已发布' && !showPublished) setShowPublished(true)
          else await fetchArticles(showPublished)
        } catch (e) {
          setNotice({ kind: 'bad', text: `记录发布链接失败：${e.message}` })
        } finally {
          setRecordBusy(false)
        }
      }

      // 确认发布时顺手备好的包：文字按平台单独复制，复制失败时下面出现可全选的文本框。
      const copyPackageText = async pkg => {
        const copied = await copyText(pkg.text)
        setPackageCopyFailed(list => copied
          ? list.filter(platform => platform !== pkg.platform)
          : (list.includes(pkg.platform) ? list : [...list, pkg.platform]))
        setNotice({
          kind: copied ? 'ok' : 'bad',
          text: copied
            ? `「${pkg.platform}」的文字已复制到剪贴板。`
            : `「${pkg.platform}」的文字没能自动复制，请在下框里手动全选复制。`,
        })
      }

      const resetPack = () => {
        setPack(null)
        setPackages(null)
        setBlockedPackages([])
        setPackageCopyFailed([])
        setCopyFailed(false)
        setOpenBlocked(false)
        setRecordUrl('')
        setNotice(null)
      }

      const listPane = h('div', { className: 'beer-pane beer-list beer-pub-list' },
        h('div', { className: 'beer-trash-hd' },
          h('b', null, showPublished ? '发布' : '待发布'),
          h('span', { className: 'beer-muted' }, showPublished ? '成稿、已确认、已发布' : '成稿、已确认'),
          h('label', {
            className: 'beer-pub-toggle',
            title: '已发布的文章可以重看发布包，或补另一个平台的链接',
          },
          h('input', {
            type: 'checkbox',
            checked: showPublished,
            onChange: e => setShowPublished(e.target.checked),
          }), '含已发布')),
        articles === null
          ? h('div', { className: 'beer-muted', style: { padding: '4px 8px' } }, '加载中…')
          : articles.length === 0
            ? h('div', { className: 'beer-muted', style: { padding: '4px 8px' } }, '还没有待发布的文章。')
            : articles.map(item => h('button', {
              key: item.path,
              className: 'beer-item' + (item.path === current?.path ? ' on' : ''),
              title: item.path,
              onClick: () => { setSelectedPath(item.path); resetPack() },
            },
            h('span', null, item.title || '（无标题）'),
            h('span', { className: 'beer-chip' + (item.status === '已确认' ? ' warn' : '') }, item.status))))

      let detail
      if (!current) {
        detail = h('div', { className: 'beer-pane beer-pub-doc' },
          h('div', { className: 'beer-pub-empty' }, articles === null
            ? '加载中…'
            : showPublished
              ? '还没有成稿、已确认或已发布的文章。'
              : '还没有成稿或已确认的文章。文章状态改成「成稿」后就会出现在这里。'))
      } else {
        const versions = current.versions || []
        const canPackage = current.status === '已确认' || current.status === '已发布'
        // 只是给按钮一个提示；能不能更新以服务端解析发布记录的结果为准。
        const hasRinRecord = /^- .* Rin 博客(?:更新)? \S+\s*$/m.test(recordText || '')
        const packageButtons = canPackage && h('div', { className: 'beer-pub-acts' },
          h('b', null, '发布包'),
          h('button', {
            className: 'beer-btn',
            onClick: () => openPackage('知乎'),
            disabled: !!packBusy || busy,
          }, packBusy === '知乎' ? '准备中…' : '知乎发布包'),
          h('button', {
            className: 'beer-btn',
            onClick: () => openPackage('小红书'),
            disabled: !!packBusy || busy,
          }, packBusy === '小红书' ? '准备中…' : '小红书发布包'),
          h('span', { className: 'beer-muted' }, '只准备文字和图片，不会自动登录或自动提交；粘贴后自己在网页上点发布。'))

        const recordForm = canPackage && h('div', { className: 'beer-pub-acts' },
          h('b', null, '已发布？'),
          h('select', {
            className: 'beer-pub-select',
            value: recordPlatform,
            onChange: e => setRecordPlatform(e.target.value),
            'aria-label': '记录的平台',
          }, ['知乎', '小红书', 'Rin 博客'].map(p => h('option', { key: p, value: p }, p))),
          h('input', {
            className: 'beer-pub-url',
            type: 'url',
            placeholder: '发布后的链接 https://…',
            value: recordUrl,
            onChange: e => setRecordUrl(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') record() },
            'aria-label': '发布后的链接',
          }),
          h('button', { className: 'beer-btn', onClick: record, disabled: recordBusy },
            recordBusy ? '记录中…' : '已发布，填链接'),
          h('span', { className: 'beer-muted' }, current.status === '已确认'
            ? '写进条目的 发布记录.md；同一条链接不会重复写，状态从「已确认」改成「已发布」。'
            : '写进条目的 发布记录.md；这篇已经是「已发布」，只追加记录。'))

        const packBlock = pack && h('div', { className: 'beer-pub-block' },
          h('div', { className: 'beer-pub-block-hd' },
            h('b', null, pack.platform + '发布包'),
            h('span', { className: 'beer-muted' }, `${pack.images.length} 张图片 · 文字${copyFailed ? '需要手动复制' : '已复制到剪贴板'}`)),
          h('div', { className: 'beer-pub-pack-body' },
            copyFailed
              ? h('textarea', {
                className: 'beer-editor',
                style: { minHeight: '140px', maxHeight: '260px', flex: 'none', border: '1px solid var(--line)', borderRadius: '8px' },
                readOnly: true,
                autoFocus: true,
                spellCheck: false,
                value: pack.text,
                onFocus: e => e.target.select(),
                'aria-label': '发布包文字，请手动全选复制',
              })
              : h('div', { className: 'beer-muted' }, '文字已经在剪贴板里。要重新复制，再点一次上面的发布包按钮。'),
            h('div', null, h('b', null, '包目录：'), h('div', { className: 'beer-pub-path' }, pack.packageDir)),
            pack.images.length === 0
              ? h('div', { className: 'beer-muted' }, '条目 images/ 下没有图片，包里只有文字。')
              : h('div', null,
                h('b', null, '图片：'),
                pack.images.map(image => h('div', { key: image.name, className: 'beer-pub-img', title: image.source },
                  `${image.name} → ${image.copiedTo}`))),
            openBlocked
              ? h('a', { href: pack.publishUrl, target: '_blank', rel: 'noreferrer', className: 'beer-pub-link' },
                '打开发布页：' + pack.publishUrl)
              : h('div', { className: 'beer-muted' }, '发布页：' + pack.publishUrl),
            h('div', { className: 'beer-muted' },
              '把文字粘到发布页，图片用上面的文件夹手动上传；确认内容后自己点发布，不会自动登录或自动提交。')))

        // 确认发布后服务端顺手备好的包：每个平台一块，文字可以单独复制，发布页被拦时给链接。
        const packagesBlock = (packages || []).map(pkg => h('div', { key: pkg.platform, className: 'beer-pub-block' },
          h('div', { className: 'beer-pub-block-hd' },
            h('b', null, pkg.platform + '发布包'),
            h('span', { className: 'beer-muted' }, `${pkg.images.length} 张图片 · 确认发布时已备好`)),
          h('div', { className: 'beer-pub-pack-body' },
            h('div', null, h('b', null, '包目录：'), h('div', { className: 'beer-pub-path' }, pkg.packageDir)),
            pkg.images.length === 0
              ? h('div', { className: 'beer-muted' }, '条目 images/ 下没有图片，包里只有文字。')
              : h('div', null,
                h('b', null, '图片：'),
                pkg.images.map(image => h('div', { key: image.name, className: 'beer-pub-img', title: image.source },
                  `${image.name} → ${image.copiedTo}`))),
            blockedPackages.includes(pkg.platform)
              ? h('a', { href: pkg.publishUrl, target: '_blank', rel: 'noreferrer', className: 'beer-pub-link' },
                '打开发布页：' + pkg.publishUrl)
              : h('div', { className: 'beer-muted' }, '发布页已打开：' + pkg.publishUrl),
            h('button', { className: 'beer-btn', onClick: () => copyPackageText(pkg) },
              `复制「${pkg.platform}」文字`),
            packageCopyFailed.includes(pkg.platform) && h('textarea', {
              className: 'beer-editor',
              style: { minHeight: '140px', maxHeight: '260px', flex: 'none', border: '1px solid var(--line)', borderRadius: '8px' },
              readOnly: true,
              spellCheck: false,
              value: pkg.text,
              onFocus: e => e.target.select(),
              'aria-label': `${pkg.platform}发布包文字，请手动全选复制`,
            }),
            h('div', { className: 'beer-muted' },
              '复制文字、上传图片后自己在网页上点发布；Beer 不会自动登录或提交。'))))

        const recordBlock = canPackage && h('div', { className: 'beer-pub-block' },
          h('div', { className: 'beer-pub-block-hd' },
            h('b', null, '发布记录'),
            h('span', { className: 'beer-muted', title: recordPathOf(current.path) }, recordPathOf(current.path))),
          h('div', { className: 'beer-pub-record' }, recordText === null
            ? '加载中…'
            : recordText.trim()
              ? recordText
              : '还没有发布记录。'))

        detail = h('div', { className: 'beer-pane beer-pub-doc' },
          h('div', { className: 'beer-pub-hd' },
            h('b', { title: current.path }, current.title || '（无标题）'),
            h('span', { className: 'beer-chip' + (current.status === '已确认' ? ' warn' : '') }, current.status),
            h('span', { className: 'beer-muted', title: current.path }, current.path)),
          current.status === '成稿' && h('div', { className: 'beer-pub-acts' },
            h('button', { className: 'beer-btn', onClick: approve, disabled: busy }, '仅确认成稿'),
            h('span', { className: 'beer-muted' }, '本地确认后可使用已有平台版本制作发布包。')),
          !rin ? h('div', { className: 'beer-muted' }, '在设置中连接 Rin 后可发布到博客。')
            : current.status === '已发布'
            ? h('div', { className: 'beer-pub-acts' },
              h('button', {
                className: 'beer-btn pri',
                onClick: updateBlog,
                disabled: busy || !hasRinRecord,
                title: hasRinRecord ? '' : '发布记录里没有 Rin 博客的记录，不知道该更新哪一篇',
              }, busy ? '更新中…' : '更新到博客'),
              h('span', { className: 'beer-muted' }, hasRinRecord
                ? '在 Obsidian 里改完正文后点这里，覆盖博客上的同一篇；状态和正文都不动。也可以重看发布包、给知乎 / 小红书补链接。'
                : '发布记录里没有 Rin 博客的记录，没法更新；这里可以重看发布包、给知乎 / 小红书补链接。'))
            : h('div', { className: 'beer-pub-acts' },
              h('button', { className: 'beer-btn pri', onClick: publish, disabled: busy },
                busy ? '发布中…' : current.status === '已确认' ? '重试发布到 Rin 博客' : '确认并发布到 Rin 博客'),
              h('span', { className: 'beer-muted' }, current.status === '已确认'
                ? '已确认但还没发布成功；重试只重跑发布，不会再改一次状态。'
                : '确认后先把状态改成「已确认」，发布成功再改成「已发布」，正文一个字节都不动。')),
          packageButtons,
          recordForm,
          notice && h('div', {
            className: notice.kind === 'bad' ? 'beer-err' : 'beer-toast',
            role: notice.kind === 'bad' ? 'alert' : 'status',
          }, notice.text),
          h('div', { className: 'beer-pub-body' },
            ...packagesBlock,
            packBlock,
            recordBlock,
            h('div', { className: 'beer-pub-block' },
              h('div', { className: 'beer-pub-block-hd' },
                h('b', null, '主稿'),
                h('span', { className: 'beer-muted' }, '逐行对照的基准')),
              h('div', { className: 'beer-pub-main' }, h(MarkdownPreview, { source: current.main, base: current.path }))),
            versions.length === 0
              ? h('div', { className: 'beer-muted' }, '这篇文章还没有平台版本，只会发布主稿。')
              : versions.map(version => {
                const added = version.diff.filter(line => line.type === 'added').length
                const removed = version.diff.filter(line => line.type === 'removed').length
                return h('div', { key: version.platform, className: 'beer-pub-block' },
                  h('div', { className: 'beer-pub-block-hd' },
                    h('b', null, version.platform + '版本'),
                    version.userEdited
                      ? h('span', { className: 'beer-chip bad' }, '你改过')
                      : h('span', { className: 'beer-chip' }, '生成后未改'),
                    h('span', { className: 'beer-muted' }, `相对主稿 +${added} −${removed} 行`)),
                  h('div', { className: 'beer-pub-diff' },
                    version.diff.map((line, i) => h('div', {
                      key: i,
                      className: line.type === 'added' ? 'added' : line.type === 'removed' ? 'removed' : 'same',
                    }, (line.type === 'added' ? '+ ' : line.type === 'removed' ? '- ' : '  ') + (line.text === '' ? ' ' : line.text)))))
              })))
      }

      return h('div', { className: 'beer-pub' + (narrow ? ' narrow' : '') }, listPane, detail)
    }

    // ---- 回收站：列 .trash 里的项，逐项恢复，或手动清空（需确认；没有自动清理） ----
    function TrashView({ onError, openRequest }) {
      const [items, setItems] = useState(() => cachedPage('/trash')?.items ?? null)
      const [busy, setBusy] = useState(false)
      const [preview, setPreview] = useState(null) // 从搜索打开回收站里的 Markdown：只读预览
      const handledOpen = useRef(null)

      const load = useCallback(async () => {
        try { setItems((await getPage('/trash')).items) } catch (e) { onError(e.message) }
      }, [onError])
      useEffect(() => { load() }, [load])

      useEffect(() => {
        if (!openRequest || handledOpen.current === openRequest.nonce) return
        handledOpen.current = openRequest.nonce
        api('GET', '/library/file?path=' + encodeURIComponent(openRequest.path))
          .then(setPreview)
          .catch(e => onError(e.message))
      }, [openRequest])

      const restore = async item => {
        setBusy(true)
        try {
          await api('POST', '/trash/restore', { id: item.id })
          onError('')
          await load()
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      const clear = async () => {
        if (!window.confirm('确定清空回收站？里面的东西会被永久删除，不能恢复。')) return
        setBusy(true)
        try {
          await api('DELETE', '/trash')
          onError('')
          await load()
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      if (!items) return h('div', { className: 'beer-muted' }, '加载中…')
      return h('div', { className: 'beer-trash' },
        h('div', { className: 'beer-trash-hd' },
          h('b', null, `回收站（${items.length}）`),
          h('span', { className: 'beer-muted' }, '删除的东西都移到了库里的 .trash，只有你按「清空回收站」才会真的删掉。'),
          h('button', { className: 'beer-btn', onClick: clear, disabled: busy || !items.length }, '清空回收站…')),
        !items.length
          ? h('div', { className: 'beer-muted' }, '回收站是空的。')
          : items.map(item => h('div', { key: item.id, className: 'beer-trash-item' },
            h('div', { className: 'beer-trash-main' },
              h('b', { title: item.originalPath }, item.originalPath),
              h('span', { className: 'beer-muted' },
                `${item.kind === 'folder' ? '文件夹' : '文件'} · ${fmtSize(item.size)} · ${fmtTime(item.deletedAt)} 删除`)),
            h('button', { className: 'beer-btn', onClick: () => restore(item), disabled: busy }, '恢复'))),
        preview && h('div', { className: 'beer-pane beer-doc', style: { maxHeight: '50vh' } },
          h('div', { className: 'beer-doc-hd' },
            h('b', { title: preview.path }, preview.path),
            h('button', { className: 'beer-btn', onClick: () => setPreview(null) }, '关闭预览')),
          h(MarkdownPreview, { source: preview.content, base: preview.path })))
    }

    // ---- 规则分页：开关、硬 / 软规则、待转正规则和观察次数 ----

    function RuleGroup({ title, rules, empty }) {
      return h('div', { className: 'beer-rule-group' },
        h('b', null, `${title}（${rules.length}）`),
        rules.length === 0
          ? h('div', { className: 'beer-muted' }, empty)
          : rules.map(rule => h('div', { key: rule, className: 'beer-rule-item' },
            h('span', { className: 'beer-rule-text' }, rule))))
    }

    function RulesView({ onError }) {
      const [data, setData] = useState(() => cachedPage('/rules') ?? null)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')

      const load = useCallback(async () => {
        try {
          const next = await getPage('/rules')
          setData(next)
          onError('')
        } catch (e) { onError(e.message) }
      }, [onError])
      useEffect(() => { load() }, [load])

      const toggle = async () => {
        if (!data || busy) return
        const next = !data.enabled
        setBusy(true)
        try {
          await api('PUT', '/rules/settings', { enabled: next })
          await load()
          setNotice(next
            ? '已打开规则学习：之后的改稿可以观察，生成平台版本时会检查硬规则。'
            : '已关闭规则学习：之后的改稿不再学习，生成平台版本也不检查规则。')
          onError('')
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      const promote = async (rule, kind) => {
        if (busy) return
        setBusy(true)
        try {
          await api('POST', '/rules/promote', { rule, kind })
          await load()
          setNotice(`「${rule}」已设为${kind === 'hard' ? '硬规则' : '软规则'}。`)
          onError('')
        } catch (e) { onError(e.message) } finally { setBusy(false) }
      }

      if (!data) return h('div', { className: 'beer-muted' }, '加载中…')
      return h('div', { className: 'beer-rules' },
        h('div', { className: 'beer-rule-head' },
          h('div', null,
            h('b', null, '规则学习'),
            h('div', { className: 'beer-muted' },
              '从你改过的知乎 / 小红书版本里归纳写作规则；同一条规则观察满 3 次才能转正，转正时由你决定放硬规则还是软规则。')),
          h('label', { className: 'beer-switch' },
            h('input', {
              type: 'checkbox', checked: data.enabled, disabled: busy,
              onChange: toggle, 'aria-label': '打开规则学习',
            }),
            h('span', null, data.enabled ? '已打开' : '已关闭（默认）'))),
        h('div', { className: 'beer-muted' },
          '硬规则在生成平台版本后检查并提醒；软规则只作为生成时的提示。关闭时不做任何学习，也不读写规则文件。'),
        notice && h('div', { className: 'beer-muted' }, notice),
        h(RuleGroup, { title: '硬规则', rules: data.hard, empty: '还没有硬规则。' }),
        h(RuleGroup, { title: '软规则', rules: data.soft, empty: '还没有软规则。' }),
        h('div', { className: 'beer-rule-group' },
          h('b', null, `待转正（观察满 3 次，${data.pending.length}）`),
          data.pending.length === 0
            ? h('div', { className: 'beer-muted' },
              data.enabled ? '还没有观察满 3 次的规则。改完平台版本后，到「文章」分页点「观察改稿」。' : '规则学习已关闭；打开后才会积累。')
            : data.pending.map(item => h('div', { key: item.rule, className: 'beer-rule-item' },
              h('span', { className: 'beer-rule-text' }, item.rule),
              h('span', { className: 'beer-chip warn' }, `观察 ${item.count} 次`),
              h('button', { className: 'beer-btn pri', disabled: busy, onClick: () => promote(item.rule, 'hard') }, '设为硬规则'),
              h('button', { className: 'beer-btn', disabled: busy, onClick: () => promote(item.rule, 'soft') }, '设为软规则')))),
        h('div', { className: 'beer-rule-group' },
          h('b', null, `观察次数（${data.observations.length}）`),
          data.observations.length === 0
            ? h('div', { className: 'beer-muted' }, '还没有观察到规则。')
            : data.observations.map(item => h('div', { key: item.rule, className: 'beer-rule-item' },
              h('span', { className: 'beer-rule-text' }, item.rule),
              h('span', { className: 'beer-chip' + (item.count >= 3 ? ' warn' : '') }, `${item.count} / 3 次`)))))
    }

    // ---- 日程与待办（#49）：独立卡片，只依赖 /schedule 的读、勾选、删除接口 ----
    // 保持自包含：不读 HomeView 的 state，也不改 HomeView 的布局；
    // #47 的两栏首页可以直接把它放进左栏。分组 / 时间标签 / 汇总都由服务端算好。

    function scheduleWhenClass(item) {
      if (item.past) return 'beer-sched-when muted'
      if (item.overdue) return 'beer-sched-when bad'
      if (item.when?.kind === 'plan') return 'beer-sched-when plan'
      if (item.when?.kind === 'estimate' || item.when?.kind === 'none') return 'beer-sched-when muted'
      return 'beer-sched-when'
    }

    /**
     * 月历点日期后，左侧列表按这一天找：事项自己的事件 / 计划日、截止日，或任一步骤的日期。
     * 同时有计划日和截止日的事项点两天都能命中（月历这两天也各自有标记）。
     */
    function scheduleItemOnDate(item, date) {
      if (!date) return false
      if ((item.date ?? item.scheduled ?? item.due) === date) return true
      if (item.due === date || item.scheduled === date) return true
      return (item.subtasks ?? []).some(child => scheduleItemOnDate(child, date))
    }

    /** 2026-11-13 → 「11 月 13 日」；和首页日期一样按本机时区解析。 */
    function scheduleDayLabel(date) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date ?? ''))
      if (!m) return date || ''
      return `${Number(m[2])} 月 ${Number(m[3])} 日`
    }

    // 「排到…」菜单用：本机日期加减 / 星期几，和服务端的 today / weekEnd 对齐。
    function schedDate(text) {
      const [year, month, day] = String(text ?? '').split('-').map(Number)
      return new Date(year, month - 1, day)
    }

    function schedDateText(date) {
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    }

    function schedAddDays(text, days) {
      const date = schedDate(text)
      date.setDate(date.getDate() + days)
      return schedDateText(date)
    }

    function schedWeekday(text) {
      return WEEKDAYS[schedDate(text).getDay()] ?? ''
    }

    function scheduleEstimateLabel(minutes) {
      if (minutes >= 60) {
        const hours = minutes / 60
        return `约 ${Number.isInteger(hours) ? hours : hours.toFixed(1)} 小时`
      }
      return `约 ${minutes} 分钟`
    }

    /** 今天 / 明天 / 这周剩下的日子；按日期去重。 */
    function schedulePlanOptions(data) {
      if (!data?.today) return []
      const options = [
        { date: data.today, label: '今天' },
        { date: schedAddDays(data.today, 1), label: '明天' },
      ]
      if (data.weekEnd) {
        for (let date = schedAddDays(data.today, 2); date <= data.weekEnd; date = schedAddDays(date, 1)) {
          options.push({ date, label: schedWeekday(date) })
        }
      }
      const seen = new Set()
      return options.filter(option => {
        if (seen.has(option.date)) return false
        seen.add(option.date)
        return true
      })
    }

    function SchedulePlanMenu({ item, options, busy, onPick }) {
      return h('div', { className: 'beer-sched-planmenu' },
        options.map(option => h('button', {
          key: option.date,
          type: 'button',
          disabled: busy,
          className: option.date === item.scheduled ? 'on' : '',
          onClick: () => onPick(item, option.date),
        }, option.label)),
        item.scheduled
          ? h('button', {
            type: 'button', className: 'clear', disabled: busy,
            onClick: () => onPick(item, null),
          }, '取消排期')
          : null)
    }

    function ScheduleItem({
      item, busy, today, planOpen, planOptions, onPlanToggle, onPlanPick,
      onToggle, onDelete, onOpenArticle, selectedDate,
    }) {
      const event = item.kind === 'event'
      const meta = []
      for (const tag of item.tags ?? []) meta.push(h('span', { key: 'tag-' + tag, className: 'beer-chip' }, tag))
      if (item.deadline) {
        meta.push(h('span', {
          key: 'deadline',
          className: 'beer-chip' + (item.deadline.overdue ? ' bad' : ''),
        }, item.deadline.label))
      }
      if (item.recurrence) {
        // 服务端会给出中文 recurrenceLabel；拿不到时退回文件里的原文，不在客户端再解析规则。
        const label = item.recurrenceLabel || item.recurrence
        meta.push(h('span', { key: 'rec', className: 'beer-chip', title: `重复：${label}` }, '↻ ' + label))
      }
      if (item.reminderError) {
        meta.push(h('span', { key: 'rem', className: 'beer-sched-ico bad', title: item.reminderError }, '✉ 提醒没建成'))
      } else if (item.reminderLabel) {
        meta.push(h('span', { key: 'rem', className: 'beer-sched-ico' }, '✉ ' + item.reminderLabel))
      }
      if (typeof item.location === 'string' && item.location.trim()) {
        meta.push(h('span', { key: 'loc', className: 'beer-sched-ico', title: '地点' }, '地点 ' + item.location.trim()))
      }
      if (item.source) meta.push(h('span', { key: 'src', className: 'beer-sched-ico' }, '来自 ' + item.source))
      if (event && item.past && !item.done) meta.push(h('span', { key: 'ended', className: 'beer-sched-ico' }, '已结束'))
      if (item.startsInMinutes != null) {
        meta.push(h('span', { key: 'soon', className: 'beer-sched-ico acc' }, `还有 ${item.startsInMinutes} 分钟`))
      }
      if (item.subtaskCount > 0) {
        meta.push(h('span', { key: 'steps', className: 'beer-sched-ico' }, `${item.subtaskDone} / ${item.subtaskCount} 步`))
      }
      if (item.articlePath && onOpenArticle) {
        meta.push(h('button', {
          key: 'article', className: 'beer-linkbtn',
          onClick: () => onOpenArticle(item.articlePath),
        }, '↗ 打开文章'))
      }
      const canPlan = item.when?.kind === 'plan' || item.group === 'unscheduled' || Boolean(item.parentId)
      const planButton = canPlan
        ? h('button', {
          type: 'button',
          className: 'beer-btn beer-sched-planbtn',
          title: item.scheduled ? '改计划日 / 取消排期' : '排到某天',
          disabled: busy,
          onClick: () => onPlanToggle(item.id),
        }, item.scheduled ? '改期…' : '排到…')
        : null

      // 子步骤：进度之外，每一步都能单独勾选 / 排到某天；计划日已过的只显示计划日，不标红。
      const stepRows = (item.subtasks ?? []).length
        ? h('div', { className: 'beer-sched-steps' },
          item.subtasks.map(step => h('div', {
            key: step.id,
            className: 'beer-sched-stepwrap',
          },
            h('div', {
              className: 'beer-sched-step' + (step.done ? ' done' : '') +
                (step.when?.kind === 'plan' ? ' on' : ''),
            },
              h('button', {
                type: 'button',
                role: 'checkbox',
                'aria-checked': step.done,
                'aria-label': step.done ? '取消完成这一步' : '完成这一步',
                className: 'beer-sched-sbox' + (step.done ? ' on' : ''),
                disabled: busy,
                onClick: () => onToggle(step),
              }, step.done ? '✓' : ''),
              h('span', { className: 'beer-sched-steptitle' }, step.title),
              step.durationMinutes != null
                ? h('span', { className: 'beer-sched-sest' }, scheduleEstimateLabel(step.durationMinutes))
                : null,
              step.when?.kind === 'plan'
                ? h('span', { className: 'beer-chip warn' }, step.scheduled === today ? '已排到今天' : `已排到${schedWeekday(step.scheduled)}`)
                : null,
              h('button', {
                type: 'button',
                className: 'beer-sched-splan',
                disabled: busy,
                title: step.scheduled ? '改计划日 / 取消排期' : '把这一步排到某天',
                onClick: () => onPlanToggle(step.id),
              }, step.scheduled ? '改期…' : '排到…')),
            planOpen === step.id
              ? h(SchedulePlanMenu, {
                item: step, options: planOptions, busy, onPick: onPlanPick,
              })
              : null)))
        : null

      // 月历选中的日期（#52）：事项自己的日期或任一步骤排在这天时高亮。
      const onSelectedDay = Boolean(selectedDate) && scheduleItemOnDate(item, selectedDate)

      return h('div', { className: 'beer-sched-itemwrap' },
        h('div', {
          className: 'beer-sched-item' + (item.done ? ' done' : '') + (item.past ? ' past' : '')
            + (onSelectedDay ? ' selected' : ''),
        },
          event
            ? h('span', { className: 'beer-sched-dot', title: '有具体时刻，不需要勾选' }, '·')
            : h('button', {
              type: 'button',
              role: 'checkbox',
              'aria-checked': item.done,
              'aria-label': item.done ? '取消完成' : '标记完成',
              title: item.done ? '取消完成' : '完成（写回 日程.md）',
              className: 'beer-sched-box' + (item.done ? ' on' : ''),
              disabled: busy,
              onClick: () => onToggle(item),
            }, item.done ? '✓' : ''),
          item.when?.day
            ? h('span', { className: scheduleWhenClass(item) },
              h('span', { className: 'beer-sched-day' }, item.when.day), item.when.time)
            : h('span', { className: scheduleWhenClass(item) }, item.when?.label ?? ''),
          h('div', { className: 'beer-sched-body' },
            h('div', { className: 'beer-sched-title' },
              item.title || '（无标题）',
              item.parentTitle
                ? h('span', { className: 'beer-sched-stepctx' }, ` · ${item.parentTitle} 第 ${item.stepIndex} 步`)
                : null),
            stepRows,
            meta.length ? h('div', { className: 'beer-sched-meta' }, meta) : null),
          planButton,
          h('button', {
            type: 'button', className: 'beer-sched-del', title: '删除这一条和它的子步骤',
            disabled: busy, onClick: () => onDelete(item),
          }, '删除')),
        planOpen === item.id
          ? h(SchedulePlanMenu, {
            item, options: planOptions, busy, onPick: onPlanPick,
          })
          : null)
    }

    function ScheduleCard({
      onError, onOpenArticle, onChanged, onSayInChat, selectedDate, onSelectDate, refreshKey = 0,
    }) {
      const [data, setData] = useState(() => cachedPage('/schedule') ?? null)
      const [view, setView] = useState('timeline')
      const [showLater, setShowLater] = useState(false)
      const [busyId, setBusyId] = useState('')
      const [planFor, setPlanFor] = useState('')
      const [quickText, setQuickText] = useState('')
      const [adding, setAdding] = useState(false)
      const rootRef = useRef(null)

      const load = useCallback(async () => {
        try {
          setData(await getPage('/schedule'))
          onError('')
        } catch (e) { onError(e.message) }
      }, [onError])
      // refreshKey 变化时重新拉一次：对话里改了日程，左栏很快能看到。
      useEffect(() => { load() }, [load, refreshKey])

      // 快速添加（#50）：回车保存到 日程.md，来源「快速添加」。服务端解析日期 / 时刻，
      // 解析不了日期也照样存一条没有日期的待办。
      const quickAdd = async () => {
        const text = quickText.trim()
        if (!text || adding) return
        setAdding(true)
        try {
          await api('POST', '/schedule/quick-add', { text })
          setQuickText('')
          await load()
          onChanged?.()
          onError('')
        } catch (e) { onError(e.message) } finally { setAdding(false) }
      }

      // 「在对话里说」只把输入放进右侧对话草稿，不发送、不自动问 AI。
      const sayInChat = () => {
        const text = quickText.trim()
        if (text) onSayInChat?.(text)
      }

      const quickAddRow = h('form', {
        className: 'beer-sched-add',
        onSubmit: event => { event.preventDefault(); quickAdd() },
      },
        h('input', {
          type: 'text',
          value: quickText,
          placeholder: '＋ 加一条，比如「周五前交稿」「明天 14:00 开会」「做一期讲解视频，约 6 小时」，回车保存',
          'aria-label': '快速添加日程',
          disabled: adding,
          onChange: event => setQuickText(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'beer-btn',
          disabled: !quickText.trim() || !onSayInChat,
          title: '把这句话放进右侧对话草稿，不自动发送',
          onClick: sayInChat,
        }, '在对话里说'))

      // 小月历点到某天（#52）：切回按时间视图，必要时展开「以后」，然后滚到第一条匹配的事项。
      useEffect(() => {
        if (!selectedDate) return
        setView('timeline')
        const inLater = (data?.groups ?? []).some(group =>
          group.key === 'later' && group.items.some(item => scheduleItemOnDate(item, selectedDate)))
        if (inLater) setShowLater(true)
      }, [selectedDate, data])

      useEffect(() => {
        if (!selectedDate) return
        const node = rootRef.current?.querySelector?.('.beer-sched-item.selected')
        if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
      }, [selectedDate, view, showLater, data])

      const toggle = async item => {
        if (busyId) return
        setBusyId(item.id)
        try {
          await api('POST', '/schedule/items/complete', {
            id: item.id, done: !item.done, baseVersion: data.version,
          })
          await load()
          onChanged?.()
          onError('')
        } catch (e) { onError(e.message) } finally { setBusyId('') }
      }

      const remove = async item => {
        if (busyId) return
        const label = item.title || '这一条'
        if (!window.confirm(`删除「${label}」？\n日程.md 里这一行和它缩进的子步骤会一起删掉。`)) return
        setBusyId(item.id)
        try {
          await api('POST', '/schedule/items/delete', { id: item.id, baseVersion: data.version })
          await load()
          onChanged?.()
          onError('')
        } catch (e) { onError(e.message) } finally { setBusyId('') }
      }

      // 「排到…」：设置 / 清除 ⏳ 计划日；父事项和子步骤都走同一对接口。
      const pickPlan = async (item, date) => {
        if (busyId) return
        setBusyId(item.id)
        try {
          await api('POST', date ? '/schedule/items/schedule' : '/schedule/items/unschedule',
            date
              ? { id: item.id, scheduled: date, baseVersion: data.version }
              : { id: item.id, baseVersion: data.version })
          setPlanFor('')
          await load()
          onChanged?.()
          onError('')
        } catch (e) { onError(e.message) } finally { setBusyId('') }
      }

      const togglePlan = id => setPlanFor(current => current === id ? '' : id)

      const viewSwitch = h('div', { className: 'beer-sched-seg', role: 'tablist', 'aria-label': '日程视图' },
        [['timeline', '按时间'], ['all', '全部'], ['done', '已完成']].map(([key, label]) => h('button', {
          key, type: 'button', role: 'tab', 'aria-selected': view === key,
          className: view === key ? 'on' : '', onClick: () => setView(key),
        }, label)))

      if (!data) {
        return h('div', { ref: rootRef, className: 'beer-home-card beer-sched' },
          h('div', { className: 'beer-sched-hd' }, h('b', null, '日程与待办'), viewSwitch),
          quickAddRow,
          h('div', { className: 'beer-sched-empty' }, '加载中…'))
      }

      const planOptions = schedulePlanOptions(data)
      const renderItems = items => items.map(item => h(ScheduleItem, {
        key: item.id,
        item,
        busy: Boolean(busyId),
        today: data.today,
        planOpen: planFor,
        planOptions,
        onPlanToggle: togglePlan,
        onPlanPick: pickPlan,
        onToggle: toggle,
        onDelete: remove,
        onOpenArticle,
        selectedDate,
      }))
      const selectedMatched = !selectedDate
        || (data.items ?? []).some(item => scheduleItemOnDate(item, selectedDate))

      const activeGroups = (data.groups ?? []).filter(group => group.count > 0)
      const allEntries = data.entries ?? data.items ?? []
      const emptyText = data.exists
        ? '今天没有日程。'
        : '在上方输入一件事，回车保存到资料库的「日程.md」。'
      let body
      if (view === 'done') {
        body = data.done?.length
          ? h('div', { className: 'beer-sched-group' },
            h('div', { className: 'beer-sched-gt' }, '已完成', h('span', { className: 'muted' }, `· ${data.done.length}`)),
            renderItems(data.done))
          : h('div', { className: 'beer-sched-empty' }, data.exists ? '还没有完成的事项。' : emptyText)
      } else if (view === 'all') {
        body = allEntries.length
          ? h('div', { className: 'beer-sched-group' },
            h('div', { className: 'beer-sched-gt' }, '全部未完成', h('span', { className: 'muted' }, `· ${allEntries.length}`)),
            renderItems(allEntries))
          : h('div', { className: 'beer-sched-empty' }, emptyText)
      } else {
        body = activeGroups.length
          ? h('div', { className: 'beer-sched-groups' }, activeGroups.map(group => {
            const later = group.key === 'later'
            const unscheduled = group.key === 'unscheduled'
            const collapsed = later && !showLater
            const head = h(later ? 'button' : 'div', {
              key: 'head',
              type: later ? 'button' : undefined,
              className: 'beer-sched-gt' + (group.key === 'overdue' ? ' bad' : '') + (later ? ' click' : ''),
              onClick: later ? () => setShowLater(value => !value) : undefined,
            },
            group.label,
            h('span', { className: 'muted' }, `· ${group.count}`),
            unscheduled && group.subtitle
              ? h('span', { className: 'beer-sched-sub' }, group.subtitle)
              : null,
            later ? h('span', { className: 'muted' }, collapsed ? '（默认收起，点开）' : '（收起）') : null)
            return h('div', { key: group.key, className: 'beer-sched-group' + (unscheduled ? ' nodate' : '') },
              head, collapsed ? null : renderItems(group.items))
          }))
          : h('div', { className: 'beer-sched-empty' }, emptyText)
      }

      return h('div', { ref: rootRef, className: 'beer-home-card beer-sched' },
        h('div', { className: 'beer-sched-hd' },
          h('b', null, '日程与待办'),
          h('span', { className: 'beer-chip' }, String(allEntries.length)),
          selectedDate && h('button', {
            type: 'button',
            className: 'beer-sched-jump',
            title: '再点一次这个日期，或点这里取消',
            onClick: () => onSelectDate?.(selectedDate),
          }, `跳到 ${scheduleDayLabel(selectedDate)} ✕`),
          viewSwitch),
        quickAddRow,
        selectedDate && !selectedMatched
          && h('div', { className: 'beer-sched-empty' }, `选中的 ${scheduleDayLabel(selectedDate)} 没有未完成的日程。`),
        body)
    }

    // ---- 首页小月历（#52）：只读 GET /schedule 的 calendar，和左侧列表共享选中的日期 ----
    // 不自己解析 日程.md：点和红字全部由服务端 calendarMonth 从同一份事项算出。

    const CAL_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

    function shiftCalendarMonth(year, month, delta) {
      const index = year * 12 + month - 1 + delta
      return { year: Math.floor(index / 12), month: index % 12 + 1 }
    }

    function CalendarCard({ selectedDate, onSelectDate, refreshKey, onError }) {
      const [month, setMonth] = useState('') // '' = 今天所在的月份
      const [calendar, setCalendar] = useState(() => cachedPage('/schedule')?.calendar ?? null)

      useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const data = await getPage('/schedule' + (month ? `?month=${month}` : ''))
            if (alive) {
              setCalendar(data.calendar ?? null)
              onError('')
            }
          } catch (e) {
            if (alive) onError(e.message)
          }
        }
        load()
        return () => { alive = false }
      }, [month, refreshKey, onError])

      if (!calendar) {
        return h('div', { className: 'beer-home-card beer-cal' },
          h('div', { className: 'beer-cal-hd' }, h('b', null, '月历')),
          h('div', { className: 'beer-home-empty' }, '加载中…'))
      }

      const go = delta => {
        const next = shiftCalendarMonth(calendar.year, calendar.month, delta)
        setMonth(`${next.year}-${String(next.month).padStart(2, '0')}`)
      }
      const choose = day => {
        if (!day.inMonth) setMonth(day.date.slice(0, 7))
        onSelectDate?.(day.date)
      }
      const dayTitle = day => [day.date, day.event ? '有时刻' : '', day.due ? '有截止' : '',
        day.overdue ? '有逾期' : ''].filter(Boolean).join(' · ')

      return h('div', { className: 'beer-home-card beer-cal' },
        h('div', { className: 'beer-cal-hd' },
          h('b', null, `${calendar.year} 年 ${calendar.month} 月`),
          h('div', { className: 'beer-cal-nav' },
            h('button', { type: 'button', title: '上个月', 'aria-label': '上个月', onClick: () => go(-1) }, '‹'),
            h('button', { type: 'button', title: '下个月', 'aria-label': '下个月', onClick: () => go(1) }, '›'))),
        h('div', { className: 'beer-cal-grid' },
          CAL_WEEKDAYS.map(name => h('span', { key: 'h-' + name, className: 'beer-cal-h' }, name)),
          calendar.days.map(day => h('button', {
            key: day.date,
            type: 'button',
            title: dayTitle(day),
            className: 'beer-cal-day'
              + (day.inMonth ? '' : ' out')
              + (day.today ? ' today' : '')
              + (day.overdue ? ' overdue' : '')
              + (selectedDate === day.date ? ' selected' : ''),
            onClick: () => choose(day),
          },
            String(day.day),
            (day.event || day.due) && h('span', { className: 'beer-cal-dots' },
              day.event && h('i', { className: 'ev' }),
              day.due && h('i', { className: 'dl' }))))),
        h('div', { className: 'beer-cal-legend' },
          h('span', null, h('i', { className: 'ev' }), '有时刻'),
          h('span', null, h('i', { className: 'dl' }), '截止'),
          h('span', { className: 'late' }, '红字 = 有逾期')))
    }


    // ---- 首页：两栏骨架（左「日程与待办」，右「小月历 → 等你处理 → 今天的未知之境 → 正在写 → 录音」） ----

    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

    /** 2026-11-12 → 「11 月 12 日 周四」；按本机时区解析，不经过 UTC。 */
    function fmtHomeDate(iso) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''))
      if (!m) return iso || ''
      const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
      return `${Number(m[2])} 月 ${Number(m[3])} 日 ${WEEKDAYS[date.getDay()]}`
    }

    // ---- 等你处理（#48）：自包含的一块，首页布局（#47）只负责把它放到右侧一列。
    // 类型图标：稿 = 成稿待确认，发 = 已确认还没发，冲 = 编辑冲突；按钮写具体动作。

    const pad2 = n => String(n).padStart(2, '0')
    const clockOf = date => `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
    const startOfLocalDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

    /** 状态时间 → 「今天 10:30」「昨天 21:40」「11月3日 09:00」。 */
    function formatStatusTime(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      const now = new Date()
      const days = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000)
      if (days <= 0) return `今天 ${clockOf(date)}`
      if (days === 1) return `昨天 ${clockOf(date)}`
      if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${clockOf(date)}`
      return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clockOf(date)}`
    }

    /** 发现时间 → 「刚刚」「10 分钟前」「3 小时前」「昨天 21:40」「11月3日」。 */
    function formatRelativeTime(value) {
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return ''
      const now = new Date()
      const ms = now.getTime() - date.getTime()
      if (ms < 60_000) return '刚刚'
      if (ms < 3_600_000) return `${Math.floor(ms / 60_000)} 分钟前`
      if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)} 小时前`
      const days = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86_400_000)
      if (days === 1) return `昨天 ${clockOf(date)}`
      if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`
      return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`
    }

    function formatWords(value) {
      return String(Number.isFinite(value) ? value : 0).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    function WaitingRow({ icon, tone, title, titleAttr, sub, platforms, action, actionClass, actionTitle, onAction }) {
      return h('div', { className: 'beer-wait-row' },
        h('span', { className: 'beer-wait-ic' + (tone ? ' ' + tone : '') }, icon),
        h('div', { className: 'beer-wait-bd' },
          h('div', { className: 'beer-wait-tt', title: titleAttr || title }, title),
          h('div', { className: 'beer-wait-sub' }, sub),
          platforms && platforms.length > 0 && h('div', { className: 'beer-wait-plats' },
            platforms.map(platform => h('span', {
              key: platform.platform,
              className: 'beer-wait-plat' + (platform.state === '已生成' ? ' y' : platform.state === '待发' ? ' p' : ' n'),
            }, platform.state === '已生成'
              ? `${platform.platform} ✓ ${platform.state}`
              : `${platform.platform} ${platform.state}`)))),
        action && h('button', {
          type: 'button',
          className: 'beer-btn beer-wait-act' + (actionClass ? ' ' + actionClass : ''),
          title: actionTitle,
          onClick: onAction,
        }, action))
    }

    function WaitingCard({ tasks, onOpenTab, onOpenConflict }) {
      const pending = tasks?.publishPending ?? []
      const conflicts = tasks?.editConflicts ?? []
      const waitingFinals = pending.filter(item => item.status === '成稿')
      const longest = waitingFinals.reduce((max, item) => Math.max(max, item.waitedDays || 0), 0)
      const count = pending.length + conflicts.length
      return h('div', { className: 'beer-wait' },
        h('div', { className: 'beer-home-card-hd' },
          h('b', null, '等你处理'),
          h('span', { className: 'beer-chip' + (count ? ' bad' : '') }, String(count)),
          waitingFinals.length > 0 && h('span', { className: 'beer-muted beer-wait-longest' },
            `最久的已等 ${longest} 天`)),
        count === 0 && h('div', { className: 'beer-home-empty' }, '今天没有要处理的事。'),
        pending.map(item => item.status === '已确认'
          ? h(WaitingRow, {
            key: 'confirmed-' + item.path,
            icon: '发',
            tone: 'ok',
            title: item.title,
            titleAttr: item.path,
            sub: ['已确认，还没发出 · ', formatStatusTime(item.statusTime)
              ? `${formatStatusTime(item.statusTime)} 确认`
              : '确认时间未知'],
            platforms: item.platforms,
            action: '去发布',
            actionTitle: '去发布页发布这篇已确认的文章',
            onAction: () => onOpenTab('publish'),
          })
          : h(WaitingRow, {
            key: 'final-' + item.path,
            icon: '稿',
            tone: 'warn',
            title: item.title,
            titleAttr: item.path,
            sub: [
              '成稿待确认 · ',
              `${formatWords(item.words)} 字 · `,
              item.waitedLong
                ? h('b', { key: 'waited' }, `等了 ${item.waitedDays} 天`)
                : `等了 ${item.waitedDays} 天`,
            ],
            platforms: item.platforms,
            action: '确认',
            actionClass: 'pri',
            actionTitle: '去发布页确认并发布这篇成稿',
            onAction: () => onOpenTab('publish'),
          })),
        conflicts.map(item => h(WaitingRow, {
          key: 'conflict-' + item.path,
          icon: '冲',
          tone: 'bad',
          title: item.path,
          sub: ['编辑冲突 · 文件在其他地方改过',
            formatRelativeTime(item.detectedAt) ? ` · ${formatRelativeTime(item.detectedAt)}` : ''],
          action: '对比',
          actionTitle: '打开这份文件对比两个版本',
          onAction: () => onOpenConflict(item.path),
        })))
    }

    function UnknownHomeCard({ unknown, onOpenTab }) {
      const state = unknownRunState(unknown.run)
      return h('div', { className: 'beer-home-card' },
        h('div', { className: 'beer-home-card-hd' },
          h('b', null, '今天的未知之境'),
          h('button', { className: 'beer-linkbtn', onClick: () => onOpenTab('unknown') }, unknown.exists ? '阅读 →' : '查看 →')),
        unknown.exists && h('div', { className: 'beer-home-brieftitle' }, unknown.title),
        state && !(unknown.exists && state.tone === 'ok') && h('span', { className: 'tc-st ' + state.tone, role: 'status' }, h('i'), state.text))
    }

    function HomeView({
      catalog, narrow, onOpenTab, onOpenArticle, onOpenConflict, onError, onSayInChat,
    }) {
      const { reminder } = React.useContext(Connections)
      const [home, setHome] = useState(() => cachedPage('/home') ?? null)
      // #52：小月历和左侧「日程与待办」共用选中的日期；再点同一天清除。
      const [selectedDate, setSelectedDate] = useState('')
      // 勾选 / 删除 / 对话里改了日程后让小月历重新算点和红字，也让左栏日程卡立刻重读。
      const [scheduleRefresh, setScheduleRefresh] = useState(0)
      const selectDate = date => setSelectedDate(current => (current === date ? '' : date))

      useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const first = await getPage('/home')
            if (!alive) return
            setHome(first)
            onError('')
          } catch (e) {
            if (alive) onError(e.message)
            return
          }
        }
        load()
        return () => { alive = false }
      }, [onError])

      // 对话里的 AI 直接写 日程.md，面板没有经手。每 5 秒和回到窗口时看一次版本，变了就重读。
      const scheduleChanged = useRef(null)
      scheduleChanged.current = () => {
        wrote('/schedule')
        refreshHome()
      }
      useEffect(() => {
        let alive = true, last
        const look = async () => {
          if (document.hidden) return
          try {
            const { version } = await api('GET', '/schedule')
            if (!alive) return
            if (last !== undefined && version !== last) scheduleChanged.current()
            last = version
          } catch { /* 下次再看，读取失败由日程卡片提示 */ }
        }
        look()
        const timer = setInterval(look, 5000)
        window.addEventListener('focus', look)
        return () => { alive = false; clearInterval(timer); window.removeEventListener('focus', look) }
      }, [])
      const refreshHome = async () => {
        try { setHome(await getPage('/home')) } catch {}
        setScheduleRefresh(value => value + 1)
      }

      if (!home) return h('div', { className: 'beer-muted' }, '加载中…')
      const { tasks, week } = home
      const pending = tasks.publishPending ?? []
      const conflicts = tasks.editConflicts ?? []
      const writing = tasks.writing ?? []
      const openCount = pending.length + conflicts.length
      // #49：日程数字来自 GET /home 的 schedule.summary；完整列表由卡片自己读 /schedule。
      const scheduleSummary = home.schedule?.summary ?? { today: 0, overdue: 0, dueThisWeek: 0, unscheduled: 0 }

      return h('div', { className: 'beer-home' + (narrow ? ' narrow' : '') },
        h('div', { className: 'beer-home-head' },
          h('h1', null, fmtHomeDate(home.date)),
          h('span', { className: 'beer-home-sum' },
            `今天 ${scheduleSummary.today} 件 · `,
            scheduleSummary.overdue > 0 ? h('b', null, `${scheduleSummary.overdue} 件逾期`) : '没有逾期',
            ` · 本周还有 ${scheduleSummary.dueThisWeek} 件到期 · `,
            openCount > 0 ? h('b', null, `${openCount} 件等你处理`) : `${openCount} 件等你处理`,
            ` · ${scheduleSummary.unscheduled} 件没排期`),
          h('span', { className: 'beer-home-week' },
            `本周产出：新素材 ${week.materials} · 成稿 ${week.drafts} · 已发布 ${week.published}`)),
        h('div', { className: 'beer-home-grid' },
          h(ScheduleCard, {
            onError, onOpenArticle, onChanged: refreshHome, onSayInChat,
            selectedDate, onSelectDate: selectDate,
            refreshKey: `${scheduleRefresh}-${!!reminder}`,
          }),
          h('div', { className: 'beer-home-col' },
            // 右栏顺序固定为：小月历（#52）→ 等你处理（#48）
            // → 今天的未知之境（#92）→ 正在写 → 录音。
            h(CalendarCard, {
              selectedDate, onSelectDate: selectDate,
              refreshKey: scheduleRefresh, onError,
            }),
            h('div', { className: 'beer-home-card' },
              h(WaitingCard, { tasks, onOpenTab, onOpenConflict })),
            (tasks.unknown?.exists || tasks.unknown?.run) && h(UnknownHomeCard, { unknown: tasks.unknown, onOpenTab }),
            h('div', { className: 'beer-home-card' },
              h('div', { className: 'beer-home-card-hd' },
                h('b', null, '正在写'),
                h('span', { className: 'beer-chip' }, String(writing.length)),
                h('button', { type: 'button', className: 'beer-linkbtn', onClick: () => onOpenTab('articles') }, '去文章页 →')),
              writing.length === 0
                ? h('div', { className: 'beer-home-empty' }, '没有在写的文章。')
                : writing.map(article => h('button', {
                  key: article.path, type: 'button', className: 'beer-home-art', title: article.path,
                  onClick: () => (onOpenArticle ? onOpenArticle(article.path) : onOpenTab('articles')),
                },
                  h('span', { className: 'beer-chip' }, article.status),
                  h('b', null, article.title),
                  // 粗略里程碑进度（选题 15 / 草稿 50），按状态估算，不是真实字数完成度。
                  article.progress != null && h('span', {
                    className: 'beer-bar',
                    title: `粗略进度：${article.status} ${article.progress}%（按状态估算）`,
                  }, h('i', { style: { width: Math.max(2, article.progress) + '%' } }))))),
            catalogStatus(catalog) && h('div', { className: 'beer-home-rec' },
              h('b', null, '托管 Home'),
              h('span', null, catalogStatus(catalog)),
              h(ManagedTasks, { compact: true }),
              h('button', { type: 'button', className: 'beer-linkbtn', onClick: () => onOpenTab('recordings') },
                '去任务中心 →')))))
    }

    // ---- 素材分页：类型 / 标签 / 状态筛选、素材卡片、标签表编辑；点卡片用 LibraryView 预览 ----

    function CaptureMaterial({ onCancel, onSaved, capabilities, onSubmitLinks }) {
      const [title, setTitle] = useState('')
      const [content, setContent] = useState('')
      const [link, setLink] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [handled, setHandled] = useState(false)
      useEffect(() => {
        setHandled(false)
        if (!link || !content.trim()) return
        let active = true
        const timer = setTimeout(() => api('POST', '/managed/links/inspect', { text: content, preferSubtitles: true })
          .then(({ items }) => { if (active) setHandled(items.some(item => item.operation)) }).catch(() => {}), 200)
        return () => { active = false; clearTimeout(timer) }
      }, [link, content])
      const submit = async e => {
        e.preventDefault()
        if (busy || !content.trim()) return
        setBusy(true)
        setError('')
        try {
          const name = title.trim() || content.trim().split(/\r?\n/)[0].replace(/\s+/g, ' ').slice(0, 40)
          const result = link
            ? await api('POST', '/materials/import/url', { title: title.trim(), url: content, saveOnFailure: true })
            : await api('POST', '/materials/import/text', { title: name, content })
          onSaved(result)
        } catch (e) {
          setError(e.message)
          setBusy(false)
        }
      }
      return h('form', { className: 'beer-tagbar beer-capture', onSubmit: submit },
        h('div', { className: 'beer-rowo' },
          h('button', { type: 'button', className: 'beer-pill' + (!link ? ' on' : ''), 'aria-pressed': !link, onClick: () => setLink(false) }, '文字'),
          h('button', { type: 'button', className: 'beer-pill' + (link ? ' on' : ''), 'aria-pressed': link, onClick: () => setLink(true) }, '网址')),
        h('input', {
          value: title, 'aria-label': '素材标题', maxLength: 100,
          onChange: e => setTitle(e.target.value), placeholder: link ? '标题（可选）' : '标题（留空时取正文首行）',
        }),
        h('textarea', {
          value: content, 'aria-label': link ? '素材网址' : '素材正文', autoFocus: true,
          onChange: e => setContent(e.target.value), placeholder: link ? '粘贴网址或分享文字' : '写下或粘贴一段文字…',
        }),
        error && h('div', { className: 'beer-err', role: 'alert' }, error),
        h('div', { className: 'beer-rowo' },
          h('span', { className: 'beer-muted', style: { flex: '1 1 180px' } }, link
            ? handled ? '任务中心可以保存这条链接的正文或转写视频。在这里只保存网址。'
              : capabilities.web ? '普通网页联网提取正文，视频和社交平台链接只保存网址。' : '只保存网址。'
            : '以 Markdown 格式保存在当前资料库。'),
          h('button', { className: 'beer-btn', type: 'button', disabled: busy, onClick: onCancel }, '取消'),
          handled && h('button', { className: 'beer-btn', type: 'button', disabled: busy, onClick: () => onSubmitLinks(content) }, '去任务中心处理'),
          h('button', { className: 'beer-btn pri', type: 'submit', disabled: busy || !content.trim() }, busy ? '保存中…' : '保存素材')))
    }

    function MaterialsView({ narrow, onError, openRequest, capabilities, notify, vaultPath, onSubmitLinks }) {
      const [data, setData] = useState(() => cachedPage('/materials') ?? null)
      const [filter, setFilter] = useState({ type: '', tag: '', status: '' })
      const [detail, setDetail] = useState(null)
      const [capturing, setCapturing] = useState(false)
      const [editingTags, setEditingTags] = useState(false)
      const [tagDraft, setTagDraft] = useState([])
      const [tagInput, setTagInput] = useState('')
      const [tagMsg, setTagMsg] = useState('')
      const [savingTags, setSavingTags] = useState(false)
      // 多选素材 → 放进选题（#13）：勾选卡片，选一篇状态为「选题」的文章，调 /topics/materials。
      const [selectMode, setSelectMode] = useState(false)
      const [selected, setSelected] = useState([])
      const [topics, setTopics] = useState(null)
      const [topicPath, setTopicPath] = useState('')
      const [adding, setAdding] = useState(false)
      const [selectMsg, setSelectMsg] = useState('')

      const wanted = useRef('')
      const load = useCallback(async () => {
        const params = new URLSearchParams()
        for (const key of ['type', 'tag', 'status']) if (filter[key]) params.set(key, filter[key])
        const path = '/materials' + (params.toString() ? '?' + params.toString() : '')
        wanted.current = path
        const cached = cachedPage(path)
        if (cached) setData(cached)
        try {
          const next = await getPage(path)
          if (wanted.current === path) setData(next)
          onError('')
        } catch (e) { onError(e.message) }
      }, [filter, onError])

      // 浏览旧库时不写说明和标签表。素材首次保存时服务端才会初始化它们。
      useEffect(() => { load() }, [load])

      const captured = result => {
        setCapturing(false)
        setDetail(result.entry)
        setFilter({ type: '', tag: '', status: '' })
        notify(result.warning || '已保存到 ' + result.entry.path)
      }

      // 搜索里点到素材页的命中：直接进那一条的预览。
      const handledOpen = useRef(null)
      useEffect(() => {
        if (!openRequest || handledOpen.current === openRequest.nonce) return
        handledOpen.current = openRequest.nonce
        const parent = openRequest.path.includes('/') ? openRequest.path.slice(0, openRequest.path.lastIndexOf('/')) : '内容库/素材'
        setDetail({ path: openRequest.path, folder: parent, title: parent === '内容库/素材' ? openRequest.path.split('/').pop() : parent.split('/').pop(), type: '', tags: [],
          playAt: openRequest.playAt, nonce: openRequest.nonce })
      }, [openRequest])

      const choose = patch => setFilter(f => ({ ...f, ...patch }))

      const openTagEditor = () => {
        setTagDraft(data?.tags ?? [])
        setTagInput('')
        setTagMsg('')
        setEditingTags(true)
      }

      const addTag = e => {
        e.preventDefault()
        const tag = tagInput.trim()
        if (!tag) return
        if (tagDraft.includes(tag)) { setTagMsg('这个标签已经在表里了'); return }
        if (tagDraft.length >= 100) { setTagMsg('标签表最多 100 个标签'); return }
        setTagDraft([...tagDraft, tag])
        setTagInput('')
        setTagMsg('')
      }

      const saveTags = async () => {
        if (savingTags) return
        setSavingTags(true)
        setTagMsg('')
        try {
          const res = await api('PUT', '/materials/tags', { tags: tagDraft })
          setTagDraft(res.tags)
          setData(d => (d ? { ...d, tags: res.tags } : d))
          if (filter.tag && !res.tags.includes(filter.tag)) choose({ tag: '' })
          setTagMsg('已保存到 内容库/素材/标签表.md')
          onError('')
        } catch (e) { setTagMsg(e.message) } finally { setSavingTags(false) }
      }

      // 多选：进入时读一遍状态为「选题」的文章；点卡片改成勾选，退出后恢复预览。
      const toggleSelectMode = async () => {
        if (selectMode) {
          setSelectMode(false)
          setSelected([])
          setSelectMsg('')
          return
        }
        setSelectMode(true)
        setSelectMsg('')
        try {
          const res = await api('GET', '/articles?status=' + encodeURIComponent('选题'))
          setTopics(res.articles)
          if (!topicPath && res.articles.length) setTopicPath(res.articles[0].path)
          onError('')
        } catch (e) { onError(e.message) }
      }

      const toggleSelected = path => setSelected(prev =>
        prev.includes(path) ? prev.filter(item => item !== path) : [...prev, path])

      const addSelected = async () => {
        if (!topicPath) { setSelectMsg('先选一篇「选题」文章。'); return }
        if (!selected.length) { setSelectMsg('先勾选要放进去的素材。'); return }
        setAdding(true)
        setSelectMsg('')
        try {
          const res = await api('POST', '/topics/materials', { path: topicPath, materials: selected })
          setSelectMsg(`已放进选题，现在共 ${res.materials.length} 条素材。`)
          setSelected([])
          onError('')
        } catch (e) { setSelectMsg(e.message) } finally { setAdding(false) }
      }

      // 删除素材（#75）：整个条目移到回收站，能恢复；不动家里的录音记录。
      // 从搜索点进来的详情可能是条目里的别的文件（如 transcript.md），按所在条目删。
      // 列表卡片上点「删除」不弹窗：底栏原地换成确认条（#79），confirming 记着是哪一张；详情页仍用确认框。
      const [removing, setRemoving] = useState('')
      const [confirming, setConfirming] = useState('')
      useEffect(() => {
        if (!confirming) return
        const onKey = e => { if (e.key === 'Escape') setConfirming('') }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [confirming])
      const removeEntry = async (entry, { fromDetail = false, confirmed = false } = {}) => {
        if (removing) return
        const rest = entry.path.startsWith('内容库/素材/') ? entry.path.slice('内容库/素材/'.length).split('/') : []
        const path = rest.length > 1 ? `内容库/素材/${rest[0]}/index.md` : entry.path
        const label = rest.length > 1 ? (entry.title || rest[0]) : (entry.title || entry.path.split('/').pop())
        if (!confirmed && !window.confirm(`把素材「${label}」移到回收站？\n整个条目（摘要、文字稿、图片等）一起移走，之后可以在回收站里恢复。`)) return
        setRemoving(entry.path)
        try {
          await api('POST', '/materials/delete', { path })
          setSelected(prev => prev.filter(item => item !== path))
          setConfirming('')
          if (fromDetail) setDetail(null)
          onError('')
          await load()
        } catch (e) { onError(e.message) } finally { setRemoving('') }
      }

      // 点素材卡片 → 用现有的 LibraryView 打开那一条（自动预览它的 index.md）。
      if (detail) {
        return h('div', { className: 'beer-mat-detail' },
          h('div', { className: 'beer-mat-bar' },
            h('button', { className: 'beer-btn', onClick: () => { setDetail(null); load() } }, '← 素材列表'),
            h('b', { title: detail.path }, detail.title),
            detail.type && h('span', { className: 'beer-chip' }, detail.type),
            detail.tags?.length > 0 && h('span', { className: 'beer-tags' }, detail.tags.map(tag => h('span', { key: tag, className: 'beer-chip' }, '#' + tag))),
            h('button', {
              className: 'beer-btn', style: { marginLeft: 'auto', flex: 'none' },
              title: '把这条素材移到回收站', disabled: !!removing,
              onClick: () => removeEntry(detail, { fromDetail: true }),
            }, removing ? '删除中…' : '删除')),
          h('div', { className: 'beer-muted', style: { overflowWrap: 'anywhere' } }, vaultPath + '/' + detail.path),
          detail.folder !== '内容库/素材' && h(MaterialMedia, { key: 'media:' + detail.path + detail.nonce, folder: detail.folder, playAt: detail.playAt }),
          h(LibraryView, {
            key: detail.path,
            folder: detail.folder,
            tabId: 'materials',
            tabTitle: '素材',
            openRequest: { tabId: 'materials', path: detail.path, nonce: 'materials:' + detail.path },
            narrow,
            onError,
          }))
      }

      const types = data?.types ?? []
      const tags = data?.tags ?? []
      const statuses = data?.statuses ?? []
      const entries = data?.entries ?? []
      const filtered = !!(filter.type || filter.tag || filter.status)

      const tagEditor = editingTags && h('div', { className: 'beer-tagbar' },
        h('div', { className: 'beer-rowo' },
          h('b', null, '素材标签表'),
          h('span', { className: 'beer-muted' }, '新增标签会保存在「内容库/素材/标签表.md」。'),
          h('button', { className: 'beer-btn ghost', style: { marginLeft: 'auto' }, onClick: () => setEditingTags(false) }, '收起')),
        h('div', { className: 'beer-tags' },
          tagDraft.length
            ? tagDraft.map(tag => h('span', { key: tag, className: 'beer-tagchip' }, tag,
              h('button', { onClick: () => setTagDraft(tagDraft.filter(t => t !== tag)), 'aria-label': `删除标签 ${tag}` }, '×')))
            : h('span', { className: 'beer-muted' }, '标签表是空的。')),
        h('form', { className: 'beer-rowo', onSubmit: addTag },
          h('input', { className: 'beer-taginput', value: tagInput, onChange: e => setTagInput(e.target.value), placeholder: '新增标签名', 'aria-label': '新增标签名' }),
          h('button', { type: 'submit', className: 'beer-btn' }, '添加'),
          h('button', { type: 'button', className: 'beer-btn pri', onClick: saveTags, disabled: savingTags }, savingTags ? '保存中…' : '保存标签表')),
        tagMsg && h('div', { className: tagMsg.startsWith('已保存') ? 'beer-muted' : 'beer-err' }, tagMsg))

      return h('div', { className: 'beer-mat' },
        // 筛选区两行：类型 pill（放不下时横向滚动），下面是标签 / 状态下拉框。页面级操作单独放在列表上方一行。
        h('div', { className: 'beer-mat-filters' },
          h('div', { className: 'beer-rowo', style: { flexWrap: 'nowrap' } },
            h('span', { className: 'beer-flabel' }, '类型'),
            h('div', { className: 'beer-mat-pills' },
              [['全部', ''], ...types.map(t => [t, t])].map(([label, value]) =>
                h('button', {
                  key: value || 'all',
                  className: 'beer-pill' + (filter.type === value ? ' on' : ''),
                  'aria-pressed': filter.type === value,
                  onClick: () => choose({ type: value }),
                }, label)))),
          h('div', { className: 'beer-rowo' },
            h('span', { className: 'beer-flabel' }, '筛选'),
            h('select', {
              className: 'beer-mat-select', value: filter.tag, 'aria-label': '按标签筛选',
              onChange: e => choose({ tag: e.target.value }),
            }, h('option', { value: '' }, '全部标签'), tags.map(tag => h('option', { key: tag, value: tag }, tag))),
            statuses.length > 0 && h('select', {
              className: 'beer-mat-select', value: filter.status, 'aria-label': '按状态筛选',
              onChange: e => choose({ status: e.target.value }),
            }, h('option', { value: '' }, '全部状态'), statuses.map(status => h('option', { key: status, value: status }, status))),
            filtered && h('button', { className: 'beer-btn ghost', onClick: () => setFilter({ type: '', tag: '', status: '' }) }, '清除筛选'))),
        h('div', { className: 'beer-mat-head' },
          h('span', { className: 'beer-muted' }, data ? `${entries.length} 条素材` : ''),
          h('button', { className: 'beer-btn pri', 'aria-expanded': capturing, onClick: () => setCapturing(true) }, '新建素材'),
          h('button', { className: 'beer-btn', onClick: editingTags ? () => setEditingTags(false) : openTagEditor },
            editingTags ? '收起标签表' : '标签表…'),
          h('button', { className: 'beer-btn' + (selectMode ? ' pri' : ''), onClick: toggleSelectMode },
            selectMode ? '退出多选' : '多选素材')),
        capturing && h(CaptureMaterial, { onCancel: () => setCapturing(false), onSaved: captured, capabilities, onSubmitLinks }),
        data?.notice && h('p', { className: 'beer-muted', role: 'status' }, data.notice),
        tagEditor,
        // 多选素材放进选题：选一篇「选题」文章，勾选卡片后调用 /topics/materials。
        selectMode && h('div', { className: 'beer-matselectbar' },
          h('b', null, `已选 ${selected.length} 条`),
          topics === null
            ? h('span', { className: 'beer-muted' }, '正在读选题…')
            : !topics.length
              ? h('span', { className: 'beer-muted' }, '还没有状态为「选题」的文章；先在选题分页建一个。')
              : h('select', {
                className: 'beer-mat-select', value: topicPath, 'aria-label': '放进哪篇选题',
                onChange: e => setTopicPath(e.target.value),
              },
                h('option', { value: '' }, '选择「选题」文章…'),
                topics.map(item => h('option', { key: item.path, value: item.path }, item.title || item.path))),
          h('button', {
            className: 'beer-btn pri',
            disabled: adding || !selected.length || !topicPath,
            onClick: addSelected,
          }, adding ? '放入中…' : '放进选题'),
          h('button', {
            className: 'beer-btn ghost', disabled: !selected.length,
            onClick: () => setSelected([]),
          }, '清空勾选'),
          selectMsg && h('span', { className: 'beer-muted' }, selectMsg)),
        !data ? h('div', { className: 'beer-muted' }, '加载中…')
          : !entries.length ? h('div', { className: 'beer-muted' },
            filtered ? '没有符合条件的素材，换一个筛选试试。' : '点「新建素材」保存文字或网址，也可以在对话里让 AI 整理素材。')
            : h('div', { className: 'beer-mgrid' }, entries.map(entry => {
              const on = selectMode && selected.includes(entry.path)
              const asking = !selectMode && confirming === entry.path
              const busy = removing === entry.path
              // 卡片外框是 div：上半部分是点开详情（多选时勾选）的按钮，底栏是它的兄弟节点，删除按钮不嵌在按钮里。
              return h('div', { key: entry.path, className: 'beer-mcell' + (on ? ' on' : '') },
                // data-path 是稳定的库内路径；多选按它记。
                h('button', {
                  className: 'beer-mcard', 'data-path': entry.path, title: entry.path, 'aria-pressed': selectMode ? on : undefined,
                  onClick: () => (selectMode ? toggleSelected(entry.path) : setDetail(entry)),
                },
                h('div', { className: 'beer-mcard-hd' },
                  selectMode && h('span', { className: 'beer-matcheck' }, on ? '✓' : ''),
                  h('b', null, entry.title)),
                entry.tags.length > 0 && h('div', { className: 'beer-mtags' },
                  entry.tags.slice(0, 3).map(tag => h('span', { key: tag }, '#' + tag)),
                  entry.tags.length > 3 && h('span', { title: entry.tags.slice(3).map(tag => '#' + tag).join(' ') }, `+${entry.tags.length - 3}`)),
                entry.summary
                  ? h('div', { className: 'beer-sum' }, entry.summary)
                  : h('div', { className: 'beer-sum none' }, '还没有摘要')),
                asking
                  ? h('div', { className: 'beer-mmeta confirming', role: 'group', 'aria-label': `确认删除素材：${entry.title}` },
                    h('b', null, '移到回收站？'),
                    h('span', { className: 'sp' }),
                    h('button', { className: 'beer-btn', autoFocus: true, disabled: busy, onClick: () => setConfirming('') }, '取消'),
                    h('button', {
                      className: 'beer-btn danger', disabled: busy,
                      onClick: () => removeEntry(entry, { confirmed: true }),
                    }, busy ? '删除中…' : '删除'))
                  : h('div', { className: 'beer-mmeta' },
                    entry.type && h('span', { className: 'beer-mtype ' + (TYPE_TONES[entry.type] ?? '') }, entry.type),
                    h('span', { className: 'when' }, fmtTime(entry.modifiedAt)),
                    entry.status && h('span', null, '·'),
                    entry.status && h('span', { className: 'beer-mstatus' + (entry.status === '待整理' ? ' todo' : '') }, entry.status),
                    h('span', { className: 'sp' }),
                    !selectMode && h('button', {
                      className: 'beer-mdel', title: `把「${entry.title}」移到回收站`, 'aria-label': `删除素材：${entry.title}`,
                      disabled: !!removing, onClick: () => setConfirming(entry.path),
                    }, '删除')))
            })))
    }

    // 素材卡片底栏的类型色块：只给常见的几种上色，其余用默认灰底。
    const TYPE_TONES = { 视频: 't-video', 图文: 't-note', 录音: 't-audio', 会议: 't-audio', 口述灵感: 't-audio', 课程讲座: 't-audio' }

    // 设置只显示目标地址和凭据状态。切换地址后，必须为新地址单独填写凭据。
    const SERVICES = [
      ['reminder', '邮件提醒', 'reminderApiBase', '将日程标题、时间和地点交给发信服务。停用后已创建的提醒仍可能发出。',
        [['reminder-api-key', '发信服务访问密钥']]],
      ['rin', 'Rin 博客', 'rinApiBase', '确认发布时转存文中图片并上传正文。账号和密码仅供本站登录。',
        [['rin-admin-username', '管理员账号'], ['rin-admin-password', '管理员密码']]],
      ['opencode', 'OpenCode Go', 'opencodeGoBase', '查询额度；生成平台版本或归纳规则时发送相关稿件。',
        [['opencode-go-api-key', 'OpenCode Go API Key']]],
      ['web', '普通网页采集', null, '访问导入的网址提取正文，预览和编辑时允许加载外链图片。'],
    ]
    const AUTOMATIONS = [
      ['autoAdvanceSchedule', '重复日程', null, '已结束的重复事件将写入下一次日程。开启邮件服务后按偏好创建提醒。'],
    ]
    const SECRET_STATUS = {
      present: ['已存', ' ok'],
      missing: ['未存', ' bad'],
      error: ['读取出错', ' bad'],
    }

    function SecretRow({ name, label, status, base, onSaved }) {
      const [value, setValue] = useState('')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [done, setDone] = useState(false)
      const [text, cls] = SECRET_STATUS[status] ?? ['查询中…', '']
      const save = async e => {
        e.preventDefault()
        if (busy) return
        if (!value.trim()) { setError('先填写密钥再保存'); return }
        setBusy(true)
        setError('')
        setDone(false)
        try {
          await api('PUT', '/settings/secrets/' + encodeURIComponent(name), { value, base })
          setValue('')
          setDone(true)
          await onSaved(name)
        } catch (err) {
          setError(err.message || '保存失败')
        } finally { setBusy(false) }
      }
      return h('div', { className: 'st-f' },
        h('div', { className: 'lb' }, label,
          h('em', { className: cls.trim(), role: 'status' }, done ? '已保存' : text)),
        h('form', { onSubmit: save },
          h('input', {
            type: 'password', value, autoComplete: 'new-password', spellCheck: false,
            'aria-label': label + '（' + name + '）',
            placeholder: status === 'present' ? '已存，填新值可覆盖' : '填写后点保存',
            onChange: e => { setValue(e.target.value); setError(''); setDone(false) },
          }),
          h('button', { type: 'submit', className: 'beer-btn', disabled: busy }, busy ? '保存中…' : '保存')),
        error && h('div', { className: 'beer-err', role: 'alert' }, error))
    }

    function ServiceRow({ definition, settings, onSaved, vaultPath }) {
      const [name, label, key, description, credentials] = definition
      const original = (key && settings.config[key]) || ''
      const [base, setBase] = useState(original)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const active = settings.capabilities[name]
      const enabled = settings.enabled[name] ?? active
      const dirty = base.trim() !== original
      const save = async next => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          await api('PUT', '/settings/services/' + name, {
            enabled: next, base: key && next ? base.trim() : undefined, vaultPath,
          })
          await onSaved(name)
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }
      return h('section', { 'aria-label': label },
        h('div', { className: 'st-h' },
          h('h3', null, label),
          h('span', { className: 'beer-chip' + (active ? ' ok' : '') }, active ? '已启用' : enabled ? '待填写凭据' : '未启用'),
          (enabled || !key) && h('button', {
            className: 'beer-btn', disabled: busy,
            onClick: () => save(!enabled), 'aria-label': (enabled ? '停用' : '启用') + label,
          }, enabled ? '停用' : '启用')),
        h('p', { className: 'st-d' }, description),
        key && h('div', { className: 'st-f' },
          h('div', { className: 'lb' }, '服务地址'),
          h('form', { onSubmit: e => { e.preventDefault(); save(true) } },
            h('input', {
              type: 'url', value: base, spellCheck: false, required: true,
              placeholder: 'https://…', 'aria-label': label + '地址',
              onChange: e => { setBase(e.target.value); setError('') },
            }),
            h('button', {
              className: 'beer-btn' + (enabled ? '' : ' pri'), disabled: busy || !base.trim() || (enabled && !dirty), type: 'submit',
            }, enabled ? '更换地址' : '保存并启用')),
          enabled && dirty && h('small', { className: 'st-hint' }, '更换地址后，要为新地址重新填写凭据。')),
        error && h('div', { className: 'beer-err', role: 'alert' }, error),
        enabled && !dirty && credentials && h(React.Fragment, null,
          credentials.map(([key, title]) => h(SecretRow, {
            key: key + original, name: key, base: original, label: title, status: settings.secrets[key], onSaved,
          })),
          h('small', { className: 'st-hint' }, '凭据按服务地址保存在这台 Mac 的钥匙串里。')),
        !key && definition === AUTOMATIONS[0] && h('small', { className: 'st-hint' }, vaultHint(vaultPath)))
    }
    const vaultHint = path => '当前资料库：' + path + '。确认其他电脑或程序已停止同一任务后再开启。'

    const managedPath = '/managed/transcriptions'
    const linkPath = '/managed/links'
    const taskPath = '/managed/tasks'
    const summaryPath = '/managed/summaries'
    function MinutesView({ data, close }) {
      const diff = data.version === 1 && summaryDiff(data.original, data.summary, data.summaryChanged)
      const text = value => h('pre', { style: { whiteSpace: 'pre-wrap', maxHeight: 360, overflow: 'auto' } }, value)
      return h('div', null,
        h('button', { className: 'beer-btn', onClick: close }, '收起'),
        data.truncated?.length > 0 && h('p', { className: 'beer-muted' },
          data.truncated.map(name => ({ original: '原版摘要', summary: '本地摘要', transcript: '文字稿' })[name]).join('、') +
          '仅预览前 64 KiB，差异仅列预览部分。' + (data.version ? '全文在素材目录里。' : '完成后可以看全文。')),
        data.version === 1 && h('div', null,
          h('b', null, '本地摘要 · 清单 v1'), text(data.summary),
          diff ? h('div', null, h('b', null, '与原版的差异（− 原版，+ 本地）'), text(diff),
            h('details', null, h('summary', null, '查看原版摘要'), text(data.original))) : h('small', null, '摘要与原版一致')),
        h('div', null, h('b', null, data.version ? '本地文字稿' : '文字稿'), text(data.transcript)))
    }

    const essayPath = '/managed/essays'

    function EssayView({ data, close }) { return essayPreview(h, data, close) }

    function ManagedRun({ row, target, reload, open, catalog, automatic }) {
      const { summary } = catalog
      const [preview, show] = useState(null)
      const [playing, play] = useState(false)
      const meeting = row.operation === 'meeting.minutes'
      const link = ['article.save', 'link.organize', 'video.transcribe'].includes(row.operation)
      const digest = row.operation === 'text.summarize'
      const essay = row.operation === 'research.essay' || row.local?.operation === 'research.essay'
      const runPath = (essay ? essayPath : link ? linkPath : digest ? summaryPath : managedPath) + '/' + row.id
      const view = async action => {
        setBusy('正在处理…')
        fail('')
        try {
          if (action === 'cancel') await api('POST', runPath + '/cancel', {})
          else if (action === 'retry') await api('POST', runPath + '/retry', { attempt: row.attempt })
          else if (action === 'essay') show(await api('POST', taskPath + '/essay', { ...target, deliveryId: row.deliveryId }))
          else if (action === 'minutes') show(await api('POST', taskPath + '/minutes', { ...target, deliveryId: row.deliveryId }))
          else show(await api('GET', managedPath + '/' + row.id + '/transcript'))
        } catch (e) { fail(e.message) }
        finally { await reload(); setBusy('') }
      }
      const [error, fail] = useState('')
      const [busy, setBusy] = useState('')
      const act = async receive => {
        setBusy(receive ? '正在存入…' : '正在查询…')
        fail('')
        try {
          if (receive) await api('POST', taskPath + '/receive', { ...target, deliveryId: row.deliveryId })
          else await api('GET', runPath)
        } catch (e) { fail(e.message) }
        finally { await reload(); setBusy('') }
      }
      useEffect(() => {
        if (busy || !row.id) return
        // 正在处理时按 Home 给的间隔查，处理设备连不上时放慢，恢复后自动接上。
        const active = ['queued', 'running'].includes(row.status)
        const slow = ['waiting', 'submission_unknown', 'upload_unknown', 'uploaded'].includes(row.status) ||
          (row.status === 'failed' && row.reason === 'read_interrupted')
        if (!active && !slow) return
        const timer = setTimeout(() => act(false), active && !error ? row.pollAfter * 1000 : 60_000)
        return () => clearTimeout(timer)
      }, [row.id, row.status, row.reason, row.pollAfter, busy, error])
      const summarize = async () => {
        setBusy('正在提交摘要…')
        fail('')
        try {
          if (row.summary?.retryable) await api('POST', summaryPath + '/' + row.summary.id + '/retry', { attempt: row.summary.attempt })
          else await api('POST', summaryPath, { path: row.local.path, target: row.target })
        } catch (e) { fail(e.message) }
        finally { await reload(); setBusy('') }
      }
      // 不能重试的，用同一内容重新提交。去向写在行里，和提交时一样一步完成。
      const again = resubmission(row, catalog)
      const resubmit = async () => {
        setBusy('正在重新提交…')
        fail('')
        try {
          const wish = row.summary && summary?.state === 'ready' ? row.summary.type ?? 'auto' : false
          const result = link
            ? await api('POST', linkPath + '/submit', { text: row.url, target: row.target, readImages: !!row.readImages,
              preferSubtitles: !!row.preferSubtitles, summary: wish })
            : await api('POST', runPath + '/resubmit', { summary: meeting ? false : wish })
          if (result.skipped?.length) fail(result.skipped.map(item => item.reason).join('，'))
        } catch (e) { fail(e.message) }
        finally { await reload(); setBusy('') }
      }
      const canSummarize = summary?.state === 'ready' && row.local?.status === 'acknowledged' && !meeting && !essay && !digest &&
        (!row.summary || row.summary.received || ['held', 'rejected', 'cancelled', 'failed', 'waiting'].includes(row.summary.status))
      const conflict = row.local?.status === 'conflict'
      const placed = row.local?.path?.startsWith('内容库/未知之境/')
      const canReceive = target?.scope && !row.local && row.delivery === 'pending'
      const [expanded, expand] = useState(false)
      const state = taskState(row, automatic)
      const failed = row.status === 'failed' && row.retryable
      const stoppable = row.runId && !row.cancelRequestedAt && ['queued', 'running', 'waiting', 'failed'].includes(row.status)
      const button = (label, onClick, primary) => h('button', { key: label, type: 'button',
        className: 'beer-btn' + (primary ? ' pri' : ''), disabled: !!busy, onClick }, label)
      const receive = canReceive && button(row.problem ? '再存一次' : '存进素材库', () => act(true), automatic !== row.target)
      // 每行只露一个最需要的操作，其余收进「⋯」。
      const actions = [
        conflict && row.local?.operation === 'meeting.minutes' && target?.scope && button('查看差异', () => view('minutes')),
        (row.problem || automatic !== row.target) && receive,
        link && failed && button('重试', () => view('retry')),
        essay && failed && button('重试短文', () => view('retry')),
        !link && !essay && !digest && failed && button(row.step === 'summary' ? '重试摘要' : '重试转写', () => view('retry')),
        again && row.status !== 'waiting' && button('重新提交', resubmit),
        canSummarize && row.summary && !row.summary.received && button(row.summary.retryable ? '重试摘要' : '重新生成摘要', summarize),
        row.local?.path && button(placed ? '打开文章' : '打开素材', () => open(row.local.path)),
        row.id && row.runId && row.name && (!row.operation || meeting) && !playing && button('播放录音', () => play(true)),
        !row.problem && automatic === row.target && receive,
        row.local?.operation === 'research.essay' && !placed && target?.scope && button('查看短文与引用', () => view('essay')),
        row.local?.operation === 'meeting.minutes' && !conflict && target?.scope && button('查看纪要与差异', () => view('minutes')),
        meeting && row.step === 'summary' && !row.local && row.status !== 'succeeded' && button('查看文字稿', () => view('transcript')),
        canSummarize && (!row.summary || row.summary.received) && button(row.summary ? '重新生成摘要' : '生成摘要', summarize),
        again && row.status === 'waiting' && button('重新提交', resubmit),
        row.id && !digest && stoppable && button('取消任务', () => view('cancel')),
      ].filter(Boolean)
      // 处理中的任务不露出次要操作，只有明确该做的才放到行上。
      const main = (actions[0]?.key === '重新提交' && row.status === 'waiting') || ['取消任务', '查看文字稿', '生成摘要', '播放录音'].includes(actions[0]?.key) ||
        (automatic === row.target && actions[0] === receive && !row.problem) ? undefined : actions[0]
      const sending = again ? '重新提交会发往 ' + again.join('、') : canSummarize && '摘要会发往 ' + summary.uses.join('、')
      const name = row.url ? row.url.replace(/^https?:\/\/(www\.)?/, '') : row.name || row.title ||
        row.local?.path?.split('/').at(-2) || '另行交付的内容'
      const kind = taskKind(row)
      const wants = row.summary && row.status !== 'succeeded' && !['failed', 'cancelled', 'rejected', 'unsent'].includes(row.status)
      return h('div', { className: 'tc-task' },
        h('div', { className: 'tc-row' },
          h('span', { className: 'ri' }, icon(kind.icon)),
          h('div', { className: 'm' },
            h('div', { className: 't', title: row.url || name }, name),
            h('div', { className: 's' }, [row.url && row.name, kind.label, wants && '完成后生成摘要', state.note,
              main && (main.key === '重新提交' || (canSummarize && ['重试摘要', '重新生成摘要'].includes(main.key))) && sending].filter(Boolean).join(' · '))),
          h('span', { className: 'tc-st ' + state.tone, role: 'status' }, h('i'), busy || state.text),
          h('div', { className: 'a' }, main),
          h('button', { type: 'button', className: 'tc-more', 'aria-label': '更多：' + name, 'aria-expanded': expanded,
            onClick: () => expand(!expanded) }, '⋯')),
        expanded && h('div', { className: 'tc-det' },
          h('div', null, managedTaskStatus(row), row.summary && ' · 摘要：' + (row.summary.received ? '已写入素材' : transcriptionStatus(row.summary))),
          h('div', null, [row.id && '请求号 ' + row.id, row.runId && '运行 ' + row.runId,
            row.deliveryId && '交付 ' + row.deliveryId].filter(Boolean).join(' · ')),
          h('div', { className: 'beer-rowo' }, actions.filter(action => action !== main)),
          sending && h('div', null, sending)),
        playing && h('div', { className: 'tc-view' }, h(AudioPlayer, { path: '/managed/originals/' + row.runId, startAt: 0 }),
          h('div', { className: 'beer-rowo' }, button('收起播放', () => play(false)))),
        preview && h('div', { className: 'tc-view' }, h(essay ? EssayView : MinutesView, { data: preview, close: () => show(null) })),
        error && h('p', { className: 'beer-err', role: 'alert' }, error))
    }

    const ICONS = {
      audio: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
      doc: '<path d="M6 3h8l4 4v14H6zM9 11h6M9 15h6"/>',
      image: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m4 17 5-5 4 4 3-3 4 4"/><circle cx="15.5" cy="9.5" r="1.3"/>',
      video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/>',
      link: '<path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-1 1M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l1-1"/>',
      pen: '<path d="M4 20l1-4L16 5l3 3L8 19zM13 20h7"/>',
    }
    const icon = name => h('svg', { viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
      strokeLinejoin: 'round', 'aria-hidden': true, dangerouslySetInnerHTML: { __html: ICONS[name] } })
    const TASK_KINDS = {
      'audio.transcribe': ['audio', '录音'], 'meeting.minutes': ['audio', '会议纪要'], 'video.transcribe': ['video', '视频转写'],
      'article.save': ['image', '图文'], 'link.organize': ['link', '链接'], 'text.summarize': ['doc', '摘要'], 'research.essay': ['pen', '研究短文'],
    }
    function taskKind(row) {
      const [icon, label] = TASK_KINDS[row.operation ?? row.local?.operation] ?? (row.name ? ['audio', '录音'] : ['doc', '成果'])
      return { icon, label }
    }

    function ManagedTasks({ compact, open, refreshKey, catalog, openSettings }) {
      const [data, show] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, fail] = useState('')
      const watcher = useRef(null)
      useEffect(() => {
        const active = watchCatalog(() => api('GET', taskPath), show)
        watcher.current = active
        return () => { watcher.current = null; active.stop() }
      }, [refreshKey])
      const reload = () => watcher.current?.refresh()
      if (!data) return null
      if (!data.rows) return h('span', { className: 'beer-err' }, '暂时读不到任务')
      const { rows, automatic, targets, warning, releasePending } = data
      if (compact) {
        const next = rows.find(r => r.delivery === 'pending' && !r.local) || rows[0]
        return next && h('span', null, managedTaskStatus(next) + (rows.length > 1 ? ' 等 ' + rows.length + ' 项' : ''))
      }
      const release = async () => {
        setBusy(true)
        fail('')
        try { await setAutomatic(data) } catch (e) { fail(e.message) }
        finally { await reload(); setBusy(false) }
      }
      const unfinished = rows.filter(row => ['run', 'todo', 'bad'].includes(taskState(row, automatic).tone)).length
      const note = (text, label, onClick) => h('div', { className: 'tc-note', role: 'status' }, h('span', null, text),
        label && h('button', { className: 'beer-btn', disabled: busy, onClick }, label))
      return h('section', { 'aria-label': '任务' },
        h('div', { className: 'tc-hd' },
          h('h2', null, '任务'),
          unfinished > 0 && h('span', { className: 'beer-muted' }, unfinished + ' 项未完成'),
          h('span', { className: 'sp' }),
          h('button', { className: 'beer-btn ghost', onClick: reload, 'aria-label': '刷新任务' }, '刷新')),
        warning ? note(warning)
          : releasePending ? note('「' + releasePending + '」的自动存入还没有完全停用。', '重试停用', release)
          : !automatic && targets.some(t => t.scope) && note('自动存入没有打开，处理完的成果需要你手动存入。', '去打开', () => openSettings('auto')),
        error && h('p', { className: 'beer-err', role: 'alert' }, error),
        h('div', { className: 'beer-card' }, rows.length
          ? rows.map(row => h(ManagedRun, { key: row.id || row.deliveryId, row, automatic,
            target: targets.find(t => t.target === row.target), reload, open, catalog }))
          : h('div', { className: 'tc-empty' }, h('b', null, '还没有任务'), '提交后，进度和成果会出现在这里')))
    }

    /** 开启时传入目标，停用时不传。 */
    const setAutomatic = (data, choice) => api('PUT', taskPath + '/automatic', choice
      ? { target: choice.target, scope: choice.scope, enabled: true } : { enabled: false, grantId: data.grantId })

    // 每个目标只能由一台设备自动写入。
    function AutomaticPane({ vaultPath, onState }) {
      const [data, show] = useState(null)
      const [busy, setBusy] = useState(false)
      const [error, fail] = useState('')
      const load = async () => {
        const next = await api('GET', taskPath)
        show(next)
        onState(next.automatic ? 'ok' : next.warning || next.releasePending ? 'todo' : '')
      }
      useEffect(() => { load().catch(e => fail(e.message)) }, [])
      // 刚配对时后台正在打开，隔几秒再看一次。
      useEffect(() => {
        if (busy || data?.automatic) return
        const timer = setTimeout(() => load().catch(() => {}), 5000)
        return () => clearTimeout(timer)
      }, [busy, data])
      const toggle = async choice => {
        setBusy(true)
        fail('')
        try { await setAutomatic(data, choice) } catch (e) { fail(e.message) }
        finally { await load().catch(e => fail(e.message)); setBusy(false) }
      }
      const targets = data?.targets.filter(t => t.scope) ?? []
      const label = '处理完自动存进素材库'
      const single = targets.length === 1
      const sw = choice => h('input', { type: 'checkbox', role: 'switch', className: 'tc-sw', disabled: busy || !!data.releasePending,
        'aria-label': label + (single ? '' : '：' + choice.target), checked: data.automatic === choice.target,
        onChange: e => toggle(e.target.checked ? choice : undefined) })
      return h('section', { 'aria-label': '自动存进素材库' },
        h('div', { className: 'st-h' }, h('h3', null, label), single && sw(targets[0])),
        h('p', { className: 'st-d' }, 'Beer 开着时每 30 秒检查一次，新成果直接存进素材库，默认打开。关闭后，每条都要你手动存入。'),
        data?.warning && h('p', { className: 'beer-err' }, data.warning),
        data?.releasePending && h('div', { className: 'st-act' }, h('span', null, '「' + data.releasePending + '」还没有完全停用。'),
          h('button', { className: 'beer-btn', disabled: busy, onClick: () => toggle() }, '重试停用')),
        !single && targets.map(choice => h('div', { key: choice.scope, className: 'st-h' }, choice.target, sw(choice))),
        data && !targets.length && !data.warning && h('p', { className: 'beer-muted' }, '管理员还没有给这台设备开通收件目标。'),
        error && h('div', { className: 'beer-err', role: 'alert' }, error),
        h('small', { className: 'st-hint' }, vaultHint(vaultPath) + '换设备前，先在原设备关闭。'))
    }

    // 提交选项记在本机浏览器里，下次沿用。读写失败时用默认值。
    const submitDefaults = { target: '', summary: true, type: 'auto', subtitles: true, platformSubtitles: true, readImages: false }
    function readSubmitOptions() {
      try { return { ...submitDefaults, ...JSON.parse(localStorage.getItem('beer.submit')) } } catch { return submitDefaults }
    }
    // 素材页转来的链接，打开任务中心时填进输入框。
    let handedLinks = ''

    const megabytes = bytes => bytes < 104858 ? Math.ceil(bytes / 1024) + ' KB' : (bytes / 1048576).toFixed(bytes < 10485760 ? 1 : 0) + ' MB'
    const extension = name => name.split('.').pop().toLowerCase()

    function SubmitForm({ catalog, draft: { text, edit, files, choose }, busy, setBusy, fail }) {
      const ready = name => catalog[name]?.state === 'ready' ? catalog[name] : undefined
      const linkOffers = ['mixed', 'article', 'video'].map(ready).filter(Boolean)
      const fileOffers = ['transcription', 'minutes'].map(ready).filter(Boolean)
      const targets = [...new Set([...linkOffers, ...fileOffers].flatMap(o => o.targets))]
      const [options, setOptions] = useState(readSubmitOptions)
      const [found, show] = useState(null)
      const [notice, inform] = useState([])
      const [over, hover] = useState(false)
      const picker = useRef(null)
      const target = targets.includes(options.target) ? options.target : targets[0]
      const summaryOffer = ready('summary')?.targets.includes(target) ? catalog.summary : undefined
      // 没有独立摘要时，录音的摘要由会议纪要完成。
      const audio = [ready('transcription'), ready('minutes')].map(o => o?.targets.includes(target) ? o : undefined)
      const minutes = !!audio[1] && (!audio[0] || (!summaryOffer && options.summary))
      const fileOffer = minutes ? audio[1] : audio[0]
      const set = patch => setOptions(old => {
        const next = { ...old, ...patch }
        try { localStorage.setItem('beer.submit', JSON.stringify(next)) } catch { /* 只影响下次默认值 */ }
        return next
      })
      const request = { text, target, readImages: options.readImages, preferSubtitles: options.platformSubtitles }
      const key = JSON.stringify([request, linkOffers])
      useEffect(() => {
        if (!text.trim()) { show(null); return }
        let active = true
        const timer = setTimeout(async () => {
          try {
            const result = await api('POST', linkPath + '/inspect', request)
            if (active) show({ ...result, key })
          } catch (e) { if (active) show({ key, items: [], duplicates: 0, error: e.message }) }
        }, 200)
        return () => { active = false; clearTimeout(timer) }
      }, [key])
      const known = found?.key === key
      const links = found && known ? found.items.filter(item => item.operation) : []
      const summaryUses = options.summary && summaryOffer ? summaryOffer.uses : []
      const linkUses = [...new Set([...links.flatMap(item => item.uses), ...(links.length ? summaryUses : [])])]
      const fileUses = [...new Set([...(files.length ? fileOffer?.uses ?? [] : []), ...(files.length && !minutes ? summaryUses : [])])]
      const uses = [...new Set([...linkUses, ...fileUses])]
      const wish = options.summary && summaryOffer ? options.type : false

      const add = list => {
        const problems = []
        const good = [...list].filter(file => {
          const reason = !fileOffer ? 'Home 还没有开通录音转写' : !fileOffer.formats.includes(extension(file.name)) ? '格式不支持'
            : !file.size ? '文件是空的' : file.size > fileOffer.maxBytes ? '超过 ' + megabytes(fileOffer.maxBytes) : ''
          if (reason) problems.push(file.name + '：' + reason)
          return !reason
        })
        choose(old => [...old, ...good.filter(file => !old.some(o => o.name === file.name && o.size === file.size && o.lastModified === file.lastModified))])
        inform(problems)
      }
      const drop = e => {
        e.preventDefault()
        hover(false)
        if (busy) return
        if (e.dataTransfer.files.length) add(e.dataTransfer.files)
        else edit(old => [old, e.dataTransfer.getData('text')].filter(Boolean).join('\n'))
      }
      const upload = async file => {
        const query = new URLSearchParams({ target, subtitles: String(options.subtitles), operation: minutes ? 'meeting.minutes' : 'audio.transcribe' })
        if (wish && !minutes) query.set('summary', wish)
        const response = await fetch(API + managedPath + '/plan?' + query, {
          method: 'POST', credentials: 'same-origin', body: file,
          headers: { ...scopedHeaders(), 'content-type': 'application/octet-stream', 'x-beer-filename': encodeURIComponent(file.name) },
        })
        const body = await response.json()
        if (!response.ok) throw Error(body.error?.message || '提交失败')
        return body
      }
      const submit = async () => {
        const problems = []
        fail('')
        inform([])
        setBusy('正在提交…')
        try {
          if (links.length) {
            try {
              const result = await api('POST', linkPath + '/submit', { ...request, summary: wish })
              // 没提交的留在输入框里，方便改完再交。
              edit(result.skipped.map(item => item.url).join('\n'))
              problems.push(...result.skipped.map(item => item.url + '：' + item.reason))
            } catch (e) { problems.push(e.message) }
          }
          for (const file of files) {
            try {
              await upload(file)
              choose(old => old.filter(f => f !== file))
            } catch (e) { problems.push(file.name + '：' + e.message) }
          }
        } finally {
          inform(problems)
          setBusy('')
        }
      }
      const check = (label, name) => h('label', null, h('input', { type: 'checkbox', checked: options[name], disabled: !!busy,
        onChange: e => set({ [name]: e.target.checked }) }), ' ' + label)
      const count = links.length + files.length
      const videos = links.some(item => item.operation === 'video.transcribe')
      const formats = fileOffer?.formats.map(f => '.' + f).join(',')
      const list = known && (found.items.length > 0 || found.error)
      const opts = [
        (summaryOffer || (audio[0] && audio[1])) && check('生成摘要', 'summary'),
        options.summary && summaryOffer && h('select', { value: options.type, disabled: !!busy, 'aria-label': '摘要类型', onChange: e => set({ type: e.target.value }) },
          h('option', { value: 'auto' }, '自动判断类型'), summaryOffer.types.map(type => h('option', { key: type, value: type }, type))),
        files.length > 0 && check('字幕文件', 'subtitles'),
        videos && check('优先用平台字幕', 'platformSubtitles'),
        ready('article')?.vision && links.some(item => item.operation !== 'video.transcribe') && check('识别图片文字', 'readImages'),
        targets.length > 1 && h('label', null, '存到 ', h('select', { value: target, disabled: !!busy, 'aria-label': '收件目标',
          onChange: e => set({ target: e.target.value }) }, targets.map(value => h('option', { key: value, value }, value)))),
      ]
      const choices = h('div', { className: 'tc-opts' }, ...opts)
      return h('div', { className: 'tc-form' },
        h('div', { className: 'tc-box' + (over ? ' over' : ''),
          onDragOver: e => { e.preventDefault(); hover(true) }, onDragLeave: () => hover(false), onDrop: drop },
        h('textarea', { 'aria-label': '链接或分享文字', value: text, disabled: !!busy, spellCheck: false,
          placeholder: [linkOffers.length && '粘贴链接或整段分享文字', fileOffers.length && '把录音、视频文件拖进来'].filter(Boolean).join('，也可以'),
          onChange: e => edit(e.target.value) }),
        h('div', { className: 'tc-bar' },
          fileOffers.length > 0 && h('button', { type: 'button', className: 'beer-btn', disabled: !!busy, onClick: () => picker.current.click() }, icon('audio'), '选择文件'),
          h('input', { ref: picker, type: 'file', multiple: true, hidden: true, accept: formats, 'aria-label': '选择录音或视频',
            onChange: e => { add(e.target.files); e.target.value = '' } }),
          known && !list ? '没有找到链接' : !count && fileOffer && h('span', { title: '支持 ' + fileOffer.formats.join('、') },
            '录音、视频文件最大 ' + megabytes(fileOffer.maxBytes)))),
        (list || files.length > 0) && h('ul', { className: 'tc-items', 'aria-label': '识别结果' },
          list && found.error && h('li', { className: 'no' }, h('span', null, found.error)),
          list && found.items.map(item => h('li', { key: item.url, className: item.reason ? 'no' : undefined },
            icon(item.operation === 'video.transcribe' ? 'video' : 'link'),
            h('span', { title: item.url }, [item.name, item.reason || linkActions[item.operation], item.url].filter(Boolean).join(' · ')))),
          list && found.duplicates > 0 && h('li', null, '已去掉 ' + found.duplicates + ' 条重复链接'),
          files.map(file => h('li', { key: file.name + file.size + file.lastModified }, icon('audio'),
            h('span', { title: file.name }, file.name + ' · ' + megabytes(file.size)),
            h('button', { type: 'button', className: 'beer-linkbtn', disabled: !!busy, 'aria-label': '移除 ' + file.name,
              onClick: () => choose(files.filter(f => f !== file)) }, '移除')))),
        count > 0 && choices,
        h('div', { className: 'tc-foot' },
          count ? h('span', { className: 'beer-muted' }, '提交后内容会发往：' + uses.join('、') + '。原件保留在 Home，直到手动移除。') : choices,
          h('button', { type: 'button', className: 'beer-btn pri', disabled: !!busy || !count || (!!text.trim() && !known), onClick: submit },
            count > 1 ? '提交 ' + count + ' 项' : '提交')),
        notice.length > 0 && h('div', { className: 'beer-err', role: 'alert', style: { whiteSpace: 'pre-wrap' } }, notice.join('\n')))
    }
    const linkActions = { 'link.organize': '保存图文，有视频时转写', 'article.save': '保存图文', 'video.transcribe': '转写视频' }

    const phases = { reading: '正在读取', uploading: '正在上传', submitting: '正在提交' }
    function UploadProgress({ uploads }) {
      return uploads.map(({ id, name, phase, sent, total }) => {
        const percent = total ? Math.min(100, Math.floor(sent / total * 100)) : 0
        return h('div', { key: id, className: 'tc-part beer-rowo' },
          h('span', { role: 'status' }, name + ' · ' + (phases[phase] ?? '') + (total && phase !== 'submitting' ? ' ' + percent + '%' : '')),
          total > 0 && phase !== 'submitting' && h('progress', { value: percent, max: 100, 'aria-label': name + ' 进度' }))
      })
    }

    function CatalogCard({ catalog, refresh, open, openSettings, stamp, children }) {
      const status = catalogStatus(catalog)
      const [uploads, progress] = useState([])
      const [refreshKey, refreshTasks] = useState(0)
      // 草稿放在这一层，Home 短暂断开时表单收起也不会丢。
      const [text, edit] = useState(() => { const links = handedLinks; handedLinks = ''; return links })
      const [files, choose] = useState([])
      const wasBusy = useRef(false)
      const [busy, setBusy] = useState('')
      const [error, fail] = useState('')
      useEffect(() => {
        if (wasBusy.current && !busy) refreshTasks(key => key + 1)
        wasBusy.current = !!busy
        if (!status) return
        let active = true, timer
        const read = async () => {
          try {
            if (!document.hidden) {
              const { uploads } = await api('GET', managedPath)
              if (!active) return
              progress(uploads)
            }
          } catch (e) { if (active && !busy) fail(e.message) }
          if (active) timer = setTimeout(read, busy ? 1000 : 3000)
        }
        read()
        return () => { active = false; clearTimeout(timer) }
      }, [status, busy])
      if (!status) return null
      const submittable = ['article', 'mixed', 'video', 'transcription', 'minutes'].some(name => catalog[name]?.state === 'ready')
      return h('div', { className: 'tc' },
        h('section', { 'aria-label': '新建任务' },
          h('div', { className: 'tc-hd' },
            h('h2', null, '新建任务'),
            h('span', { className: 'sp' }),
            h('span', { className: 'tc-link', role: 'status', title: status },
              h('i', { className: 'tc-dot' + (submittable ? ' ok' : '') }), submittable ? 'Home 已连接' : status),
            h('button', { className: 'beer-btn ghost', onClick: refresh, title: '重新读取可用操作', 'aria-label': '刷新目录' }, '刷新')),
          h('div', { className: 'beer-card' },
            submittable ? h(SubmitForm, { catalog, draft: { text, edit, files, choose }, busy, setBusy, fail })
              : h('div', { className: 'tc-empty' }, h('b', null, '现在不能提交'), status,
                h('div', { className: 'beer-rowo' }, h('button', { className: 'beer-btn', onClick: () => openSettings('home') }, '查看 Home 设置'))),
            h(UploadProgress, { uploads }),
            busy && !uploads.length && h('div', { className: 'tc-part', role: 'status' }, busy),
            error && h('div', { className: 'tc-part' }, h('div', { className: 'beer-err', role: 'alert' }, error)))),
        h(ManagedTasks, { refreshKey: refreshKey + ':' + stamp, open, openSettings, catalog }),
        children)
    }

    function ManagedHome({ initial, onManaged, onState }) {
      const [link, setLink] = useState(initial)
      const [base, setBase] = useState(initial.base || '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [polling, setPolling] = useState(false)
      const waiting = link.state === 'pending'
      const saved = !!link.deviceId
      const verified = link.state === 'paired' && !error
      const send = async action => {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const result = await api('POST', '/settings/managed/' + action, action === 'start' ? { base: base.trim() } : link)
          setLink(result)
          if (action === 'poll' && result.state === 'pending') setPolling(true)
          else setPolling(false)
          if (action === 'forget') setBase('')
          if (action === 'forget' || result.state === 'paired') onManaged({ reset: action !== 'check' })
        } catch (e) {
          setError(e.message)
          setPolling(false)
          if (action === 'poll') setLink({ state: 'unset' })
          if (action === 'check') {
            setLink({ ...link, state: 'saved' })
            onManaged({ reset: false })
          }
        } finally { setBusy(false) }
      }
      useEffect(() => {
        if (busy || error) return
        if (waiting && polling) {
          const timer = setTimeout(() => send('poll'), link.retryAfter * 1000)
          return () => clearTimeout(timer)
        }
        if (saved) {
          const timer = setTimeout(() => send('check'), verified ? 60_000 : 0)
          return () => clearTimeout(timer)
        }
      }, [busy, link, polling, error])
      const button = (text, action) => h('button', {
        className: 'beer-btn', disabled: busy, onClick: () => send(action),
      }, text)
      const labels = { unset: '未配对', denied: '申请已被拒绝', expired: '申请已过期', pending: '等待批准', saved: '待核验', paired: '身份已核验' }
      const tone = verified ? 'ok' : link.state === 'unset' && !error ? '' : 'todo'
      useEffect(() => onState(tone), [tone])
      const facts = rows => h('dl', { className: 'st-kv' }, rows.map(([name, value]) =>
        h(React.Fragment, { key: name }, h('dt', null, name), h('dd', null, value))))
      return h('section', { 'aria-label': '托管 Home' },
        h('div', { className: 'st-h' },
          h('h3', null, '托管 Home'),
          h('span', { role: 'status', className: 'beer-chip' + (verified ? ' ok' : '') }, error ? '已暂停' : labels[link.state])),
        h('p', { className: 'st-d' }, '转写录音、保存链接都靠它处理。配对批准一次，全部功能和历史记录就能用，直到管理员撤销。处理完默认自动存进素材库，可以在设置里关闭。'),
        !waiting && !saved && h('div', { className: 'st-f' },
          h('div', { className: 'lb' }, 'Home 地址'),
          h('form', { onSubmit: e => { e.preventDefault(); send('start') } },
            h('input', {
              type: 'url', value: base, required: true, spellCheck: false, autoComplete: 'off', disabled: busy,
              placeholder: 'https://…', 'aria-label': '托管 Home 地址', onChange: e => setBase(e.target.value),
            }),
            h('button', { type: 'submit', className: 'beer-btn pri', disabled: busy || !base.trim() }, '申请配对'))),
        waiting && h(React.Fragment, null,
          h('div', { className: 'beer-muted' }, '核对码'),
          h('p', { className: 'st-code' }, link.checkCode),
          facts([['地址', link.base], ['Home 实例', link.homeId]]),
          h('small', { className: 'st-hint' }, '请管理员在已核实的 Home 管理台 /manage/pairings 核对实例、来源、设备 Beer 和核对码。申请 5 分钟内有效。'),
          h('div', { className: 'st-act' }, polling ? h('span', { className: 'beer-muted', role: 'status' }, '正在等待批准…')
            : h('button', { className: 'beer-btn pri', disabled: busy, onClick: () => send('poll') }, '已核对，等待批准'), button('取消申请', 'forget'))),
        saved && h(React.Fragment, null,
          facts([['地址', link.base], ['Home 实例', link.homeId], ['设备编号', link.deviceId],
            ...(verified ? [['获准目标', link.targets.join('、') || '无']] : [])]),
          h('div', { className: 'st-act' }, button('重新核验', 'check'), button('断开本机', 'forget')),
          h('small', { className: 'st-hint' }, '要更换地址，先请管理员在 /manage/pairings 按设备编号撤销，再断开本机，然后填写新地址重新配对。')),
        error && h('div', { className: 'beer-err', role: 'alert' }, error))
    }

    function SettingsOverlay({ section, onClose, onSaved, vaultPath, onManaged }) {
      const [current, select] = useState(section)
      const [tones, setTones] = useState({})
      const toneOf = name => tone => setTones(old => old[name] === tone ? old : { ...old, [name]: tone })
      const [settings, setSettings] = useState(null) // null = 加载中；{ config, secrets } 或 { error }
      const load = useCallback(async () => {
        try { setSettings(await api('GET', '/settings')) } catch (e) { setSettings({ error: e.message || '读取设置失败' }) }
      }, [])
      useEffect(() => { load() }, [load])
      const saved = async name => {
        await onSaved(name)
        await load()
      }
      const row = definition => h(ServiceRow, {
        key: definition[0] + (settings.config[definition[2]] ?? ''),
        definition, settings, onSaved: saved, vaultPath,
      })
      const tone = ([name]) => settings.capabilities[name] ? 'ok' : settings.enabled[name] ? 'todo' : ''
      const groups = !settings?.config ? [] : [
        ['连接', [
          settings.managed && ['home', '托管 Home', tones.home, h(ManagedHome, { initial: settings.managed, onManaged, onState: toneOf('home') })],
          ...SERVICES.map(item => [item[0], item[1], tone(item), row(item)]),
        ].filter(Boolean)],
        ...(vaultPath ? [['当前资料库', [
          ...(tones.home === 'ok' || (tones.home !== '' && settings.managed?.deviceId) ? [['auto', '自动存进素材库', tones.auto, h(AutomaticPane, { vaultPath, onState: toneOf('auto') })]] : []),
          ...AUTOMATIONS.map(item => [item[0], item[1], tone(item), row(item)]),
        ]]] : []),
      ]
      const items = groups.flatMap(([, list]) => list)
      const active = items.some(([name]) => name === current) ? current : items[0]?.[0]
      return h('div', {
        className: 'beer-overlay', 'data-dsh-no-drag': '',
        onKeyDown: e => { if (e.key === 'Escape') { e.preventDefault(); onClose() } },
        onClick: e => { if (e.target === e.currentTarget) onClose() },
      },
      h('div', { className: 'beer-modal st-modal', role: 'dialog', 'aria-label': 'Beer 设置' },
        h('div', { className: 'beer-searchhd' },
          h('b', { style: { flex: 1, fontSize: 15 } }, '设置'),
          h('button', { className: 'beer-btn ghost', onClick: onClose, 'aria-label': '关闭设置', autoFocus: true }, '✕')),
        items.length > 0 ? h('div', { className: 'st' },
          h('nav', { className: 'st-nav', 'aria-label': '设置项目' }, groups.map(([title, list]) => h(React.Fragment, { key: title },
            h('h4', null, title), list.map(([name, label, dot]) => h('button', { key: name, type: 'button',
              'aria-current': name === active, onClick: () => select(name) }, h('span', null, label), h('i', { className: dot })))))),
          // 各项一直挂着，切换时不丢正在填写的内容，也不中断配对。
          h('div', { className: 'st-main' }, items.map(([name, , , pane]) => h('div', { key: name, hidden: name !== active }, pane))))
          : h('div', { className: 'st-main' }, settings?.error ? h('div', { className: 'beer-err', role: 'alert' }, settings.error)
            : h('div', { className: 'beer-muted' }, '加载中…'))))
    }

    // 顶栏 opencode go 限额：GET /api/beer/quota，5 分钟刷新一次，点一下立即重查。
    const QUOTA_REFRESH_MS = 5 * 60 * 1000
    const QUOTA_SHORT = { '5h': '5h', week: '周', month: '月' }
    function formatReset(iso) {
      if (!iso) return '重置时间未知'
      const d = new Date(iso)
      const when = Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      return when + ' 重置'
    }
    function QuotaPill() {
      const [quota, setQuota] = useState(null) // null = 查询中；{ limits } 或 { error }
      const load = useCallback(async () => {
        try { setQuota(await api('GET', '/quota')) } catch (e) { setQuota({ error: e.message || '限额查询失败' }) }
      }, [])
      useEffect(() => {
        load()
        const timer = setInterval(load, QUOTA_REFRESH_MS)
        return () => clearInterval(timer)
      }, [load])
      if (!quota) return h('button', { className: 'beer-quota', disabled: true }, 'Go 限额 查询中…')
      if (quota.error) {
        return h('button', { className: 'beer-quota bad', onClick: load, title: quota.error + '（点击重试）' }, 'Go 限额 查询失败')
      }
      const title = 'opencode go 套餐（点击刷新）\n' + quota.limits.map(l =>
        `${l.label}：已用 ${l.percent}%${l.state === 'exhausted' ? '（已用完）' : ''}，${formatReset(l.resetsAt)}`).join('\n')
      // 窄窗口只显示用得最多的那一项（peak），其余在悬停说明里
      const peak = quota.limits.reduce((max, l) => (l.percent > max.percent ? l : max), quota.limits[0])
      return h('button', { className: 'beer-quota', onClick: load, title },
        'Go 限额',
        quota.limits.map((l, i) => h('span', { key: l.window, className: (l === peak ? 'peak' : '') + (l.state === 'exhausted' ? ' full' : '') },
          i > 0 && h('i', null, '· '), (QUOTA_SHORT[l.window] ?? l.label) + ' ', h('b', null, l.percent + '%'))))
    }

    /** 视频原链接加上起始秒数：B 站和 YouTube 都认 t=<秒>。 */
    function videoLinkAt(url, seconds) {
      const at = Math.floor(Number(seconds) || 0)
      if (at <= 0) return url
      try {
        const u = new URL(url)
        u.searchParams.set('t', String(at))
        return u.toString()
      } catch { return url }
    }

    // 历史来自已单独授权的设备，只在用户打开时读取，不放进跨分页缓存。
    /** 分段读取，长录音不用等整份下载。出错时再问一次原因。 */
    function AudioPlayer({ path, startAt }) {
      const [error, fail] = useState('')
      const src = API + path + (scope ? '?beerVault=' + encodeURIComponent(scope) : '')
      const explain = async () => {
        fail('正在核对原因…')
        try {
          const response = await fetch(src, { credentials: 'same-origin', headers: { range: 'bytes=0-0' } })
          fail(response.ok ? '浏览器无法播放这个录音格式' : (await response.json()).error?.message || '暂时无法播放')
        } catch { fail('暂时无法播放，请检查网络后再试') }
      }
      return h('div', { className: 'beer-player' },
        h('audio', { controls: true, preload: startAt === undefined ? 'none' : 'metadata', src, 'aria-label': '播放录音',
          style: { width: '100%', display: 'block' }, onError: explain, onPlaying: () => fail(''),
          onLoadedMetadata: e => {
            if (startAt === undefined) return
            e.target.currentTime = startAt
            e.target.play().catch(() => {})
          } }),
        error && h('p', { role: 'alert', className: 'beer-err' }, error))
    }

    /** 素材详情顶部的播放入口：录音直接放，视频回原网站。从搜索进来时从命中的那句开始。 */
    function MaterialMedia({ folder, playAt }) {
      const [media, setMedia] = useState(null)
      useEffect(() => {
        let gone = false
        api('GET', '/library/file?path=' + encodeURIComponent(folder + '/index.md')).then(note => {
          if (gone) return
          const found = mediaOf(note.content ?? '')
          setMedia(found)
          if (found?.video && playAt !== undefined) window.open(videoLinkAt(found.video, playAt), '_blank', 'noopener,noreferrer')
        }).catch(() => {})
        return () => { gone = true }
      }, [folder, playAt])
      if (media?.audio) return h(AudioPlayer, { key: media.audio, path: media.audio, startAt: playAt })
      return media?.video ? h('a', { className: 'beer-btn', href: videoLinkAt(media.video, playAt), target: '_blank', rel: 'noopener noreferrer' },
        playAt ? '在原网站从 ' + formatClock(playAt) + ' 播放' : '在原网站播放') : null
    }

    function ManagedHistory() {
      const path = '/managed/history'
      const [page, list] = useState(null)
      const [detail, show] = useState(null)
      const [playing, play] = useState(false)
      const [error, fail] = useState('')
      const [busy, setBusy] = useState(false)
      const active = useRef(null)
      useEffect(() => () => active.current?.abort(), [])
      const read = async work => {
        active.current?.abort()
        const controller = new AbortController()
        active.current = controller
        setBusy(true)
        fail('')
        play(false)
        try { await work(controller.signal) }
        catch (e) { if (!controller.signal.aborted) fail(e.message) }
        finally { if (!controller.signal.aborted) setBusy(false) }
      }
      const browse = offset => read(async signal => {
        show(null)
        const result = await api('GET', path + '?offset=' + offset)
        signal.throwIfAborted()
        list({ ...result, offset })
      })
      const open = async (id, signal) => {
        show(null)
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) throw Error('这条素材没有有效的历史编号')
        const result = await api('GET', path + '/' + id)
        signal.throwIfAborted()
        show(result)
        return result
      }
      const button = (text, onClick, label) => h('button', { type: 'button', className: 'beer-btn', disabled: busy, onClick, 'aria-label': label }, text)
      return h('section', { 'aria-label': '历史记录' },
        h('div', { className: 'tc-hd' },
          h('h2', null, '历史记录'),
          h('span', { className: 'beer-muted' }, '以前的录音、视频和图文，只能查看'),
          h('span', { className: 'sp' }),
          busy && h('span', { className: 'beer-muted', role: 'status' }, '加载中…'),
          page || detail ? button('收起', () => { active.current?.abort(); play(false); show(null); list(null) }, '收起历史记录')
            : button('查看', () => browse(0), '查看历史记录')),
        error && h('p', { role: 'alert', className: 'beer-err' }, error),
        (page || detail) && h('div', { className: 'beer-card' },         detail ? h('div', { className: 'tc-form' },
          h('h3', null, detail.title || detail.id),
          h('div', { className: 'beer-rowo' },
            button('返回列表', () => page ? read(() => show(null)) : browse(0)),
            detail.has_audio && !playing && button('播放录音', () => play(true))),
          playing && h(AudioPlayer, { path: path + '/' + detail.id + '/audio', startAt: 0 }),
          [['summary', '摘要'], ['markdown', '文字稿'], ['note_text', '正文'], ['image_text', '图上文字'], ['srt', '字幕']]
            .map(([key, label]) => detail[key] && h('div', { key },
              h('h4', null, label), h('p', { style: { whiteSpace: 'pre-wrap' } }, detail[key]))))
          : h(React.Fragment, null,
            !page.items.length && h('div', { className: 'tc-empty' }, '暂无历史记录。'),
            page.items.map(item => h('div', { key: item.id, className: 'tc-task tc-row flat' },
              h('span', { className: 'ri' }, icon({ recording: 'audio', note: 'image', video: 'video' }[item.kind])),
              h('div', { className: 'm' },
                h('div', { className: 't', title: item.title || item.id }, item.title || item.id),
                h('div', { className: 's' }, { recording: '录音', note: '图文', video: '视频' }[item.kind] + ' · ' + item.created_at.slice(0, 10))),
              button('打开', () => read(signal => open(item.id, signal)), '打开 ' + (item.title || item.id)))),
            (page.offset > 0 || page.next_offset !== null) && h('div', { className: 'tc-part beer-rowo' },
              page.offset > 0 && button('上一页', () => browse(Math.max(0, page.offset - 50))),
              page.next_offset !== null && button('下一页', () => browse(page.next_offset))))))
    }

    const COMPACT_TOP_WIDTH = 1060 // 顶栏完整内容约 1050 宽，再窄资料库名就会被截断

    function BusinessPanel({ renderSlot, SessionProvider, renderFactorySlot, onVaultChanged }) {
      const [choosing, setChoosing] = useState(false)
      const [editingPath, setEditingPath] = useState(false)
      const rootRef = useRef(null)
      const width = useContainerWidth(rootRef)
      const [vault, setVault] = useState(null)
      const [panel, setPanel] = useState(null)
      const [tab, setTab] = useState('home')
      const [formOpen, setFormOpen] = useState(false)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const session = useBeerSession(vault?.status === 'ready' && vault.path === panel?.vaultPath ? panel : null, setError)
      const ownedSessionId = session?.sessionId
      const owned = !!ownedSessionId
      const contextTokens = useContextTokens(ownedSessionId)
      const [searchInput, setSearchInput] = useState('')
      const [searchOpen, setSearchOpen] = useState(false)
      const [settingsOpen, setSettingsOpen] = useState('') // 打开的设置项目
      const [settingsStamp, setSettingsStamp] = useState(0)
      const [catalog, setCatalog] = useState(null)
      const watcher = useRef(null)
      // 只有配对变化才清空。例行核验时保留当前页面，不丢正在填写的内容。
      const refreshCatalog = useCallback(({ reset }) => {
        if (reset) setCatalog(null)
        watcher.current?.refresh()
      }, [])
      useEffect(() => {
        const active = watchCatalog(() => api('POST', '/settings/managed/catalog', {}), setCatalog)
        watcher.current = active
        return () => { watcher.current = null; active.stop() }
      }, [])
      // 每日自动写只在打开面板和重新聚焦时检查。没打开开关时服务端直接返回，不访问 Home。
      const [unknownStamp, setUnknownStamp] = useState(0)
      const canWrite = catalog?.essay?.state === 'ready'
      useEffect(() => {
        if (!canWrite || vault?.status !== 'ready') return
        const run = () => api('POST', '/unknown/daily/run', {}).then(result => {
          if (!result.submitted) return
          setUnknownStamp(n => n + 1)
          notify('今天的未知之境开始写了，写好会存到未知之境。')
        }).catch(() => {})
        run()
        window.addEventListener('focus', run)
        return () => window.removeEventListener('focus', run)
      }, [canWrite, vault?.path])
      const [capabilities, setCapabilities] = useState({})
      const readCapabilities = useCallback(async () => {
        try { setCapabilities(await api('GET', '/capabilities')) } catch (e) {
          if (e.code === 'vault_changed') setError(e.message)
          setCapabilities({})
        }
      }, [])
      useEffect(() => {
        readCapabilities()
        window.addEventListener('focus', readCapabilities)
        return () => window.removeEventListener('focus', readCapabilities)
      }, [readCapabilities, vault?.path])
      // 设置里保存了密钥后让顶栏的状态立即重查：换 key 让组件重新挂载。
      const [pillKeys, setPillKeys] = useState({ quota: 0 })
      const onSecretSaved = useCallback(async name => {
        await readCapabilities()
        if (name === 'opencode' || name === 'opencode-go-api-key') setPillKeys(k => ({ ...k, quota: k.quota + 1 }))
      }, [readCapabilities])
      const [openRequest, setOpenRequest] = useState(null)
      const [notice, setNotice] = useState('')
      const searchRef = useRef(null)
      const noticeTimer = useRef(null)

      const notify = useCallback(text => {
        setNotice(text)
        clearTimeout(noticeTimer.current)
        noticeTimer.current = setTimeout(() => setNotice(''), 5000)
      }, [])
      useEffect(() => () => clearTimeout(noticeTimer.current), [])

      // ⌘K / Ctrl+K：把焦点放到顶栏搜索框（不打开浮层，回车再搜）。
      useEffect(() => {
        const onKey = e => {
          if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
          if (e.key.toLowerCase() !== 'k' || searchOpen || settingsOpen) return
          e.preventDefault()
          searchRef.current?.focus()
          searchRef.current?.select?.()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [searchOpen, settingsOpen])

      const load = useCallback(async () => {
        try {
          const [v, p] = await Promise.all([api('GET', '/vault'), api('GET', '/panel')])
          if ((v.path ?? null) !== p.vaultPath) throw Error('资料库已更换，请重新打开工作台')
          scope = p.vaultScope
          pages.use(scope)
          setVault(v)
          setPanel(p)
          setError('')
        } catch (e) { setError(e.message) }
      }, [])
      useEffect(() => { load() }, [load])

      const chooseVault = () => setChoosing(true)
      const manualPath = h('button', {
        className: 'beer-btn ghost', onClick: () => setEditingPath(true), disabled: busy,
      }, '输入路径')
      const selectVault = async path => {
        setBusy(true)
        try {
          await api('PUT', '/vault', { path })
          setEditingPath(false)
          onVaultChanged()
          setError('')
        } catch (e) { setError(e.message) } finally { setChoosing(false); setBusy(false) }
      }

      // 不借用工作区里其他空会话的草稿。指定工作区新建，宿主决定是否授权。
      const newChat = async () => {
        setBusy(true)
        try {
          const path = vault.path
          const { workspaceId, path: workspacePath } = await hostCtx.workspaces.create({ path })
          if (workspacePath !== panel.workspacePath) throw Error('资料库位置已改变，请重新选择')
          const sessionId = await hostCtx.sessions.create({ workspaceId })
          await hostCtx.sessions.refresh()
          await api('PUT', '/panel/session', { path, workspaceId, sessionId })
          setPanel(p => ({ ...p, workspaceId, sessionId }))
          setError('')
        } catch (e) { setError(e.message || '新建对话失败，请重试') } finally { setBusy(false) }
      }

      const collapsed = panel ? !!panel.chatCollapsed[tab] : tab === 'publish'
      const toggleChat = async () => {
        const next = !collapsed
        setPanel(p => p && { ...p, chatCollapsed: { ...p.chatCollapsed, [tab]: next } })
        try { await api('PUT', `/panel/chat/${encodeURIComponent(tab)}`, { collapsed: next }) } catch (e) { setError(e.message) }
      }

      // 新建成功后重新拉一次分页列表，再切到新分页。
      const createTab = async created => {
        const p = await api('GET', '/panel')
        setPanel(p)
        setTab(created.id)
        setFormOpen(false)
        setError('')
      }

      // 只删分页，库里的文件夹和文件都不动；删完回首页。
      const removeTab = async current => {
        if (!window.confirm(`删除自定义分页「${current.title}」？只删这个分页，库里的文件夹和文件都不会动。`)) return
        setBusy(true)
        try {
          await api('DELETE', '/panel/tabs/' + encodeURIComponent(current.id))
          const p = await api('GET', '/panel')
          setPanel(p)
          setTab('home')
          setError('')
        } catch (e) { setError(e.message) } finally { setBusy(false) }
      }

      const tabs = panel?.tabs ?? []
      const current = tabs.find(t => t.id === tab)
      const chatWidth = collapsed ? 44 : Math.max(260, Math.min(360, Math.round(width * 0.36)))

      // 把一段文字放进宿主对话草稿；会话还没准备好时重试几次，最后退回剪贴板。
      const attachToConversation = useCallback(async text => {
        const sessionId = ownedSessionId
        if (sessionId) {
          try { await api('GET', '/capabilities') } catch (e) {
            setError(e.message)
            return 'failed'
          }
        }
        for (let attempt = 0; attempt < 3 && sessionId; attempt++) {
          const input = conversationInputOf(sessionId)
          if (input) {
            try { appendToDraft(input, text); return 'draft' } catch {}
          }
          await new Promise(resolve => setTimeout(resolve, 400))
        }
        return (await copyText(text)) ? 'clipboard' : 'failed'
      }, [ownedSessionId])

      // 首页快速添加旁的「在对话里说」：只放进草稿，不发送、不自动问 AI。
      const sayInChat = useCallback(async text => {
        const q = String(text ?? '').trim()
        if (!q) return 'empty'
        const result = await attachToConversation(q)
        notify(result === 'draft' ? '已放进对话草稿，确认后自己发送。'
          : result === 'clipboard' ? '当前没有可用对话，已复制到剪贴板；先点「开始对话」再粘贴。'
            : '没能放进对话，也没能复制，请手动复制。')
        return result
      }, [attachToConversation, notify])

      const attachHit = async hit => {
        const result = await attachToConversation(hitReference(hit))
        notify(result === 'draft' ? '已附到对话草稿，确认后自己发送。'
          : result === 'clipboard' ? '没有可用对话，已复制到剪贴板；先点「开始对话」再粘贴。'
            : '没能放进对话，也没能复制，请手动复制路径。')
      }

      const askAI = async query => {
        const q = (query || '').trim()
        if (!q) { notify('先输入要找的内容。'); return }
        const prompt = `在当前资料库里按意思找：「${q}」。先读相关文件再回答，列出文件路径和命中的原话。`
        const result = await attachToConversation(prompt)
        notify(result === 'draft' ? '已把问题附到对话草稿。'
          : result === 'clipboard' ? '已复制问题到剪贴板；先点「开始对话」再粘贴。'
            : '没能附到对话，也没能复制。')
      }

      // 文字稿归在 recordings 分页，但任务中心只有列表、打不开文件；文字稿就在素材条目里，到素材分页打开它。
      const openHit = hit => {
        const tabId = hit.kind === 'transcript' ? 'materials' : hit.tabId
        setSearchOpen(false)
        setTab(tabId)
        setOpenRequest({ tabId, path: hit.path, nonce: Date.now() + Math.random() })
      }

      // 文字稿命中带 playAt：打开那条素材，从那一句开始播放。
      const playFromHit = hit => {
        setSearchOpen(false)
        setTab('materials')
        setOpenRequest({ tabId: 'materials', path: hit.path, playAt: hit.playAt, nonce: Date.now() + Math.random() })
      }

      // 选题分页建出选题后切到文章分页并打开那一篇。
      const openArticle = path => {
        setTab('articles')
        setOpenRequest({ tabId: 'articles', path, nonce: Date.now() + Math.random() })
      }

      // 首页的编辑冲突：按路径找到能打开它的分页（文章 / 素材 / 选题简报 / 未知之境 / 自定义分页），
      // 切过去并让那个分页打开这份文件；找不到分页时回首页并提示用顶栏搜索。
      const openConflict = path => {
        const fixed = path.startsWith('内容库/文章/') ? 'articles'
          : path.startsWith('内容库/素材/') ? 'materials'
            : path.startsWith('内容库/选题简报/') ? 'topics'
              : path.startsWith('内容库/未知之境/') ? 'unknown'
                : path.startsWith('内容库/规则/') ? 'rules'
                  : null
        const custom = fixed ? null : tabs.find(t => t.folder && (path === t.folder || path.startsWith(t.folder + '/')))
        const tabId = fixed ?? custom?.id
        if (!tabId) {
          notify(`没有能打开 ${path} 的分页，可以用顶栏搜索打开它。`)
          return
        }
        setTab(tabId)
        if (tabId !== 'topics' && tabId !== 'unknown' && tabId !== 'rules') setOpenRequest({ tabId, path, nonce: Date.now() + Math.random() })
      }

      const vaultReady = vault?.status === 'ready'
      let content
      if (!vault) content = h('div', { className: 'beer-muted' }, '加载中…')
      else if (!vaultReady) {
        content = h('div', { className: 'beer-card' },
          h('h2', null, vault.status === 'missing' ? '之前选的资料库找不到了' : '选择资料库文件夹'),
          h('p', { className: 'beer-muted' }, vault.status === 'missing'
            ? `原来的位置：${vault.path}。请重新选择，Beer 不会自动新建文件夹。`
            : '选择一个空文件夹或已有的 Obsidian 库。素材、日程和文章都保存在这里，之后可以更换。'),
          h('button', { className: 'beer-btn pri', onClick: chooseVault, disabled: busy }, '选择文件夹…'), manualPath)
      } else if (current?.id === 'home') {
        content = h(HomeView, {
          key: `${vault.path}|home`,
          narrow: width - chatWidth < 760,
          catalog, onOpenTab: setTab,
          onOpenArticle: openArticle,
          onOpenConflict: openConflict,
          onError: setError,
          onSayInChat: sayInChat,
        })
      } else if (current?.id === 'topics') {
        content = h(TopicsView, {
          key: `${vault.path}|topics`,
          onError: setError,
          onOpenArticles: openArticle,
        })
      } else if (current?.id === 'unknown') {
        content = h(UnknownView, {
          catalog, stamp: unknownStamp,
          key: `${vault.path}|unknown`,
          narrow: width - chatWidth < 700,
          onError: setError,
        })
      } else if (current?.id === 'materials') {
        content = h(MaterialsView, {
          key: `${vault.path}|materials`, capabilities, notify, vaultPath: vault.path,
          onSubmitLinks: text => { handedLinks = text; setTab('recordings') },
          narrow: width - chatWidth < 640,
          onError: setError,
          openRequest: openRequest && openRequest.tabId === 'materials' ? openRequest : null,
        })
      } else if (current?.id === 'recordings') {
        const onOpenMaterial = path => openHit({ tabId: path.startsWith('内容库/未知之境/') ? 'unknown' : 'materials', path })
        content = catalogStatus(catalog)
          ? h(CatalogCard, { key: vault.path, catalog, open: onOpenMaterial, openSettings: setSettingsOpen, stamp: settingsStamp,
            refresh: () => watcher.current?.refresh() },
            catalog.state === 'current' && h(ManagedHistory, { key: 'history-' + vault.path }))
          : h('div', { className: 'tc' }, h('div', { className: 'beer-card' }, h('div', { className: 'tc-empty' },
            h('b', null, '还没有配对托管 Home'),
            '配对后可以转写录音和视频、保存链接。已保存的内容仍在素材里。',
            h('div', { className: 'beer-rowo' },
              h('button', { className: 'beer-btn pri', onClick: () => setSettingsOpen('home') }, '设置 Home'),
              h('button', { className: 'beer-btn', onClick: () => setTab('materials') }, '查看素材')))))
      } else if (current?.id === 'trash') {
        content = h(TrashView, {
          key: `${vault.path}|trash`,
          onError: setError,
          openRequest: openRequest && openRequest.tabId === 'trash' ? openRequest : null,
        })
      } else if (current?.id === 'articles') {
        content = h(ArticlesView, {
          key: `${vault.path}|articles`, sessionId: ownedSessionId,
          narrow: width - chatWidth < 700, onError: setError,
          openRequest: openRequest && openRequest.tabId === 'articles' ? openRequest : null,
        })
      } else if (current?.id === 'publish') {
        content = h(PublishView, {
          key: `${vault.path}|publish`,
          narrow: width - chatWidth < 700,
          onError: setError,
        })
      } else if (current?.id === 'rules') {
        content = h(RulesView, { key: `${vault.path}|rules`, onError: setError })
      } else if (current?.folder) {
        const view = current.style === 'list'
          ? h(EntryListView, {
            key: `${vault.path}|${current.id}|list`,
            folder: current.folder,
            tabId: current.id,
            tabTitle: current.title,
            onError: setError,
            openRequest: openRequest && openRequest.tabId === current.id ? openRequest : null,
          })
          : h(LibraryView, {
            key: `${vault.path}|${current.id}`,
            folder: current.folder,
            tabId: current.id,
            tabTitle: current.title,
            narrow: width - chatWidth < 640,
            onError: setError,
            openRequest: openRequest && openRequest.tabId === current.id ? openRequest : null,
          })
        content = current.custom
          ? h('div', null,
            h('div', { className: 'beer-custom-bar' },
              h('span', { title: current.folder }, `自定义分页 · ${current.style === 'list' ? '条目列表' : '笔记'} · ${current.folder}`),
              h('button', { className: 'beer-btn ghost', onClick: () => removeTab(current), disabled: busy }, '删除这个分页')),
            view)
          : view
      } else {
        content = h('div', { className: 'beer-muted' }, '加载中…')
      }

      const chatEmpty = !owned && h('div', { className: 'beer-chat-empty' },
        h('div', { className: 'beer-muted' }, vaultReady ? '开始对话后，DSH 会将这个文件夹用作 AI 工作区。' : '选择资料库后即可开始对话。'),
        vaultReady && h('button', { className: 'beer-btn pri', onClick: newChat, disabled: busy }, '开始对话'))
      const chatLong = owned && contextTokens != null && contextTokens >= LONG_CHAT_TOKENS
        && h('div', { className: 'beer-chat-long', role: 'status' }, '对话已经很长，可以点「新对话」新开。')

      // 顶栏放不下完整内容时换成紧凑写法，始终只占一行。
      const compact = width < COMPACT_TOP_WIDTH
      const vaultName = vaultReady ? vault.path.split(/[\\/]/).pop() || vault.path : ''

      return h('div', { className: 'beer', ref: rootRef },
        h('style', null, CSS),
        h('header', { 'data-window-drag': '', className: 'beer-top' + (compact ? ' compact' : '') },
          h('span', { className: 'beer-ttl' }, 'Beer'),
          h('input', {
            ref: searchRef,
            className: 'beer-search',
            value: searchInput,
            placeholder: compact ? `搜索 ${SEARCH_KEY}` : `搜索整个资料库 ${SEARCH_KEY}`,
            'aria-label': '搜索资料库',
            onChange: e => setSearchInput(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !e.nativeEvent?.isComposing) { e.preventDefault(); setSearchOpen(true) }
            },
          }),
          capabilities.opencode && h(QuotaPill, { key: 'quota-' + pillKeys.quota }),
          h('button', {
            type: 'button', className: 'beer-gear', onClick: () => setSettingsOpen('home'),
            title: '设置连接和自动任务', 'aria-label': '设置', 'aria-expanded': !!settingsOpen,
          }, '⚙'),
          h('div', { className: 'beer-vault' },
            vaultReady && compact && h(Menu, {
              label: vaultName, title: `资料库：${vault.path}`, className: 'beer-btn ghost',
              items: [
                { key: 'choose', label: '更换库', onClick: chooseVault, disabled: busy },
                { key: 'path', label: '输入路径', onClick: () => setEditingPath(true), disabled: busy },
              ],
            }),
            vaultReady && !compact && h('span', { title: vault.path }, vaultName),
            vaultReady && !compact && h('button', { className: 'beer-btn ghost', onClick: chooseVault, disabled: busy }, '更换库'),
            vaultReady && !compact && manualPath)),
        error && h('div', { className: 'beer-err', role: 'alert' }, error),
        notice && h('div', { className: 'beer-toast', role: 'status' }, notice),
        h('div', { className: 'beer-body' },
          h('div', { className: 'beer-biz' },
            // 固定分页在竖线左边，用「＋」加的分页在右边（布局见 docs/layouts/v3.html）。
            h(TabBar, {
              tabs, tab, onSelect: setTab, canAdd: vaultReady,
              formOpen, onToggleForm: () => setFormOpen(open => !open),
            }),
            formOpen && h(TabForm, { onCreate: createTab, onCancel: () => setFormOpen(false) }),
            h('div', { className: 'beer-content' }, h(Connections.Provider, { value: capabilities }, content))),
          h('aside', { className: 'beer-chat' + (collapsed ? ' mini' : ''), style: { width: chatWidth } },
            h('div', { className: 'beer-chat-hd' },
              h('button', { className: 'beer-btn ghost', onClick: toggleChat, 'aria-label': collapsed ? '展开对话栏' : '收起对话栏' }, collapsed ? '⇤' : '⇥ 收起'),
              collapsed ? h('span', { className: 'beer-v' }, 'AI 对话') : h('b', null, 'AI'),
              // 没有对话时只显示「开始对话」（宿主规范），「新对话」只在已有对话时出现
              !collapsed && owned && h('button', {
                className: 'beer-btn ghost beer-chat-new', onClick: newChat, disabled: busy,
                title: '新建一个对话，当前对话留在 DSH 里',
              }, '＋ 新对话')),
            // 宿主的原生对话节点始终挂着，收起时只隐藏，不卸载
            h('div', { className: 'beer-chat-mount', style: { display: collapsed ? 'none' : 'flex' } },
              chatEmpty,
              chatLong,
              session && h(SessionProvider, { key: ownedSessionId, session }, renderSlot('beer.chat', {}))))),
        editingPath && h('div', { className: 'beer-overlay', onKeyDown: e => {
          if (e.key === 'Escape') setEditingPath(false)
        } }, h('div', { className: 'beer-modal', role: 'dialog', 'aria-label': '打开资料库' },
          h('form', { className: 'beer-searchhd', onSubmit: e => {
            e.preventDefault()
            if (!busy) selectVault(e.currentTarget.elements.path.value)
          } },
          h('input', { name: 'path', required: true, autoFocus: true, autoComplete: 'off',
            placeholder: '输入已有文件夹的绝对路径', 'aria-label': '资料库绝对路径' }),
          h('button', { className: 'beer-btn ghost', type: 'button', onClick: () => setEditingPath(false) }, '取消'),
          h('button', { className: 'beer-btn pri', disabled: busy }, '打开文件夹')),
          error && h('div', { className: 'beer-err', role: 'alert' }, error))),
        renderFactorySlot('directory.browser', {
          open: choosing, busy, onPicked: selectVault, onCancel: () => setChoosing(false),
          onError: message => { setChoosing(false); setError(message) },
        }, { fallback: choosing && h('div', { className: 'beer-err', role: 'alert' }, '当前宿主未提供目录选择器') }),
        settingsOpen && h(SettingsOverlay, { section: settingsOpen, onManaged: refreshCatalog, vaultPath: vaultReady ? vault.path : undefined, onClose: () => { setSettingsOpen(''); setSettingsStamp(n => n + 1) }, onSaved: onSecretSaved }),
        searchOpen && h(SearchOverlay, {
          initialQuery: searchInput,
          onClose: () => setSearchOpen(false),
          onOpen: openHit,
          onAttach: attachHit,
          onAskAI: askAI,
          onPlayFrom: catalog?.state === 'current' ? playFromHit : undefined,
        }))
    }

    return BusinessPanel
  }

  function factory(require) {
    const React = require('react')
    const h = React.createElement
    let hostCtx
    // 放在组件树外面：在 DSH 里切到别处再回来，页面缓存还在。
    const pages = createPageStore()
    const freshPanel = () => createBusinessPanel(React, hostCtx, pages)

    function Panel(props) {
      const [BoundPanel, reset] = React.useState(freshPanel)
      return h('div', { style: { display: 'flex', height: '100%', width: '100%', minWidth: 0 } },
        h(BoundPanel, { ...props, onVaultChanged: () => reset(freshPanel) }))
    }

    function ChatView({ renderSlot }) {
      return renderSlot('conversation.session', { view: 'chat' })
    }

    function Chat({ renderFactorySlot }) {
      // 工作区由资料库决定，使用持续显示输入区的会话视图，避免空白页的切换工作区入口。
      return renderFactorySlot('conversation.content', { variant: 'embedded', phase: 'active', hero: false },
        { slots: { views: ChatView } })
    }

    function BeerIcon() {
      return h('svg', {
        width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      }, h('path', { d: 'M4 8h13v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM17 10h2a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2h-2M4 8a3 3 0 0 1 3-5 4 4 0 0 1 7 1 2.5 2.5 0 0 1 3 4M8 12v5m5-5v5' }))
    }

    function apply(ctx) {
      hostCtx = ctx
      const { slots } = ctx
      slots.inject('main', function* () {
        yield slots.register({
          name: 'main', key: 'beer', children: { 'beer.chat': { kind: 'single', scope: 'session' } },
        }, Panel)
        yield slots.register({ name: 'beer.chat' }, Chat)
        yield slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist', id: 'beer', label: 'Beer', order: 20,
        }, BeerIcon))
      })
    }

    return { apply, inject: ['slots', 'sessions', 'workspaces', 'uiWorkspace'] }
  }

  factory.summaryDiff = summaryDiff
  factory.managedTaskStatus = managedTaskStatus
  factory.resubmission = resubmission
  factory.mediaOf = mediaOf
  factory.unknownRunState = unknownRunState
  factory.transcriptionStatus = transcriptionStatus
  factory.essayPreview = essayPreview
  factory.catalogStatus = catalogStatus
  factory.taskState = taskState
  factory.watchCatalog = watchCatalog
  factory.createPageStore = createPageStore // 单元测试用
  window.__ModuleLoader__.load({ id: 'beer-workbench', factory })
})()
