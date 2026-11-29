-- 通知：home 在事情发生时立刻发的邮件（#82）。收到就当场发一次；失败留在这里，由 Cron 按提醒的节奏重试。
-- 时间和 reminders 一样存 UTC 的 ISO 字符串。没有取消，所以没有 cancelled 状态。
CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  subject     TEXT NOT NULL,
  markdown    TEXT NOT NULL,                  -- 正文 Markdown，最多 10 万字；邮件的纯文本部分就是它
  ref         TEXT NOT NULL DEFAULT '',       -- 调用方自己的编号，只用来追查
  status      TEXT NOT NULL DEFAULT 'pending' -- pending 待重试 / sent 已发 / failed 失败
              CHECK (status IN ('pending', 'sent', 'failed')),
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT NOT NULL,                  -- 下一次可以尝试发送的时间（UTC）；也用来认领
  last_error  TEXT,
  sent_at     TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE INDEX notifications_due ON notifications (status, next_try_at);
CREATE INDEX notifications_ref ON notifications (ref);
