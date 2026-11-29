// 发信服务的业务逻辑：HTTP 接口和每分钟的 Cron。给用户自己发两种邮件：提醒（到点发）和通知（立刻发）。
// 不直接依赖 Workers 运行时，测试里用 node:sqlite 包一层假的 D1、用假的发信函数就能跑（见 test/helpers.js）。
//
//   POST   /reminders            建一条提醒 { due_at, title, body?, source?, ref? } → 201 提醒
//   GET    /reminders            列出提醒 ?status=pending|sent|failed|cancelled&ref=…&limit=…
//   GET    /reminders/{id}       查一条
//   DELETE /reminders/{id}       取消还没发的 → 200 提醒（状态 cancelled）；已发 / 已失败 409
//   POST   /notifications        发一条通知 { subject, markdown, ref? }：当场发 → 201 { id, status: sent|pending, … }
//   GET    /notifications        列出通知（排查用）?status=pending|sent|failed&ref=…&limit=…
//   GET    /notifications/{id}   查一条
//   GET    /health               { ok: true }
//
// 按 token 分权限：REMINDER_TOKEN（Beer）只能访问 /reminders，HOME_NOTIFY_TOKEN（home）只能访问 /notifications，
// 拿错 403；没 token 或不对 401。发件人显示名由 token 决定，收件人固定是 MAIL_TO，请求里都不能指定。
// 错误统一 { error: { code, message } }，message 是中文，调用方直接转给用户看。
import { renderNotification, renderReminder } from './render.js'

export const MAX_ATTEMPTS = 6
/** 第 n 次失败后隔多久再试（分钟）：1、2、4、8、16。第 6 次还失败就记为 failed。提醒和通知一样。 */
export const RETRY_MINUTES = [1, 2, 4, 8, 16]
/** 认领一封邮件后，这段时间内别的触发不会再碰它（发信最慢也就十几秒）。 */
const CLAIM_MINUTES = 5
/** 晚发超过这么久，邮件里注明原定时间。 */
const LATE_NOTE_MINUTES = 5
/** 到点时间可以比现在早这么久（AI 算时间、网络慢都会有几十秒误差）；再早就拒绝。 */
const PAST_GRACE_MINUTES = 2
const BATCH = 20
const TITLE_MAX = 200
const BODY_MAX = 5000
const MARKDOWN_MAX = 100_000
const SHORT_MAX = 200
const REMINDER_STATUSES = ['pending', 'sent', 'failed', 'cancelled']
const NOTIFICATION_STATUSES = ['pending', 'sent', 'failed']

/** 调用方：哪个 secret 是它的 token、能访问哪个资源、发件人显示名叫什么。 */
const CALLERS = [
  { secret: 'REMINDER_TOKEN', resource: 'reminders', sender: 'Beer 提醒' },
  { secret: 'HOME_NOTIFY_TOKEN', resource: 'notifications', sender: 'home 通知' },
]
const SENDER = Object.fromEntries(CALLERS.map(c => [c.resource, c.sender]))

/**
 * @param {object} deps
 * @param {D1Database} deps.db
 * @param {{ send(msg: object): Promise<{ messageId: string }> }} deps.email  send_email 绑定
 * @param {{ REMINDER_TOKEN?: string, HOME_NOTIFY_TOKEN?: string, MAIL_FROM?: string, MAIL_TO?: string }} deps.env
 * @param {() => Date} [deps.now]
 * @param {() => string} [deps.newId]
 * @param {(line: string) => void} [deps.log]
 */
