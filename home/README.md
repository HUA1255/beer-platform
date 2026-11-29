# 家里服务（Mac mini）

一个 FastAPI 服务（工单 #18，规格 #1）：接收录音上传，调度 Windows 上的 BeeBox 转写（只调用 `/v1` 接口，#37），把转写稿交给 Windows 上的内容节点 Brew 生成摘要（#70），记录五步进度（上传、排队、转写、摘要、入库），失败后从断点重试，结果留着等 Beer 取回。第一版不读写内容库。

home 只做网关和编排（分步骤、选节点、记进度、重试、通过发信服务发通知），**不调 LLM，也不抓页面**（系统级决策：网关不调 LLM；beebox ADR-0014）。

技术选型：FastAPI + SQLite（标准库 `sqlite3`）+ uv。

## HTTP 接口

所有请求都要带 `Authorization: Bearer <HOME_ACCESS_KEY>`，缺少或错误返回 `401`。错误统一返回 `{"detail": "...", "error_code": "..."}`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康和机器在线状态：`machines.mac_mini / windows / brew / nas` 的 `online`；`windows` 另带 BeeBox 的 `ready`、`version`、`bilibili_login`（`valid` / `expired` / `absent`）；`brew` 读 Brew 的 `/v1/health`，带 `configured`（是否配了 `HOME_BREW_*`），在线时另带 `ready`、`version`、`model_reachable`（Brew 的文本模型能否连上；Brew 每 30 秒最多探测一次）。没配 Brew 时是 `{"configured": false, "online": false}`，连不上时是 `{"configured": true, "online": false}` |
| POST | `/recordings` | multipart 字段 `file`。原件先落本地暂存 `HOME_ORIGINALS_DIR/<编号>/<文件名>`，再 PUT 到 NAS 的 WebDAV，返回 `201` 和录音视图（含 `id`），随即开始转写。NAS 不可用返回 `503 ORIGINALS_UNAVAILABLE`，本地不留半成品 |
| GET | `/links/platforms` | 平台清单（#64），**链接规则的唯一出处**：`{platforms: [{key, name, hosts, path}]}`。`key` 是 `bilibili` / `youtube` / `x` / `zhihu` / `xiaohongshu`，`name` 是中文名；`hosts` 里的域名本身和它的子域名都算命中（主机名转小写、去掉末尾的点）；`path` 为 `null` 时不限路径，否则是从路径开头匹配的正则（Python `re.match` 和 JS `RegExp.test` 写法一致）；按清单顺序取第一个命中的。只认 http / https。Beer 读它并缓存，内置一份离线副本；两边测试用同一份样例 `tests/fixtures/link_platforms.json`。规则写在 `links.py` |
| POST | `/links` | JSON `{url, prefer?}`：通用链接入口（#64），只收平台清单里的链接，返回 `201` 和录音视图（`kind: "video"`），后面和录音走同一条流水线，进度、重试、删除、取回都用 `/recordings/{id}`。B 站、YouTube、X 单条帖子（`/<用户>/status/<id>`）、知乎 zvideo（`/zvideo/<数字 id>`）直接交给 BeeBox；小红书（`xiaohongshu.com`、`rednote.com`、`xhslink.com`、`xhslink.cn`）先「解析」，见下文「小红书」。清单以外的链接（包括知乎文章、回答，X 主页）返回 `400 UNSUPPORTED_URL`，缺 url 返回 `400 INVALID_URL`，没配 Brew 时小红书链接返回 `503 BREW_NOT_CONFIGURED`。`prefer` 是文字来源选择（#67）：`"asr"`（默认，省略或 `null` 时）本地转录，提交给 BeeBox 时带 `options.prefer: "asr"`；`"platform"` 优先平台字幕，不带 options（没有字幕 BeeBox 自动改走本地转录；X、知乎、小红书没有平台字幕）；其他值返回 `400 INVALID_PREFER`。选择记在录音记录里，重试、重新提交都沿用。视频的音频不存 NAS |
| POST | `/videos` | `/links` 的别名（#34 的旧入口），行为完全一样 |
| GET | `/recordings?status=ready` | 录音列表；`status` 可选 `processing` / `failed` / `ready`（结果就绪、等 Beer 取回）/ `stored` |
| GET | `/recordings/{id}` | 录音视图：`status`、五步 `steps[{key,name,status}]`（`pending`/`running`/`done`/`failed`）、`progress`（0–100）、`error_code`、`error`、`retryable`（失败能否在 BeeBox 上从断点重试），BeeBox 任务的 `job_status` 和 `stage`，以及 `summary`（摘要正文）、`summary_type`（会议 / 口述灵感 / 课程讲座 / 视频 / 图文）、`mail_error`（发信失败原因，没失败为 `null`）。另有 `kind`（`recording` / `video` / `note`：小红书图文、混合笔记解析之后是 `note`，#65）、`note_kind`（`image` / `mixed`，其他记录为 `null`）、`title`（视频是 BeeBox 给的标题，转写完之前是原链接；录音是文件名）、`source_url`；视频还有 `author`、`duration_ms`、`text_source`（实际文字来源：`platform_manual` 平台字幕、`platform_auto` 平台自动字幕、`asr` 本地转录）、`prefer`（提交时的选择 `asr` / `platform`；升级前的旧记录和录音为 `null`，旧视频记录按原来的「字幕优先」重试）、`platform` 和 `platform_name`（平台清单里的 key 和中文名，#64；录音为 `null`），第一步名叫「提交链接」，`original_path` 为 `null`。小红书链接在「提交链接」后面多一步「解析」（`key: "resolve"`），解析之前 `steps` 只有这两步，解析后按笔记类型补上后面的步骤（见下文「小红书」） |
| POST | `/recordings/{id}/retry` | 把失败的步骤改回待做、接着跑，返回 `202`（混合笔记两条分支各自重试，做完的步骤跳过）；没失败返回 `409 NOT_FAILED`；混合笔记的另一条分支还在跑返回 `409 STILL_RUNNING`；`NO_VIDEO_IN_POST` 返回 `409 NOT_RETRYABLE`（见下文「退回 Beer 的链接」） |
| DELETE | `/recordings/{id}` | 删除失败或已完成（`ready` / `stored`）的录音记录（#75），返回 `204`，BeeBox、Brew 上的任务一起清；NAS 上的原件不动，只清 Mac mini 本地暂存。Beer 删掉的素材条目由 Beer 自己移到回收站，home 不碰内容库。不存在 `404 NOT_FOUND`，还在处理 `409 STILL_RUNNING` |
| GET | `/recordings/{id}/transcript` | 取回 `{markdown, srt, summary, summary_type, kind, title, source_url, source, note, image_text}`（`source` 是 BeeBox 结果里的文字来源、标题、作者、时长、原链接）；没好返回 `409 NOT_READY`。小红书图文、混合笔记（#65）的 `note` 是 Brew collect 的结果：`{kind, note_id, canonical_url, title, desc, author, author_id, published_at, tags, counts, files}`，`files` 只列图片 `[{id, filename, content_type, size_bytes}]`（实况图的短视频不列），`image_text` 是读图得到的图上文字（Markdown）；图文笔记的 `markdown`、`srt` 为 `null`。其他记录的 `note`、`image_text` 为 `null` |
| GET | `/recordings/{id}/files/{file_id}` | 小红书笔记的原图（#65）：转发 Brew 的 `GET /v1/jobs/{collect 任务}/files/{file_id}/content`，原样返回图片和 `content-type`。Beer 连不到 Brew，也不拿 Brew 的 token，所以由 home 转发。`file_id` 不在这条记录的 `note.files` 里、或 Brew 上已经没有（入库后会删）返回 `404`（`FILE_NOT_FOUND` / `JOB_NOT_FOUND`），连不上 Brew 返回 `502` |
| POST | `/recordings/{id}/resummarize` | JSON `{type}`（`会议` / `口述灵感` / `课程讲座` / `视频` / `图文`）：向 Brew 提交带这个 `type` 的 `summary` 任务，按指定类型重做摘要，覆盖原摘要，文字稿和 srt 不动，返回录音视图。没好返回 `409 NOT_READY`，类型不认识返回 `400 TYPE_INVALID`，没配 Brew 返回 `503 SUMMARY_UNAVAILABLE`，Brew 出错返回 `502` 和 Brew 的错误码（原摘要保留） |
| POST | `/recordings/{id}/stored` | Beer 写进内容库后确认，「入库」一步完成，随后删除 BeeBox 上的任务和 Brew 上的 collect 任务（连同原图） |
| GET | `/recordings/{id}/audio` | 下载录音原件；视频返回 `404 NO_AUDIO` |

