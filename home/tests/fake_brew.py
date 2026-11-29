"""假的 Brew（`/v1` 接口的子集），供 Brew 客户端和摘要测试使用。契约以 brew 仓库的 openapi.json 为准。

测试通过属性控制场景：
- script：每个新任务在 GET /v1/jobs/{id} 时依次返回的公开状态（最后一个保持不变）
- fail_code / fail_retryable：任务失败时的 error_code 与 retryable
- reply_type / reply_markdown：摘要结果；reply_type 为 None 时用请求里的 type，没有就是「会议」
- model_reachable：/v1/health 里文本模型是否可达
- submitted：每次提交收到的请求体（按顺序）
- requests：(方法, 路径) 列表；deleted：被删掉的任务 id
- resolve_replies：POST /v1/resolve 依次返回的结果（用到最后一个保持不变）；resolve_reply(...) 拼一份
- resolve_error：(HTTP 状态码, error_code)，设了就让 resolve 返回这个错误
- resolved：每次 resolve 收到的 url（按顺序）
- kind_scripts：{任务 kind: [状态序列, ...]}，这种任务每新建一个就取走一份（取完了用 script）；
  kind_fail_codes：{任务 kind: error_code}，这种任务失败时的错误码（没有就用 fail_code）
- collect_reply：collect 任务的结果（#65，以 brew/collect.py 的 collect_note 为准）；collect_result(...) 拼一份。
  结果里 files 的 id、download_url 按任务改写；文件内容是 file_bytes(filename)
- read_images_material：read_images 任务结果里的 material
- collect_gone：为 True 时提交 read_images 一律报 JOB_NOT_FOUND（collect 任务过了保留期）
"""

import uuid
from datetime import datetime, timezone

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response

TOKEN = "brew-test-token"
SUMMARY = "## 结论\n\n录音分页开始做了。"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _error(status: int, detail: str, code: str, stage: str) -> JSONResponse:
    return JSONResponse({"detail": detail, "error_code": code, "stage": stage}, status_code=status)


NOTE_URL = "https://www.xiaohongshu.com/explore/68a1b2c3d4e5f60718293a4b?xsec_token=abc"


def resolve_reply(kind: str = "video", video_url: str | None = "https://sns-video.example/v1.mp4", **extra) -> dict:
    """一份 /v1/resolve 结果（字段以 brew 的 ResolveResponse 为准）。"""
    return {"platform": "xiaohongshu", "kind": kind, "canonical_url": NOTE_URL, "title": "周末散步",
            "author": "小林", "published_at": "2025-11-24T16:00:00+00:00", "tags": ["散步"],
            "counts": {"liked": 1, "collected": 2, "commented": 3, "shared": 4},
            "video_url": video_url if kind != "image" else None} | extra


DESC = "周末去江边散步。#散步[话题]#"
MATERIAL = "## 图 1\n文字：江边的风\n内容：江边步道\n\n## 图 2\n文字：（无）\n内容：日落"


def file_bytes(filename: str) -> bytes:
    return f"bytes-of-{filename}".encode()


def collect_result(kind: str = "image", files: tuple[tuple[str, str], ...] | None = None, **extra) -> dict:
    """一份 collect 结果。files 是 (filename, content_type)；默认两张图加一段实况视频。"""
    if files is None:
        files = (("01.jpg", "image/jpeg"), ("02.webp", "image/webp"), ("02-live.mp4", "video/mp4"))
    return {"note_id": "68a1b2c3d4e5f60718293a4b", "canonical_url": NOTE_URL, "kind": kind,
            "title": "周末散步", "desc": DESC, "author": "小林", "author_id": "u123",
            "published_at": "2025-11-24T16:00:00+00:00", "tags": ["散步", "城市"],
            "counts": {"liked": 1200, "collected": 34, "commented": 5, "shared": 3},
            "video_url": "https://sns-video.example/v1.mp4" if kind == "mixed" else None,
            "files": [{"id": f"file-{i}", "filename": name, "content_type": ctype, "size_bytes": 10,
                       "sha256": "0" * 64, "created_at": _now(), "download_url": ""}
                      for i, (name, ctype) in enumerate(files)]} | extra


