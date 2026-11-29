# 发信服务（beer-reminder）

系统里唯一的**发信服务**：给用户自己发两种邮件，Beer 建的**提醒**（到点发，issue #44）和 home 发的**通知**（立刻发，issue #82）。术语见根目录的 `GLOSSARY.md`。

这是一个 Cloudflare Worker：提醒和通知存在 D1 里，Cron 每分钟检查一次，用 Cloudflare 自带的发信功能（`send_email` 绑定）发邮件。和 MacBook 开不开机、家里在不在线都没关系。Worker 名 `beer-reminder`、D1 库名、域名和目录名是它只发提醒时起的，没有改。

- 地址：`https://remind.example.com`（换成你自己域名的子域名；`workers.dev` 在国内访问不稳定）
- 套餐：Workers Free。发给账号里**验证过**的地址不收费，也不占发信额度（2026-11-12 实测可用）
- 发件人 `MAIL_FROM` 必须在 Email Routing 域名下；收件人固定是 `MAIL_TO`（只发给自己）。接口不接受收件人和发件人字段
- 提醒只做一次性的，不做重复提醒（周期性的日程由调用方每次生成下一条时再建）

## 接口

每个请求都要带 `Authorization: Bearer <token>`。两个调用方各用一个 token，按用途分权限：

| token（secret 名） | 调用方 | 能访问 | 发件人显示名 |
|---|---|---|---|
| `REMINDER_TOKEN` | Beer | `/reminders` | Beer 提醒 |
| `HOME_NOTIFY_TOKEN` | home | `/notifications` | home 通知 |

没带 token 或不对回 401；token 对但访问了另一个调用方的接口回 403（`forbidden`）。`/health` 两个 token 都能访问。

错误统一是 `{ "error": { "code", "message" } }`，`message` 是中文，可以直接给用户看。

### 提醒（Beer）

| 请求 | 说明 |
|---|---|
| `POST /reminders` | 建一条。请求体 `{ due_at, title, body?, source?, ref? }`。`due_at` 必须带时区，例如 `2026-11-18T13:30:00+08:00`；比现在早 2 分钟以上的拒绝（`due_in_past`）。`title` 最多 200 字，`body` 最多 5000 字。回 201 和这条提醒 |
| `GET /reminders` | 按到点时间排序列出（只有提醒，没有通知）。可选 `?status=pending\|sent\|failed\|cancelled`、`?ref=…`、`?limit=…`（默认 100，最多 500） |
| `GET /reminders/{id}` | 查一条 |
| `DELETE /reminders/{id}` | 取消待发的，回这条提醒（状态 `cancelled`；重复取消也成功）。已发或已失败的回 409 |

提醒的字段：`id`、`due_at`（UTC）、`due_at_beijing`（「2026 年 11 月 18 日（周三）13:30」）、`title`、`body`、`source`（调用方，例如 `beer`）、`ref`（调用方自己的编号）、`status`、`attempts`、`last_error`、`sent_at`、`created_at`。

### 通知（home）

| 请求 | 说明 |
|---|---|
| `POST /notifications` | 发一条。请求体 `{ subject, markdown, ref? }`：`subject` 最多 200 字，`markdown` 最多 10 万字，`ref` 是调用方自己的编号（只用来追查）。**当场发一次**，回 201 和这条通知：`status` 是 `sent`（发出了）或 `pending`（当场没发出，之后自动重试） |
| `GET /notifications` | 排查用，新的在前。可选 `?status=pending\|sent\|failed`、`?ref=…`、`?limit=…`（默认 100，最多 500）。列表里不带 `markdown` |
| `GET /notifications/{id}` | 查一条，带 `markdown` |

通知没有取消。字段：`id`、`subject`、`markdown`（只在查一条时有）、`ref`、`status`、`attempts`、`last_error`、`sent_at`、`created_at`。

通知的标题和正文原样发出，不加前缀和签名。`markdown` 开头可以放一个「键：值」的无序列表，模板会把它排成信息小表，其中「类型」决定颜色：

```markdown
- 链接：https://xhslink.cn/o/…
- 类型：视频
- 来源：小红书
- 完成时间：2026 年 11 月 28 日（周六）14:32

## 一句话概括
…
```

列表每一项都得是「键：值」（键最多 8 个字，中英文冒号都行）才算信息列表，否则按普通列表显示。

没配 `MAIL_FROM` / `MAIL_TO` 时建提醒、发通知都直接回 503 `mail_not_configured`，不会收了发不出去。