export function createService({ db, email, env, now = () => new Date(), newId = () => crypto.randomUUID(), log = console.log }) {
  async function fetch(request) {
    try {
      const allowed = await authenticate(request)
      const url = new URL(request.url)
      const parts = url.pathname.split('/').filter(Boolean)
      const method = request.method

      if (parts.length === 1 && parts[0] === 'health' && method === 'GET') return json({ ok: true })
      const resource = parts[0]
      if (!SENDER[resource] || parts.length > 2) throw new ApiError(404, 'not_found', '没有这个接口')
      if (resource !== allowed) throw new ApiError(403, 'forbidden', `这个访问密钥不能访问 /${resource}`)
      const id = parts.length === 2 ? decodeURIComponent(parts[1]) : null

      if (resource === 'reminders') {
        if (!id && method === 'POST') return json(await create(await readJson(request)), 201)
        if (!id && method === 'GET') return json({ reminders: await list(url.searchParams) })
        if (id && method === 'GET') return json(view(await mustGet('reminders', id)))
        if (id && method === 'DELETE') return json(await cancel(id))
      } else {
        if (!id && method === 'POST') return json(await notify(await readJson(request)), 201)
        if (!id && method === 'GET') return json({ notifications: await listNotifications(url.searchParams) })
        if (id && method === 'GET') return json(notificationView(await mustGet('notifications', id), true))
      }
      throw new ApiError(405, 'method_not_allowed', '不支持这个请求方法')
    } catch (e) {
      if (e instanceof ApiError) return json({ error: { code: e.code, message: e.message } }, e.status)
      log(JSON.stringify({ error: String(e?.stack ?? e) }))
      return json({ error: { code: 'internal', message: '发信服务内部出错' } }, 500)
    }
  }

  /** 认出调用方，返回它能访问的资源。 */
  async function authenticate(request) {
    const configured = CALLERS.filter(c => env[c.secret])
    if (!configured.length) {
      throw new ApiError(503, 'not_configured', '发信服务还没设访问密钥（REMINDER_TOKEN / HOME_NOTIFY_TOKEN）')
    }
    const header = request.headers.get('authorization') ?? ''
    for (const caller of configured) {
      if (await sameSecret(header, `Bearer ${env[caller.secret]}`)) return caller.resource
    }
    throw new ApiError(401, 'unauthorized', '访问密钥不对')
  }

  function requireMail(what) {
    if (!env.MAIL_FROM || !env.MAIL_TO) {
      // 没配好发信就不收，免得收了发不出去
      throw new ApiError(503, 'mail_not_configured', `发信服务还没配好发信地址（MAIL_FROM / MAIL_TO），${what}`)
    }
  }

  async function create(body) {
    requireMail('提醒没建成')
    requireObject(body)
    const due = parseDue(body.due_at)
    const current = now()
    if (due.getTime() < current.getTime() - PAST_GRACE_MINUTES * 60e3) {
      throw new ApiError(400, 'due_in_past', `到点时间 ${beijing(due)} 已经过了，提醒没建成`)
    }
    const title = text(body.title, 'title', TITLE_MAX, true)
    const reminder = {
      id: newId(),
      due_at: due.toISOString(),
      title,
      body: text(body.body, 'body', BODY_MAX),
      source: text(body.source, 'source', SHORT_MAX),
      ref: text(body.ref, 'ref', SHORT_MAX),
      status: 'pending',
      attempts: 0,
      next_try_at: due.toISOString(),
      last_error: null,
      sent_at: null,
      created_at: current.toISOString(),
      updated_at: current.toISOString(),
    }
    await db.prepare(
      `INSERT INTO reminders (id, due_at, title, body, source, ref, status, attempts, next_try_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(reminder.id, reminder.due_at, reminder.title, reminder.body, reminder.source, reminder.ref,
      reminder.next_try_at, reminder.created_at, reminder.updated_at).run()
    return view(reminder)
  }

  async function list(params) {
    const rows = await query('reminders', params, REMINDER_STATUSES, 'due_at ASC')
    return rows.map(view)
  }

  async function listNotifications(params) {
    const rows = await query('notifications', params, NOTIFICATION_STATUSES, 'created_at DESC')
    return rows.map(row => notificationView(row, false))
  }

  async function query(table, params, statuses, order) {
    const where = []
    const args = []
    const status = params.get('status')
    if (status) {
      if (!statuses.includes(status)) throw new ApiError(400, 'invalid', `status 只能是 ${statuses.join(' / ')}`)
      where.push('status = ?')
      args.push(status)
    }
    const ref = params.get('ref')
    if (ref) {
      where.push('ref = ?')
      args.push(ref)
    }
    const limit = Math.min(Math.max(Number.parseInt(params.get('limit') ?? '100', 10) || 100, 1), 500)
    const sql = `SELECT * FROM ${table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY ${order} LIMIT ${limit}`
    const { results } = await db.prepare(sql).bind(...args).all()
    return results
  }

  async function mustGet(table, id) {
    const row = await db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first()
    if (!row) throw new ApiError(404, 'not_found', table === 'reminders' ? '没有这条提醒' : '没有这条通知')
    return row
  }

  async function cancel(id) {
    const at = now().toISOString()
    const { meta } = await db.prepare(
      `UPDATE reminders SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'pending'`,
    ).bind(at, id).run()
    const row = await mustGet('reminders', id)
    if (meta.changes === 0 && row.status !== 'cancelled') {
      const what = row.status === 'sent' ? '已经发出去了' : '已经发送失败'
      throw new ApiError(409, 'not_pending', `这条提醒${what}，不能取消`)
    }
    return view(row)
  }

  /** 收下一条通知并当场发一次。先存成「已认领」，发信中途 Worker 被杀，Cron 过 CLAIM_MINUTES 后会接着发。 */
  async function notify(body) {
    requireMail('通知没发出')
    requireObject(body)
    const subject = text(body.subject, 'subject', TITLE_MAX, true)
    const markdown = body.markdown
    if (typeof markdown !== 'string' || !markdown.trim()) throw new ApiError(400, 'invalid', 'markdown 必填')
    if (markdown.length > MARKDOWN_MAX) throw new ApiError(400, 'invalid', `markdown 太长（最多 ${MARKDOWN_MAX} 字）`)
    const ref = text(body.ref, 'ref', SHORT_MAX)
    const current = now()
    const at = current.toISOString()
    const row = {
      id: newId(), subject, markdown, ref, status: 'pending', attempts: 0,
      next_try_at: claimUntil(current), last_error: null, sent_at: null, created_at: at, updated_at: at,
    }
    await db.prepare(
      `INSERT INTO notifications (id, subject, markdown, ref, status, attempts, next_try_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    ).bind(row.id, row.subject, row.markdown, row.ref, row.next_try_at, at, at).run()
    await deliver('notifications', row, current)
    return notificationView(await mustGet('notifications', row.id), false)
  }

  /** 每分钟一次：把到点的提醒和待重试的通知发出去。发信失败按 RETRY_MINUTES 重试。 */
  async function tick() {
    const current = now()
    const at = current.toISOString()
    const outcome = { sent: 0, retry: 0, failed: 0 }
    let seen = 0
    for (const [table, order] of [['reminders', 'due_at'], ['notifications', 'created_at']]) {
      const { results } = await db.prepare(
        `SELECT * FROM ${table} WHERE status = 'pending' AND next_try_at <= ? ORDER BY ${order} ASC LIMIT ${BATCH}`,
      ).bind(at).all()
      seen += results.length
      for (const row of results) {
        // 认领：只有把 next_try_at 推后成功的那一次触发才去发，防止两次触发重叠时重复发
        const claim = await db.prepare(
          `UPDATE ${table} SET next_try_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND next_try_at = ?`,
        ).bind(claimUntil(current), at, row.id, row.next_try_at).run()
        if (claim.meta.changes !== 1) continue
        outcome[await deliver(table, row, current)]++
      }
    }
    if (seen) log(JSON.stringify({ tick: at, ...outcome }))
    return outcome
  }

  /** 发一次已认领的邮件，记下结果：'sent' / 'retry' / 'failed'。 */
  async function deliver(table, row, current) {
    const at = current.toISOString()
    try {
      await email.send(table === 'reminders' ? reminderMessage(row, current) : notificationMessage(row))
      await db.prepare(
        `UPDATE ${table} SET status = 'sent', attempts = attempts + 1, sent_at = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
      ).bind(at, at, row.id).run()
      return 'sent'
    } catch (e) {
      const attempts = row.attempts + 1
      const error = describeSendError(e)
      log(JSON.stringify({ table, id: row.id, attempts, error }))
      if (attempts >= MAX_ATTEMPTS) {
        await db.prepare(
          `UPDATE ${table} SET status = 'failed', attempts = ?, last_error = ?, updated_at = ? WHERE id = ?`,
        ).bind(attempts, error, at, row.id).run()
        return 'failed'
      }
      const next = new Date(current.getTime() + RETRY_MINUTES[attempts - 1] * 60e3).toISOString()
      await db.prepare(
        `UPDATE ${table} SET attempts = ?, last_error = ?, next_try_at = ?, updated_at = ? WHERE id = ?`,
      ).bind(attempts, error, next, at, row.id).run()
      return 'retry'
    }
  }

  function envelope(resource) {
    return { to: env.MAIL_TO, from: { email: env.MAIL_FROM, name: SENDER[resource] } }
  }

  function reminderMessage(row, current) {
    const due = new Date(row.due_at)
    const lateMinutes = Math.floor((current.getTime() - due.getTime()) / 60e3)
    const dueText = beijing(due)
    const lateText = lateMinutes >= LATE_NOTE_MINUTES ? `原定 ${dueText}，晚发了 ${formatMinutes(lateMinutes)}` : ''
    const lines = [row.title, '', `提醒时间：${dueText}`]
    if (lateText) lines.push(`（${lateText}）`)
    if (row.body) lines.push('', row.body)
    lines.push('', '—— Beer 提醒')
    const { html, text } = renderReminder({ title: row.title, dueText, lateText, body: row.body, text: lines.join('\n') })
    return { ...envelope('reminders'), subject: `提醒：${row.title}`, html, text }
  }

  function notificationMessage(row) {
    const { html, text } = renderNotification({ subject: row.subject, markdown: row.markdown })
    return { ...envelope('notifications'), subject: row.subject, html, text }
  }

  return { fetch, tick, create, list, cancel, notify }
}

function claimUntil(current) {
  return new Date(current.getTime() + CLAIM_MINUTES * 60e3).toISOString()
}

function requireObject(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'invalid', '请求体要是 JSON 对象')
}

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** 接口返回给调用方的形状：和表的列一致，next_try_at 只在待发时有意义。 */
export function view(row) {
  return {
    id: row.id,
    due_at: row.due_at,
    due_at_beijing: beijing(new Date(row.due_at)),
    title: row.title,
    body: row.body,
    source: row.source,
    ref: row.ref,
    status: row.status,
    attempts: row.attempts,
    last_error: row.last_error ?? null,
    sent_at: row.sent_at ?? null,
    created_at: row.created_at,
  }
}

/** 通知的形状。正文最长 10 万字，列表里不带，按 id 查一条时才带。 */
export function notificationView(row, withMarkdown) {
  return {
    id: row.id,
    subject: row.subject,
    ...(withMarkdown ? { markdown: row.markdown } : {}),
    ref: row.ref,
    status: row.status,
    attempts: row.attempts,
    last_error: row.last_error ?? null,
    sent_at: row.sent_at ?? null,
    created_at: row.created_at,
  }
}

/** 到点时间必须带时区（Z 或 +08:00），不认没时区的写法，免得按 UTC 理解成晚 8 小时。 */
function parseDue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new ApiError(400, 'invalid_due', 'due_at 要写成带时区的时间，例如 2026-11-18T13:30:00+08:00')
  }
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw new ApiError(400, 'invalid_due', `due_at 不是有效时间：${value}`)
  return date
}

function text(value, field, max, required = false) {
  if (value === undefined || value === null) {
    if (required) throw new ApiError(400, 'invalid', `${field} 必填`)
    return ''
  }
  if (typeof value !== 'string') throw new ApiError(400, 'invalid', `${field} 要是文字`)
  const trimmed = value.trim()
  if (required && !trimmed) throw new ApiError(400, 'invalid', `${field} 不能为空`)
  if (trimmed.length > max) throw new ApiError(400, 'invalid', `${field} 太长（最多 ${max} 字）`)
  return trimmed
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    throw new ApiError(400, 'invalid', '请求体不是合法的 JSON')
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

/** 比较密钥时不因长度或前缀提前返回（先各自做哈希再逐字节比）。 */
async function sameSecret(a, b) {
  const enc = new TextEncoder()
  const [ha, hb] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', enc.encode(s))))
  const x = new Uint8Array(ha)
  const y = new Uint8Array(hb)
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

function describeSendError(e) {
  const code = e?.code ? `${e.code}: ` : ''
  return (code + String(e?.message ?? e)).slice(0, 500)
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 北京时间：2026 年 11 月 18 日（周三）13:30。北京不用夏令时，直接加 8 小时。 */
export function beijing(date) {
  const d = new Date(date.getTime() + 8 * 3600e3)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${d.getUTCFullYear()} 年 ${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日（${WEEKDAYS[d.getUTCDay()]}）${hh}:${mm}`
}

function formatMinutes(minutes) {
  if (minutes < 60) return `${minutes} 分钟`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`
}