class FakeBrew:
    def __init__(self):
        self.script = ["queued", "running", "succeeded"]
        self.fail_code = "MODEL_UPSTREAM_ERROR"
        self.fail_retryable = True
        self.reply_type: str | None = None
        self.reply_markdown = SUMMARY
        self.model_reachable = True
        self.submitted: list[dict] = []
        self.jobs: dict[str, dict] = {}
        self.deleted: list[str] = []
        self.requests: list[tuple[str, str]] = []
        self.headers: list[dict] = []
        self.resolve_replies: list[dict] = [resolve_reply()]
        self.resolve_error: tuple[int, str] | None = None
        self.resolved: list[str] = []
        self.kind_scripts: dict[str, list[list[str]]] = {}
        self.kind_fail_codes: dict[str, str] = {}
        self.collect_reply = collect_result()
        self.read_images_material = MATERIAL
        self.collect_gone = False
        self.app = self._build()

    def submitted_of(self, kind: str) -> list[dict]:
        return [p for p in self.submitted if p.get("kind") == kind]

    def count(self, method: str, path: str) -> int:
        return sum(1 for m, p in self.requests if m == method and p.startswith(path))

    def _status(self, job: dict) -> str:
        return job["seq"][min(job["step"], len(job["seq"]) - 1)]

    def _view(self, job: dict) -> dict:
        status = self._status(job)
        failed = status == "failed"
        return {
            "id": job["id"], "kind": job["payload"]["kind"], "status": status,
            "stage": {"queued": "queued", "running": "summarize"}.get(status, status),
            "progress": 1.0 if status == "succeeded" else 0.0,
            "error": "upstream exploded" if failed else None,
            "error_code": self.kind_fail_codes.get(job["payload"]["kind"], self.fail_code) if failed else None,
            "retryable": self.fail_retryable if failed else False,
            "created_at": job["created_at"], "updated_at": _now(), "completed_at": None,
        }

    def _build(self) -> FastAPI:
        app = FastAPI()
        fake = self

        @app.middleware("http")
        async def auth(request: Request, call_next):
            fake.requests.append((request.method, request.url.path))
            fake.headers.append(dict(request.headers))
            if request.headers.get("authorization") != f"Bearer {TOKEN}":
                return _error(401, "The supplied Bearer token is invalid", "AUTH_INVALID_TOKEN", "auth")
            return await call_next(request)

        @app.get("/v1/health")
        def health():
            return {"online": True, "ready": True, "version": "1.0.0", "commit": "abc1234",
                    "model": {"text": {"model": "deepseek-v4.1-flash", "reachable": fake.model_reachable},
                              "vision": {"model": "qwen-vl-max", "configured": True}},
                    "queue": {"length": 0, "current_job_id": None},
                    "xiaohongshu": {"cookie_source": "guest"}}

        @app.post("/v1/resolve")
        async def resolve(payload: dict):
            fake.resolved.append(payload.get("url"))
            if fake.resolve_error is not None:
                status, code = fake.resolve_error
                return _error(status, "resolve failed", code, "resolve")
            n = len(fake.resolved) - 1
            return fake.resolve_replies[min(n, len(fake.resolve_replies) - 1)]

        @app.post("/v1/jobs", status_code=201)
        async def create(payload: dict):
            kind = payload.get("kind")
            if kind == "summary":
                materials = payload.get("materials") or []
                if not materials or any(not m.get("content") for m in materials):
                    return _error(422, "materials 至少一份且不能为空", "INVALID_REQUEST", "validation")
            elif kind == "collect":
                if not payload.get("url"):
                    return _error(422, "url 必填", "INVALID_REQUEST", "validation")
            elif kind == "read_images":
                source = fake.jobs.get(payload.get("source_job_id") or "")
                if source is None or fake.collect_gone:
                    return _error(404, "任务不存在", "JOB_NOT_FOUND", "job")
                if source["payload"]["kind"] != "collect" or fake._status(source) != "succeeded":
                    return _error(422, "来源任务尚未成功完成", "INVALID_REQUEST", "validation")
                if not any(f["content_type"].startswith("image/") for f in source["files"]):
                    return _error(422, "来源任务没有可读的图片", "INVALID_REQUEST", "validation")
            else:
                return _error(400, "unsupported kind", "UNSUPPORTED_KIND", "validation")
            scripts = fake.kind_scripts.get(kind) or []
            seq = scripts.pop(0) if scripts else list(fake.script)
            job = {"id": uuid.uuid4().hex, "payload": payload, "seq": seq, "step": 0,
                   "created_at": _now(), "files": []}
            if kind == "collect":
                job["files"] = [f | {"id": f"{job['id']}-{f['id']}",
                                     "download_url": f"/v1/jobs/{job['id']}/files/{job['id']}-{f['id']}/content"}
                                for f in fake.collect_reply["files"]]
            fake.jobs[job["id"]] = job
            fake.submitted.append(payload)
            return fake._view(job)

        @app.get("/v1/jobs/{job_id}")
        def get_job(job_id: str):
            job = fake.jobs.get(job_id)
            if job is None:
                return _error(404, f"Job {job_id} not found", "JOB_NOT_FOUND", "jobs")
            view = fake._view(job)
            job["step"] += 1
            return view

        @app.get("/v1/jobs/{job_id}/result")
        def result(job_id: str):
            job = fake.jobs.get(job_id)
            if job is None:
                return _error(404, f"Job {job_id} not found", "JOB_NOT_FOUND", "result")
            if fake._status(job) != "succeeded":
                return _error(409, "job has not succeeded", "JOB_NOT_SUCCEEDED", "result")
            kind = job["payload"]["kind"]
            if kind == "collect":
                body = fake.collect_reply | {"files": job["files"]}
            elif kind == "read_images":
                source = fake.jobs.get(job["payload"]["source_job_id"]) or {"files": []}
                images = [f for f in source["files"] if f["content_type"].startswith("image/")]
                body = {"source_job_id": job["payload"]["source_job_id"],
                        "images": [{"file_id": f["id"], "filename": f["filename"], "text": "", "description": ""}
                                   for f in images],
                        "material": fake.read_images_material}
            else:
                body = {"type": fake.reply_type or job["payload"].get("type") or "会议",
                        "markdown": fake.reply_markdown}
            return {"job_id": job_id, "status": "succeeded", "kind": kind, "result": body}

        @app.get("/v1/jobs/{job_id}/files/{file_id}/content")
        def file_content(job_id: str, file_id: str):
            job = fake.jobs.get(job_id)
            if job is None:
                return _error(404, "任务不存在", "JOB_NOT_FOUND", "file")
            record = next((f for f in job["files"] if f["id"] == file_id), None)
            if record is None:
                return _error(404, "文件不存在", "FILE_NOT_FOUND", "file")
            return Response(file_bytes(record["filename"]), media_type=record["content_type"])

        @app.delete("/v1/jobs/{job_id}", status_code=204)
        def delete(job_id: str):
            if fake.jobs.pop(job_id, None) is None:
                return _error(404, f"Job {job_id} not found", "JOB_NOT_FOUND", "delete")
            fake.deleted.append(job_id)
            return Response(status_code=204)

        return app