## 发送和重试

- 通知收到就当场发；提醒由 Cron 每分钟把到了 `next_try_at` 的发出去，每张表一次最多 20 条。实测提醒到点后 1 分钟内发出。
- 发之前先「认领」：把 `next_try_at` 往后推 5 分钟，推成功的那次触发才发，所以两次触发重叠也不会重复发。通知当场发时也先存成已认领的，Worker 中途被杀的话 5 分钟后由 Cron 接着发。
- 发信失败按 1、2、4、8、16 分钟的间隔重试，一共试 6 次（通知当场那次算第 1 次），还失败就记为 `failed`，原因写在 `last_error`。
- 提醒晚发 5 分钟以上（比如 Cloudflare 那边出故障后恢复），邮件里注明「原定 xx:xx，晚发了 N 分钟」。
- 时间一律按北京时间显示，存的是 UTC。
- 新部署的 Cron 大约 3 分钟后才开始触发（2026-11-12 实测），刚部署完马上到点的提醒会晚几分钟。

## 邮件样式

每封邮件都有 `html` 和 `text` 两部分（`src/render.js`）。

- 版式是「B 卡片」（样张用下面的 `npm run sample` 生成）：浅灰底白卡片；顶部细色条和类型标签按类型着色（视频红、录音蓝、图文绿，提醒和其他用中性色）；标题；信息小表；正文；卡片下面一行发件人名。
- 只用内联样式和 table 布局，不用 `<style>`、外部字体和图片，最大宽度 640px。原因：QQ 邮箱会删 `<head>` 里的样式、不认 `prefers-color-scheme`，App 深色模式会自动反转颜色。
- 通知：`markdown` 用 [marked](https://marked.js.org/) 转成 HTML 再加内联样式；`text` 就是 Markdown 原文。原始 HTML（`<script>`、`<img>` 等）一律转义成文字；图片显示成链接；只认 http(s) 和 mailto 链接。
- 提醒：信息小表里是提醒时间和晚发说明，正文按纯文字显示（不当 Markdown）。纯文本部分跟原来一样（带「—— Beer 提醒」）。

看样张：

```bash
npm run sample   # 生成 samples/*.html（同名 .txt 是纯文本部分），用浏览器打开
```

样张走的是真实的发信流程（假的 D1 和发信绑定），就是实际会发出去的邮件。

## 部署

第一次部署（已经做过，记在这里备查）：

```bash
cd cloud/reminder
npm install
npx wrangler login
npx wrangler d1 create beer-reminder          # 把 database_id 填进 wrangler.toml
npx wrangler d1 migrations apply beer-reminder --remote
npx wrangler deploy
openssl rand -hex 32 | tr -d '\n' | npx wrangler secret put REMINDER_TOKEN   # 同一个值存进 Beer 钥匙串的 reminder-api-key
printf '<发件地址>' | npx wrangler secret put MAIL_FROM
printf '<验证过的收件地址>' | npx wrangler secret put MAIL_TO
```

还要在 Cloudflare 后台（或用 `wrangler email routing enable <域名>`）给域名开 Email Routing，并添加、验证收件地址（`wrangler email routing addresses create <地址>`，再去邮箱点验证链接）。

加通知接口（#82）时要多做两步：

```bash
npm run migrate                                                                # 建 notifications 表（migrations/0002）
openssl rand -hex 32 | tr -d '\n' | npx wrangler secret put HOME_NOTIFY_TOKEN  # 同一个值配给 home 的 HOME_NOTIFY_TOKEN
```

先跑迁移再 `npx wrangler deploy`，不然新代码的 Cron 查 `notifications` 表会出错。

改代码以后：`npm test`，然后 `npx wrangler deploy`。改表结构时在 `migrations/` 加新文件，再跑 `npm run migrate`。

## 测试

```bash
npm test
```

测试用 Node 自带的 `node:sqlite` 模拟 D1，跑的是真实的建表 SQL；发信和时钟都换成假的。

- 提醒（`test/reminders.test.js`）：建、列、取消、到点发、重叠触发只发一次、失败重试、连续失败记为失败、重启后照常发、晚发注明原定时间。
- 通知（`test/notifications.test.js`）：当场发成功、当场失败后重试成功、连续失败记为 `failed`、token 权限、发件人显示名、正文上限、列表和筛选、提醒邮件的 HTML 部分。
- 排版（`test/render.test.js`）：Markdown 转 HTML、原始 HTML 被转义、信息小表、按类型着色、提醒模板。
