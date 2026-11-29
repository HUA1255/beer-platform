import asyncio
import json
import logging
import secrets
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
from fastapi import FastAPI, File, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response

from . import links
from .beebox import BeeBoxClient, BeeBoxError
from .brew import BrewClient, BrewError
from .config import Settings
from .login_watch import LoginWatch
from .notify import Notifier
from .originals import Originals, OriginalsError
from .pipeline import FINAL_CODES, Pipeline, StepFailed, Summarizer, image_files, no_summary
from .store import ALL_STEPS, PREFER_ASR, VIDEO_PREFERS, Store
from .summarizer import TYPES as SUMMARY_TYPES
from .summarizer import RecordingSummarizer, collected_of

# collect 结果里交给 Beer 的笔记字段（#65，以 brew/collect.py 的 collect_note 返回值为准）
NOTE_FIELDS = ("note_id", "canonical_url", "title", "desc", "author", "author_id", "published_at", "tags", "counts")

log = logging.getLogger(__name__)


def _error(status: int, code: str, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail, "error_code": code}, status_code=status)


def source_of(rec: dict) -> dict:
    return json.loads(rec["source_info"]) if rec["source_info"] else {}


def title_of(rec: dict) -> str:
    """列表和邮件里显示的名字：视频用 BeeBox 给的标题（转写完之前用原链接），录音用文件名。"""
    if rec["source_url"]:
        return (source_of(rec).get("title") or "").strip() or rec["source_url"]
    return rec["filename"]


def note_kind(rec: dict) -> str | None:
    """小红书图文笔记 image、混合笔记 mixed（#65，按 resolve 的结果）；其他记录为 None。"""
    try:
        kind = json.loads(rec["resolved"] or "{}").get("kind")
    except ValueError:
        return None
    return kind if kind in ("image", "mixed") else None


def kind_of(rec: dict) -> str:
    if note_kind(rec):
        return "note"
    return "video" if rec["source_url"] else "recording"


def view(rec: dict, originals: Originals | None = None) -> dict:
    """对外的录音视图：五步进度 + 汇总状态。视频链接任务也用这个视图，kind 为 video；
    小红书图文、混合笔记（#65）解析之后 kind 为 note。

    要先解析的链接（小红书，#64）多一步「解析」；解析之前只有「提交链接」「解析」两步，之后再补上。
    """
    steps = rec["steps"]
    video = bool(rec["source_url"])
    if "failed" in steps.values():
        status = "failed"
    elif steps.get("store") == "done":
        status = "stored"
    elif steps.get("summarize") == "done":
        status = "ready"  # 结果已就绪，等 Beer 取回
    else:
        status = "processing"
    # 原件在 NAS 上的路径（Beer 写进素材条目）；没配 WebDAV 时退回本地路径
    if video:
        original_path = None  # 视频的音频不存 NAS
    elif originals is not None and originals.uses_webdav:
        original_path = originals.remote_path(rec["id"], rec["filename"])
    else:
        original_path = rec["original_path"]
    names = dict(ALL_STEPS) | ({"upload": "提交链接"} if video else {})
    source = source_of(rec)
    platform = links.match(rec["source_url"]) if video else None
    return {
        "id": rec["id"],
        "kind": kind_of(rec),
        # 笔记类型（#65）：image（图文、实况图）/ mixed（混合）；其他记录为 None
        "note_kind": note_kind(rec),
        "filename": rec["filename"],
        "title": title_of(rec),
        "source_url": rec["source_url"],
        # 平台清单里的 key 和中文名（#64）；录音和清单以外的旧记录为 None
        "platform": platform.key if platform else None,
        "platform_name": platform.name if platform else None,
        # 视频的作者、时长、文字来源（platform_manual / platform_auto / asr）；转写完之前为 None
        "author": source.get("author") if video else None,
        "duration_ms": source.get("duration_ms"),
        "text_source": source.get("text_source"),
        # 视频提交时选的文字来源（asr / platform；旧记录和录音为 None）。和 text_source 对照，
        # 能看出「选了平台字幕但视频没有字幕、实际走了本地转录」
        "prefer": rec["prefer"],
        "original_path": original_path,
        "status": status,
        "steps": [{"key": k, "name": names[k], "status": steps[k]} for k in names if k in steps],
        "progress": rec["progress"],
        "error_code": rec["error_code"],
        "error": rec["error"],
        # BeeBox 任务的公开状态与阶段（queued / running / succeeded / failed / cancelled；stage 如 transcribe）
        "job_status": rec["asr_status"],
        "stage": rec["asr_stage"],
        # 最近一次失败能否在 BeeBox 上从断点重试；不能时 /retry 会重新提交一个新任务
        "retryable": None if rec["retryable"] is None else bool(rec["retryable"]),
        "summary": rec["summary"],
        "summary_type": rec["summary_type"],
        "mail_error": rec["mail_error"],
        "created_at": rec["created_at"],
        "updated_at": rec["updated_at"],
    }