调度流程（BeeBox `/v1`，契约见 [HUA1255/beebox](https://github.com/HUA1255/beebox) 的 `openapi.json` 与 ADR-0009）：读 `GET /v1/health` 确认就绪 → `POST /v1/files` 流式上传得到文件 id → `POST /v1/jobs`（`kind=transcription`，`source: {type: "file", file_id}`；视频链接任务用 `source: {type: "url", url}`，小红书视频用 `source: {type: "direct", ...}`）→ 轮询 `GET /v1/jobs/{id}` → 导出 `/v1/jobs/{id}/exports/md` 和 `srt`、读 `/v1/jobs/{id}/result` 的 `source` → 摘要（交给 Brew，见下文）。每一步落库，服务重启后接着跑没完成的录音。

任务只看五种状态：`queued`（「排队」一步）、`running`（「转写」一步，`stage` 和 `progress` 显示进度，`progress` 换算成 0–100）、`succeeded`、`failed`、`cancelled`。重试时：
- 任务 `failed` 且 `retryable` → `POST /v1/jobs/{id}/retry`，BeeBox 从断点接着跑，不重新上传；
- 不可重试的失败（如 `MODEL_NOT_DOWNLOADED`）、已取消、或 BeeBox 上已没有这个任务（404，过了 30 天保留期等）→ 删掉旧任务，从原件重新提交一个新任务。

结果入库（`/stored`）或失败记录被删除后，home 调 `DELETE /v1/jobs/{id}`，BeeBox 同时清掉源文件；删不掉只记日志，留给 BeeBox 的保留期清理。

BeeBox 的错误码按 `beebox.py` 的 `ERROR_HINTS` 映射成中文提示，原样放在 `error_code`。常见：`WINDOWS_UNREACHABLE`（连不上 BeeBox）、`BEEBOX_NOT_READY`（数据库或存储不可用）、`AUTH_INVALID_TOKEN`（`HOME_BEEBOX_TOKEN` 不对）、`SPEECH_ENGINE_FAILED` / `TASK_INTERRUPTED`（转写失败或被重启打断，可从断点重试）、`MODEL_NOT_DOWNLOADED`（到 BeeBox 控制台下载模型）、视频链接的 `VIDEO_LOGIN_REQUIRED` / `VIDEO_NOT_ACCESSIBLE` / `UNSUPPORTED_URL` 等。「摘要」一步的错误码来自 Brew，见下文「摘要与邮件」。`VIDEO_LOGIN_REQUIRED` 的提示以「需要登录」开头（BeeBox 和 Brew 都是），可以重试。

### 小红书：先解析，再分流（#64、#65）

home 不抓页面、不读图，小红书链接交给 Brew 解析、抓取和读图：

1. 建记录时只有「提交链接」「解析」两步。「解析」调 Brew 的 `POST /v1/resolve`（同步），把结果（`kind`、`video_url`、`title`、`author`、`canonical_url`）记在记录的 `resolved` 列，标题和作者先放进 `source`，列表里马上能看到标题。
2. 按 `kind` 分流：
   - `video`：补上「排队」「转写」「摘要」「入库」，用 `video_url` 以 `source: {type: "direct", url, title, author, platform: "xiaohongshu", page_url: <canonical_url>}` 交给 BeeBox（BeeBox 原样写进结果的 `source`），后面和别的视频一样，摘要用「视频」类型。
   - `image`（图文笔记，包括实况图，#65）：补上「抓取」（`key: "collect"`）「读图」（`read_images`）「摘要」「入库」：
     1. 抓取：提交 Brew 的 `{kind: "collect", url: <canonical_url>}`，结果（正文 `desc`、作者、发布时间、话题、互动数、`files`）记在 `collected` 列，任务 id 记在 `brew_job_id`。**这个任务做完不删**，Beer 取原图要用，入库（或删除失败记录）后才删。服务重启时上次的任务还在跑就接着等；失败、取消或已经没了就删掉重新提交。
     2. 读图：提交 `{kind: "read_images", source_job_id: <collect 任务>}`（不传 `file_ids`，Brew 只读图片，不读实况视频），结果里的 `material` 记在 `image_text` 列。抓到的文件里没有图片就跳过。Brew 上 collect 任务已经没了（`JOB_NOT_FOUND` / `FILE_NOT_FOUND`）时这一步失败，同时把「抓取」改回待做，重试时先重新抓取。
     3. 摘要：`type: "图文"`，材料是正文 `{"kind": "text"}` 和图上文字 `{"kind": "ocr"}`（空的不交），`background` 带标题和作者。
   - `mixed`（混合笔记，#65）：补上「抓取」「读图」「排队」「转写」「摘要」「入库」。「抓取 → 读图」和「排队 → 转写」（同视频笔记，含直链过期重新解析）两条分支同时跑；一条失败时另一条照样跑完，摘要等着；两条都成功后一次摘要，材料是转写稿 `transcript`、正文 `text`、图上文字 `ocr`，类型「图文」，只生成一个条目。重试只把失败的步骤改回待做，做完的步骤跳过，所以只重跑失败的那条分支。
3. 直链过期：BeeBox 对直链的过期、4xx、5xx 报可重试的 `DOWNLOAD_NETWORK_ERROR`，超时报 `DOWNLOAD_TIMEOUT`。这时让 Brew 重新解析一次，删掉旧任务，用新的 `video_url` 再提交一次；第二次还失败就让这一步失败，可以手动重试。

「解析」「抓取」两步的错误码来自 Brew：`VIDEO_LOGIN_REQUIRED`（小红书拦下了 Brew 的请求，提示以「需要登录」开头，可重试；cookie 在 Brew 上配置，home 不处理）、`DOWNLOAD_NETWORK_ERROR` / `DOWNLOAD_TIMEOUT`（可重试）、`UNSUPPORTED_URL`（主页、合集、搜索等，不可重试）、`INVALID_URL`。「读图」一步沿用 Brew 的 `MODEL_*`（可重试）。完成后的通知标题是「小红书笔记已整理：<标题>」，正文附摘要。

collect 的结果格式还没写进 Brew 的 openapi（HUA1255/brew#20），以 brew 仓库 `brew/collect.py` 里 `collect_note` 的返回值为准。

### 退回 Beer 的链接（#64）

一种链接 home 处理不了，以不可重试的错误码结束，`/retry` 返回 `409 NOT_RETRYABLE`。Beer 取回时看到这个错误码，按清单以外的链接处理（抓页面存成「链接」条目）。#64 的 `UNSUPPORTED_NOTE_KIND`（小红书图文、混合笔记）在 #65 去掉了。

| 错误码 | 什么时候 |
|---|---|
| `NO_VIDEO_IN_POST` | 只有文字或图片的 X 帖子。BeeBox 现在报成可重试的 `DOWNLOAD_NETWORK_ERROR`（HUA1255/beebox#39 会改），home 先按 BeeBox 任务 `error` 里 yt-dlp 的原始报错「No video could be found」识别；BeeBox 改成新错误码（`VIDEO_NOT_FOUND_IN_POST`）后也认 |

### B 站登录失效提醒

每次读到 BeeBox 的 `/v1/health`（Beer 查 `/health`、提交录音前、以及每 `HOME_BEEBOX_HEALTH_INTERVAL` 秒一次的后台检查，默认 1800，设 0 关闭）都看 `bilibili_login`：变成 `expired` 时通过发信服务发一条「B 站登录已失效」通知，附 BeeBox 控制台地址（`<HOME_BEEBOX_BASE_URL>/console`），提醒扫码登录。同一次失效只发一次（记在 SQLite 的 `meta` 表，重启不重发），恢复后再失效会重新提醒；发信服务没收下时，下次读到再发。没配发信服务时只记日志。

## 录音原件的存放（#18，2026-11-07 改）

**NAS 上的 WebDAV 是主副本，本地目录只是暂存。** 不再依赖 SMB 挂载。

分工：
- 上传：写本地暂存 → `PUT` 到 WebDAV（`HOME_WEBDAV_ROOT/<编号>/<文件名>`）→ 两步都成功才算上传成功；失败清掉本地半成品，返回 `503 ORIGINALS_UNAVAILABLE`。
- 视图里的 `original_path` 是**NAS 上的相对路径**（`录音原件/<编号>/<文件名>`），Beer 直接写进素材条目。
- 入库确认（`POST /recordings/{id}/stored`）后删掉本地暂存，原件只留在 NAS。
- 重试、播放（`GET /recordings/{id}/audio`）时本地没有就自动从 NAS 取回；NAS 取不到返回 `503`。
- `/health` 的 `nas.online` 改成对 WebDAV 做 `PROPFIND`（根目录不存在会先建），不再看本地挂载点。

配置（见 `deploy/home-service.env.example`）：`HOME_WEBDAV_URL`（要带个人空间路径，如 `http://192.168.1.10:5005/your-space`）、`HOME_WEBDAV_USER`、`HOME_WEBDAV_PASSWORD`、`HOME_WEBDAV_ROOT`（默认 `录音原件`）。三个都留空时退回纯本地目录，和以前一样。

**为什么不用 SMB 挂载（2026-11-07 实测）**：极空间 Z2Pro 的 SMB 在 macOS 上反复挂载/卸载后会陷入僵死会话，`umount` 自己也会超时（`net.smb.fs.kern_hard_deadtimer` 600 秒才回收），表现为「空闲一会儿后所有操作卡死」。同一台 NAS 的 WebDAV（5005 明文 / 5006 加密，Basic 认证）稳定：局域网 `PUT` 2 MB ≈ 0.08 秒、50 MB ≈ 0.75 秒，回读哈希一致，中文目录名可用。而且 WebDAV 是普通 HTTP，不受内核挂载状态影响。

> 注意：`HOME_WEBDAV_URL` 指向局域网地址时，客户端用 `trust_env=False` 建连，**不走** `HTTP_PROXY/ALL_PROXY`。附带解决一个坑：Clash 注入的 `NO_PROXY` 里带 `[::1]`，httpx 解析会直接抛 `InvalidURL`。

## 摘要与邮件（#20；#70 起交给 Brew）

「摘要」一步向 Windows 上的内容节点 Brew 提交 `kind="summary"` 任务再轮询（契约见 HUA1255/brew 的 `openapi.json` 与 README；客户端是 `brew.py`，#64、#65 复用）。home 里没有提示词，也不调模型：类型判断、各类型的提示词、判断不出时按「会议」整理并在开头注明，都在 Brew 里。

- 请求：`POST /v1/jobs`，`Authorization: Bearer <HOME_BREW_TOKEN>`，转写稿作为一份材料 `{"kind": "transcript", "content": <文字稿 md>}`。
  - 录音：不传 `type`，由 Brew 判断。
  - 视频链接（#34）：`type: "视频"`，`background` 带 BeeBox 给的 `title`、`author`。
  - 小红书图文、混合笔记（#65）：`type: "图文"`，材料按顺序是转写稿 `transcript`（混合笔记）、正文 `text`、图上文字 `ocr`，空的不交；`background` 带标题和作者。
  - 重新总结（`/resummarize`）：带用户选的 `type`，材料不变；视频、笔记照样带 `background`。
- 轮询 `GET /v1/jobs/{id}` 到 `succeeded`，读 `GET /v1/jobs/{id}/result` 的 `{type, markdown}`，写进 `summary_type` 和 `summary`。任务结束后（成功或失败）调 `DELETE /v1/jobs/{id}`；重试时重新提交一个新任务，不用 Brew 的 `/retry`。
- 没有可总结的文字（录音没人说话；笔记没有正文、图上也没字）时跳过摘要，「摘要」一步照样完成，`summary` 为 `null`。
- 没配 `HOME_BREW_BASE_URL` / `HOME_BREW_TOKEN` 时「摘要」一步直接通过，不生成摘要（兼容还没接上 Brew 的部署）。

失败时「摘要」一步记 `failed`，转写结果保留，`/retry` 只重做摘要。`error_code` 透传 Brew 的结果：

| `error_code` | 说明 | `retryable` |
|---|---|---|
| `BREW_UNREACHABLE` | 连不上 Brew（网络、Windows 关机、超时） | 是 |
| `MODEL_UNREACHABLE` / `MODEL_UNAUTHORIZED` / `MODEL_UPSTREAM_ERROR` / `MODEL_BAD_RESPONSE` | Brew 调模型失败 | 是 |
| `AUTH_REQUIRED` / `AUTH_INVALID_TOKEN` | `HOME_BREW_TOKEN` 不对 | 否 |
| `INVALID_REQUEST` 等其他 Brew 错误码 | 按 Brew 任务的 `retryable`；HTTP 5xx 可重试 | 看情况 |
| `BREW_HTTP_<状态码>` | Brew 返回了不带 `error_code` 的错误 | 5xx 是 |
| `BREW_BAD_RESULT` | Brew 的结果里没有认得的 `type` 或 `markdown` | 是 |

`retryable` 只是提示；`/retry` 对任何失败的步骤都能用（退回 Beer 的两个错误码除外，见上文）。

通知交给发信服务（本仓库的 `cloud/reminder/`，#83）：配置了 `HOME_NOTIFY_URL` 和 `HOME_NOTIFY_TOKEN`（见 `deploy/home-service.env.example`）时，摘要完成后调 `POST /notifications { subject, markdown, ref }`，`ref` 是记录 id。标题是「录音已转写：<文件名>」「视频已转写：<视频标题>」或「小红书笔记已整理：<笔记标题>」（小红书图文、混合笔记，#65）。Markdown 开头是一个信息列表，发信服务把它排成信息小表，后面接摘要正文：

```markdown
- 类型：视频
- 来源：小红书
- 链接：https://…
- 完成时间：2026 年 11 月 28 日（周六）14:32

<摘要 Markdown>
```

「类型」决定邮件的颜色（视频红、录音蓝、图文绿），所以录音写成「录音 · 会议」这样，视频和图文笔记就是摘要类型「视频」「图文」。录音没有来源和链接，这两行不写。

发信服务回 2xx（`sent` 或 `pending`，`pending` 由它自己重试）就算发出，`mail_error` 清空；连不上、超时（30 秒）、非 2xx 时把中文原因记进录音视图的 `mail_error`，不排队、不重试，摘要一步照常算完成。不去重。没配发信服务时跳过并记日志。`POST /recordings/{id}/resummarize` 只重做摘要、不发通知。

> 2026-11-28 起 home 不再用 SMTP（#83）；旧的 `HOME_SMTP_*`、`HOME_MAIL_TO` 还留在 env 文件里时启动只记一条警告。

> 2026-11-26 起 home 不再调 opencode go；旧的 `HOME_OPENCODE_*`、`HOME_SUMMARY_MODEL` 没用了，还留在 env 文件里时启动只记一条警告。模型和 key 改在 Brew 上配置（`BREW_OPENCODE_API_KEY`、`BREW_SUMMARY_MODEL`）。

SQLite 老库启动时自动用 `ALTER TABLE` 补 `summary_type`、`mail_error` 两列，已有录音不丢。


## 开发

```bash
cd home
uv sync
uv run pytest
```

测试只走 HTTP 接口；Windows 上的 BeeBox 用 `tests/fake_beebox.py` 里的 `/v1` 假服务（模拟未就绪、排队、转写中、完成、可重试 / 不可重试的失败、取消、任务被清理、连不上、B 站登录失效），Brew 用 `tests/fake_brew.py` 里的 `/v1` 假服务（排队、完成、`MODEL_*` 失败、取消、鉴权失败），连不上用 httpx `MockTransport`；Brew 客户端本身的单元测试在 `tests/test_brew.py`。发信服务用 `tests/fake_mail.py` 里挂在 httpx `MockTransport` 上的假 `/notifications`（`sent`、`pending`、连不上、超时、401 / 403 / 5xx；不用真实密钥，也不发真邮件）。原件路径指向临时目录。

## 部署到 Mac mini

1. 装 uv：`brew install uv`。
2. 放代码并安装依赖：
   ```bash
   git clone <仓库> /Users/you/home-service
   cd /Users/you/home-service/home
   uv sync --frozen --no-dev
   mkdir -p /Users/you/home-service/data
   ```
3. 配置：
   ```bash
   sudo mkdir -p /usr/local/etc /usr/local/var/log
   sudo cp deploy/home-service.env.example /usr/local/etc/home-service.env
   sudo chown you /usr/local/etc/home-service.env /usr/local/var/log
   chmod 600 /usr/local/etc/home-service.env
   ```
   填写访问密钥、本地暂存目录、NAS 的 WebDAV 地址与账号（`HOME_WEBDAV_*`）、BeeBox 基址 `HOME_BEEBOX_BASE_URL` 和 `HOME_BEEBOX_TOKEN`（与 Windows 上的 `BEEBOX_API_TOKEN` 一致）。基址只有一种写法：`http://<Windows 的局域网或 Tailscale IP>:17494`，不带路径（请求都以 `/v1` 开头；端到端预演时用开发实例的 17495）。旧的 `HOME_ASR_BASE_URL` / `HOME_ASR_TOKEN` 还在时服务拒绝启动并提示改名。摘要要填 Brew 基址 `HOME_BREW_BASE_URL`（`http://<Windows 的局域网或 Tailscale IP>:17498`，同样不带路径）和 `HOME_BREW_TOKEN`（与 Windows 上 Brew 的 `BREW_API_TOKEN` 一致）；两项要么都填，要么都留空（不生成摘要），只填一项时服务拒绝启动。通知要填发信服务的地址 `HOME_NOTIFY_URL`（如 `https://remind.example.com`）和 `HOME_NOTIFY_TOKEN`（与发信服务上的 `HOME_NOTIFY_TOKEN` 一致）；同样要么都填，要么都留空（不发通知），只填一项时服务拒绝启动。LaunchDaemon 读不到登录用户的钥匙串，所以密钥放在这个只有本人可读的文件里。
4. 安装 LaunchDaemon：把 `deploy/com.example.home-service.plist` 里的 `100.x.y.z` 换成 Mac mini 的 Tailscale IP（`tailscale ip -4`），路径按实际改，然后：
   ```bash
   sudo cp deploy/com.example.home-service.plist /Library/LaunchDaemons/
   sudo chown root:wheel /Library/LaunchDaemons/com.example.home-service.plist
   sudo chmod 644 /Library/LaunchDaemons/com.example.home-service.plist
   sudo launchctl bootstrap system /Library/LaunchDaemons/com.example.home-service.plist
   ```
5. 验证：`curl -H "Authorization: Bearer <密钥>" http://<Tailscale IP>:8787/health`。

常用命令：
- 重启：`sudo launchctl kickstart -k system/com.example.home-service`
- 查看：`sudo launchctl print system/com.example.home-service`
- 卸载：`sudo launchctl bootout system/com.example.home-service`
- 日志：`/usr/local/var/log/home-service.{log,err}`
- 更新代码后：`git pull && uv sync --frozen --no-dev`，再重启。

## 部署风险（未实测）

- 服务只绑 Tailscale IP。开机时 Tailscale 可能比服务晚起来，绑定会失败，靠 `KeepAlive` 每 10 秒重试。Mac App Store 版 Tailscale 要用户登录后才连网；不登录也要能用的话，需要换成独立版 `tailscaled`。
- 原件走 WebDAV，不再受「SMB 挂载要等用户登录」影响；但家里的 NAS 若关机或重启，上传仍会返回 `503 ORIGINALS_UNAVAILABLE`、`/health` 里 `nas.online` 为 `false`。LaunchDaemon 是系统级、比登录更早起来，WebDAV 只要网络通就能用。
- Windows 端要先部署 BeeBox 并设置 `BEEBOX_API_TOKEN`（部署见 [HUA1255/beebox](https://github.com/HUA1255/beebox) 的 README）。Brew 也在 Windows 上（端口 17498，部署见 [HUA1255/brew](https://github.com/HUA1255/brew) 的 README，即将开源）；Mac mini 能否连到 17498 要先测一次 `/v1/health`。

- 本机 shell 带 Clash 代理变量时，`NO_PROXY` 里的 `[::1]` 会让 httpx 建 URL 抛 `InvalidURL`，服务起不来（2026-11-07 实测）。launchd 环境没有这些变量，不受影响；手动调试时先清掉 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NO_PROXY` 再起。