def create_app(
    settings: Settings | None = None,
    beebox_transport: httpx.AsyncBaseTransport | None = None,
    brew_transport: httpx.AsyncBaseTransport | None = None,
    summarizer: Summarizer | None = None,
    originals: Originals | None = None,
    notify_transport: httpx.AsyncBaseTransport | None = None,
) -> FastAPI:
    settings = settings or Settings.from_env()
    store = Store(settings.db_path)
    beebox = BeeBoxClient(settings.beebox_base_url, settings.beebox_token, transport=beebox_transport)
    notifier = Notifier(settings.notify_url, settings.notify_token, transport=notify_transport)
    login_watch = LoginWatch(store, notifier, f"{settings.beebox_base_url}/console")
    originals = originals or Originals(
        settings.originals_dir, settings.webdav_url, settings.webdav_user,
        settings.webdav_password, settings.webdav_root,
    )
    # 摘要交给 Brew（#70）；没配 Brew 时退回 no_summary（摘要一步直接通过，兼容还没配 Brew 的部署）
    brew = None
    if settings.brew_base_url:
        brew = BrewClient(settings.brew_base_url, settings.brew_token,
                          poll_interval=min(settings.poll_interval, 2.0), transport=brew_transport)
    if summarizer is None:
        if brew is not None:
            summarizer = RecordingSummarizer(brew, notifier)
        else:
            log.warning("没有配置 HOME_BREW_BASE_URL / HOME_BREW_TOKEN，摘要一步直接通过")
            summarizer = no_summary
    async def fetch_audio(rec: dict) -> Path:
        """本地暂存没了就从 NAS 取回原件（重试、重新提交时用）。"""
        return await originals.fetch(rec["id"], rec["filename"])

    pipeline = Pipeline(store, beebox, settings.poll_interval, summarizer, fetch_audio=fetch_audio,
                        on_health=login_watch.observe, brew=brew)

    async def beebox_health() -> dict | None:
        body = await beebox.health()
        if body is not None:
            try:
                await login_watch.observe(body)
            except Exception:  # noqa: BLE001 - 提醒出错不影响健康检查
                log.exception("处理 B 站登录状态时出错")
        return body

    async def brew_health() -> dict | None:
        return await brew.health() if brew is not None else None

    async def watch_health() -> None:
        while True:
            await beebox_health()
            await asyncio.sleep(settings.health_interval)

    async def drop_job(rec: dict) -> None:
        """结果已入库（或失败记录被删）后删掉 BeeBox 上的任务和 Brew 上的 collect 任务（连同原图，#65）；
        删不掉就留给两边各自的保留期。"""
        if rec["brew_job_id"] and brew is not None:
            try:
                await brew.delete_job(rec["brew_job_id"])
            except BrewError as e:
                log.warning("删除 Brew 任务 %s 失败：%s", rec["brew_job_id"], e.message)
        if not rec["asr_task_id"]:
            return
        try:
            await beebox.delete_job(rec["asr_task_id"])
        except BeeBoxError as e:
            log.warning("删除 BeeBox 任务 %s 失败：%s", rec["asr_task_id"], e.message)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        pipeline.resume_unfinished()
        watcher = asyncio.create_task(watch_health()) if settings.health_interval > 0 else None
        yield
        if watcher is not None:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
        await pipeline.shutdown()
        await beebox.aclose()
        await originals.aclose()
        if brew is not None:
            await brew.aclose()
        store.close()

    app = FastAPI(title="家里服务", lifespan=lifespan)

    @app.middleware("http")
    async def require_key(request: Request, call_next):
        scheme, _, token = request.headers.get("authorization", "").partition(" ")
        if scheme.lower() != "bearer" or not secrets.compare_digest(token.encode(), settings.access_key.encode()):
            return _error(401, "UNAUTHORIZED", "缺少或错误的访问密钥")
        return await call_next(request)

    @app.get("/health")
    async def health():
        body, brew_body, nas_online = await asyncio.gather(beebox_health(), brew_health(), originals.healthy())
        windows = {"online": False} if body is None else {
            "online": bool(body.get("online")), "ready": bool(body.get("ready")),
            "version": body.get("version"), "bilibili_login": body.get("bilibili_login"),
        }
        if brew is None:
            brew_view = {"configured": False, "online": False}
        elif brew_body is None:
            brew_view = {"configured": True, "online": False}
        else:
            text_model = (brew_body.get("model") or {}).get("text") or {}
            brew_view = {
                "configured": True, "online": bool(brew_body.get("online")), "ready": bool(brew_body.get("ready")),
                "version": brew_body.get("version"), "model_reachable": text_model.get("reachable"),
            }
        return {
            "status": "ok",
            "machines": {
                "mac_mini": {"online": True},
                "windows": windows,
                "brew": brew_view,
                "nas": {"online": nas_online},
            },
        }

    @app.post("/recordings", status_code=201)
    async def upload(file: UploadFile = File(...)):
        rec_id = uuid.uuid4().hex
        filename = Path(file.filename or "recording").name

        async def chunks():
            while chunk := await file.read(1 << 20):
                yield chunk

        try:
            # 先落本地暂存，再推到 NAS；NAS 不可用就整条失败，和「断网不排队」一致
            target = await originals.save(rec_id, filename, chunks())
        except OriginalsError as e:
            return _error(503, "ORIGINALS_UNAVAILABLE", str(e))
        rec = store.create(rec_id, filename, target)
        pipeline.start(rec_id)
        return view(rec, originals)

    @app.get("/links/platforms")
    def link_platforms():
        """平台清单（#64）：链接规则的唯一出处，Beer 读它决定哪些链接交给 home。"""
        return links.public()

    @app.post("/links", status_code=201)
    @app.post("/videos", status_code=201)  # 旧入口（#34），保留为别名
    async def submit_link(payload: dict):
        """按链接提交（#34、#64）：只收平台清单里的链接，由 home 决定走哪条流程。

        B 站、YouTube、X、知乎 zvideo 直接交给 BeeBox；小红书先「解析」（Brew resolve）。
        默认本地转录，prefer=platform 时优先平台字幕（#67，只对 B 站、YouTube 有用）。
        后面和录音走同一条流水线，进度在 /recordings 里看。
        """
        url = payload.get("url")
        if not isinstance(url, str) or not url.strip():
            return _error(400, "INVALID_URL", "缺少链接 url")
        url = url.strip()
        platform = links.match(url)
        if platform is None:
            names = "、".join(p.name for p in links.PLATFORMS)
            return _error(400, "UNSUPPORTED_URL", f"这个链接不在平台清单里（支持 {names}，见 GET /links/platforms）")
        if platform.route == links.BREW and brew is None:
            return _error(503, "BREW_NOT_CONFIGURED",
                          f"没有配置 Brew（HOME_BREW_BASE_URL / HOME_BREW_TOKEN），不能处理{platform.name}链接")
        # 文字来源（#67）：默认 asr 本地转录；用户明确要平台字幕才是 platform
        prefer = payload.get("prefer")
        if prefer is None:
            prefer = PREFER_ASR
        if prefer not in VIDEO_PREFERS:
            return _error(400, "INVALID_PREFER", "prefer 只能是 asr 或 platform")
        rec_id = uuid.uuid4().hex
        rec = store.create(rec_id, url, "", source_url=url, prefer=prefer, resolve=platform.route == links.BREW)
        pipeline.start(rec_id)
        return view(rec, originals)

    @app.get("/recordings")
    def list_recordings(status: str | None = None):
        views = [view(r, originals) for r in store.all()]
        return {"recordings": [v for v in views if status is None or v["status"] == status]}

    @app.get("/recordings/{rec_id}")
    def get_recording(rec_id: str):
        rec = store.get(rec_id)
        return view(rec, originals) if rec else _error(404, "NOT_FOUND", "没有这条录音")

    @app.post("/recordings/{rec_id}/retry", status_code=202)
    async def retry(rec_id: str):
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        steps = rec["steps"]
        if "failed" not in steps.values():
            return _error(409, "NOT_FAILED", "这条录音没有失败的步骤")
        if pipeline.is_running(rec_id):
            # 混合笔记（#65）：一条分支失败了，另一条还在跑
            return _error(409, "STILL_RUNNING", "另一条分支还在跑，等它跑完再重试")
        if rec["error_code"] in FINAL_CODES:
            return _error(409, "NOT_RETRYABLE", "这个链接 home 处理不了，重试也不会成功；由 Beer 按普通链接处理")
        steps = {k: "pending" if v == "failed" else v for k, v in steps.items()}
        store.update(rec_id, steps=steps, error_code=None, error=None, retryable=None)
        pipeline.start(rec_id)
        return view(store.get(rec_id), originals)

    @app.delete("/recordings/{rec_id}", status_code=204)
    async def delete_recording(rec_id: str):
        """删除失败或已完成（ready / stored）的录音记录（#75）；还在处理的不删。
        NAS 上的原件不动，只清 Mac mini 上的本地暂存。"""
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        if view(rec)["status"] == "processing" or pipeline.is_running(rec_id):
            return _error(409, "STILL_RUNNING", "这条还在处理，等它完成或失败后再删")
        store.delete(rec_id)
        await originals.drop(rec_id)
        await drop_job(rec)
        return Response(status_code=204)

    @app.get("/recordings/{rec_id}/transcript")
    def transcript(rec_id: str):
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        if rec["steps"].get("summarize") != "done":
            return _error(409, "NOT_READY", "转写结果还没好")
        return {"id": rec_id, "filename": rec["filename"], "markdown": rec["transcript_md"],
                "srt": rec["transcript_srt"], "summary": rec["summary"],
                "summary_type": rec["summary_type"],
                # BeeBox 结果里的 source：text_source（asr / platform_manual / platform_auto）、标题、作者、时长、原链接
                "kind": kind_of(rec), "title": title_of(rec),
                "source_url": rec["source_url"],
                "source": json.loads(rec["source_info"]) if rec["source_info"] else None,
                # 小红书图文、混合笔记（#65）：正文和元数据、原图列表（取原图用 /recordings/{id}/files/{file_id}）、
                # 图上文字；其他记录为 None
                "note": note_of(rec), "image_text": rec["image_text"] if note_kind(rec) else None}

    def note_of(rec: dict) -> dict | None:
        collected = collected_of(rec)
        if not note_kind(rec) or not collected:
            return None
        files = [{k: f.get(k) for k in ("id", "filename", "content_type", "size_bytes")}
                 for f in image_files(collected)]
        return {"kind": note_kind(rec), **{k: collected.get(k) for k in NOTE_FIELDS}, "files": files}

    @app.get("/recordings/{rec_id}/files/{file_id}")
    async def note_file(rec_id: str, file_id: str):
        """小红书笔记的原图（#65）：转发 Brew collect 任务的文件。Beer 连不到 Brew，也不拿 Brew 的 token。"""
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        if not any(f["id"] == file_id for f in image_files(collected_of(rec))) or not rec["brew_job_id"]:
            return _error(404, "FILE_NOT_FOUND", "这条记录没有这张图")
        if brew is None:
            return _error(503, "BREW_NOT_CONFIGURED", "没有配置 Brew（HOME_BREW_BASE_URL / HOME_BREW_TOKEN）")
        try:
            r = await brew.file_content(rec["brew_job_id"], file_id)
        except BrewError as e:
            status = 404 if e.code in ("JOB_NOT_FOUND", "FILE_NOT_FOUND") else 502
            return _error(status, e.code, e.message)
        return Response(r.content, media_type=r.headers.get("content-type") or "application/octet-stream")

    @app.post("/recordings/{rec_id}/resummarize")
    async def resummarize(rec_id: str, payload: dict):
        """按指定类型重做摘要，覆盖原摘要；文字稿和 srt 一个字节都不动。"""
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        summary_type = payload.get("type")
        if summary_type not in SUMMARY_TYPES:
            return _error(400, "TYPE_INVALID", "type 只能是 " + " / ".join(SUMMARY_TYPES))
        if rec["steps"].get("summarize") != "done":
            return _error(409, "NOT_READY", "转写结果还没好")
        if summarizer is no_summary:
            return _error(503, "SUMMARY_UNAVAILABLE", "没有配置 HOME_BREW_BASE_URL / HOME_BREW_TOKEN，不能重新总结")
        try:
            fields = await summarizer(rec, type_=summary_type)
        except StepFailed as e:
            return _error(502, e.code, e.message)
        store.update(rec_id, **fields)
        return view(store.get(rec_id), originals)

    @app.post("/recordings/{rec_id}/stored")
    async def confirm_stored(rec_id: str):
        """Beer 把结果写进内容库后确认，五步进度的「入库」完成。"""
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        if rec["steps"].get("summarize") != "done":
            return _error(409, "NOT_READY", "转写结果还没好")
        store.set_step(rec_id, "store", "done")
        # 入库后原件只留在 NAS，本地暂存可以清掉（播放时再取回）
        await originals.drop(rec_id)
        await drop_job(rec)
        return view(store.get(rec_id), originals)

    @app.get("/recordings/{rec_id}/audio")
    async def download_original(rec_id: str):
        rec = store.get(rec_id)
        if not rec:
            return _error(404, "NOT_FOUND", "没有这条录音")
        if rec["source_url"]:
            return _error(404, "NO_AUDIO", "视频的音频不存 NAS，到原链接观看")
        try:
            path = await originals.fetch(rec_id, rec["filename"])
        except OriginalsError as e:
            return _error(503, "ORIGINALS_UNAVAILABLE", str(e))
        return FileResponse(path, filename=rec["filename"])

    return app
