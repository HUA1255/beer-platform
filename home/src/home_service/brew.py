"""Windows 上内容节点 Brew 的 HTTP 客户端，只调用 `/v1` 接口（#70）。

契约见 HUA1255/brew 的 openapi.json 与 README。任务接口和 BeeBox 一样（beebox ADR-0009）：
五种公开状态 queued / running / succeeded / failed / cancelled，细节在 stage、progress、
error_code、retryable；错误统一是 {detail, error_code, stage}。和 BeeBox 不同的是，
Brew 的 `/v1/health` 也要 Bearer。

home 不调 LLM（系统级决策：网关只编排）：摘要（kind="summary"）交给 Brew，
#64、#65 的 resolve、collect、read_images 也复用这个客户端。
"""

import asyncio

import httpx

from .beebox import CANCELLED, FAILED, SUCCEEDED, check_base_url

# Brew 错误码 → 中文提示（以 Brew 的 openapi.json / README 为准）
ERROR_HINTS = {
    "BREW_UNREACHABLE": "连不上 Windows 上的 Brew，稍后重试",
    "AUTH_REQUIRED": "Brew 要求 token，检查 HOME_BREW_TOKEN",
    "AUTH_INVALID_TOKEN": "Brew 拒绝了 token，检查 HOME_BREW_TOKEN 是否和 BREW_API_TOKEN 一致",
    "INVALID_REQUEST": "Brew 认为请求格式不对",
    "UNSUPPORTED_KIND": "Brew 不支持这种任务",
    "JOB_NOT_FOUND": "Brew 上找不到这个任务",
    "MODEL_UNREACHABLE": "Brew 连不上模型接口，稍后重试",
    "MODEL_UNAUTHORIZED": "模型接口不认 Brew 的 API key，到 Brew 上检查 BREW_OPENCODE_API_KEY",
    "MODEL_UPSTREAM_ERROR": "模型接口出错，没有生成摘要，稍后重试",
    "MODEL_BAD_RESPONSE": "模型返回的内容看不懂，没有生成摘要，稍后重试",
    "MODEL_NOT_FOUND": "Brew 上配置的模型不存在",
    # POST /v1/resolve（#64）：解析小红书链接
    "INVALID_URL": "不是合法的小红书链接",
    "UNSUPPORTED_URL": "只支持单条小红书笔记的链接（主页、合集、搜索不行）",
    "DOWNLOAD_NETWORK_ERROR": "Brew 打开小红书页面时网络出错，稍后重试",
    "DOWNLOAD_TIMEOUT": "Brew 打开小红书页面超时，稍后重试",
    "VIDEO_LOGIN_REQUIRED": "需要登录：小红书拦下了 Brew 的请求（登录页或安全验证），稍后重试，或到 Brew 上配置 cookie",
    "FILE_NOT_FOUND": "Brew 上找不到这个文件（可能已过保留期）",
    "TASK_FAILED": "Brew 任务失败",
    "TASK_CANCELLED": "Brew 任务被取消",
    "INTERNAL_ERROR": "Brew 内部出错",
}


def hint(code: str | None, detail: str | None = None) -> str:
    text = ERROR_HINTS.get(code or "", "Brew 出错")
    return f"{text}（{code}：{detail}）" if detail else f"{text}（{code}）"


def is_retryable(code: str, status: int | None = None) -> bool:
    """模型错误、连不上和 5xx 可以重试；其他（鉴权、请求格式）要先改配置或代码。"""
    return code.startswith("MODEL_") or code == "BREW_UNREACHABLE" or (status is not None and status >= 500)


class BrewError(Exception):
    def __init__(self, code: str, message: str, retryable: bool = True):
        super().__init__(message)
        self.code, self.message, self.retryable = code, message, retryable


class BrewClient:
    def __init__(self, base_url: str, token: str, poll_interval: float = 2.0,
                 transport: httpx.AsyncBaseTransport | None = None):
        self.poll_interval = poll_interval
        # Brew 只在局域网 / Tailscale 上，直连不走代理（trust_env=False）：Mac mini 开着 Clash 的系统代理，
        # httpx 会读系统代理却不认它的例外列表，Brew 连不上时就变成代理回的 502（2026-11-26 实测）。
        self._http = httpx.AsyncClient(
            base_url=check_base_url(base_url, "HOME_BREW_BASE_URL"),
            headers={"Authorization": f"Bearer {token}"},
            transport=transport, timeout=httpx.Timeout(10.0, read=60.0), trust_env=False,
        )

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        try:
            r = await self._http.request(method, path, **kwargs)
        except httpx.TransportError as e:
            raise BrewError("BREW_UNREACHABLE", hint("BREW_UNREACHABLE", str(e) or type(e).__name__)) from e
        if r.status_code < 400:
            return r
        try:
            body = r.json()
        except ValueError:
            body = {}
        body = body if isinstance(body, dict) else {}
        code = body.get("error_code") or f"BREW_HTTP_{r.status_code}"
        detail = body.get("detail")
        if not isinstance(detail, str):
            detail = r.text[:200]
        raise BrewError(code, hint(code, detail), retryable=is_retryable(code, r.status_code))

    async def health(self) -> dict | None:
        """GET /v1/health（要 Bearer）；连不上或返回异常时为 None。

        Brew 会探测文本模型（最长 10 秒，结果缓存 30 秒），所以读超时比 BeeBox 的长一些；
        连接超时仍是 3 秒，Windows 关机时 /health 不会卡太久。
        """
        try:
            r = await self._http.get("/v1/health", timeout=httpx.Timeout(12.0, connect=3.0))
        except httpx.TransportError:
            return None
        if r.status_code != 200:
            return None
        try:
            body = r.json()
        except ValueError:
            return None
        return body if isinstance(body, dict) else None

    async def resolve(self, url: str) -> dict:
        """POST /v1/resolve（同步，#64）：解析一个小红书链接，返回 platform、kind、canonical_url、
        title、author、video_url 等。错误码见 Brew README「解析小红书链接」：页面网络错误、超时和
        VIDEO_LOGIN_REQUIRED 是 502 / 504，可以重试；INVALID_URL / UNSUPPORTED_URL 是 400，不可重试。
        """
        return (await self._request("POST", "/v1/resolve", json={"url": url},
                                    timeout=httpx.Timeout(10.0, read=90.0))).json()

    async def submit(self, payload: dict) -> dict:
        """POST /v1/jobs，返回任务对象（201）。"""
        return (await self._request("POST", "/v1/jobs", json=payload)).json()

    async def get_job(self, job_id: str) -> dict:
        return (await self._request("GET", f"/v1/jobs/{job_id}")).json()

    async def result(self, job_id: str) -> dict:
        """GET /v1/jobs/{id}/result，返回包装里的 result 对象。"""
        return (await self._request("GET", f"/v1/jobs/{job_id}/result")).json()["result"]

    async def file_content(self, job_id: str, file_id: str) -> httpx.Response:
        """GET /v1/jobs/{id}/files/{file_id}/content（#65）：collect 抓到的原图，原样返回响应。"""
        return await self._request("GET", f"/v1/jobs/{job_id}/files/{file_id}/content",
                                   timeout=httpx.Timeout(10.0, read=120.0))

    async def retry(self, job_id: str) -> dict:
        return (await self._request("POST", f"/v1/jobs/{job_id}/retry")).json()

    async def delete_job(self, job_id: str) -> None:
        await self._request("DELETE", f"/v1/jobs/{job_id}")

    async def wait(self, job_id: str) -> dict:
        """轮询到任务结束；失败或取消时抛 BrewError（错误码透传 Brew 的结果）。"""
        while True:
            job = await self.get_job(job_id)
            status = job.get("status")
            if status == FAILED:
                code = job.get("error_code") or "TASK_FAILED"
                raise BrewError(code, hint(code, job.get("error")),
                                retryable=bool(job.get("retryable")) or is_retryable(code))
            if status == CANCELLED:
                raise BrewError("TASK_CANCELLED", hint("TASK_CANCELLED"), retryable=True)
            if status == SUCCEEDED:
                return job
            await asyncio.sleep(self.poll_interval)

    async def run(self, payload: dict) -> dict:
        """提交 → 轮询 → 取结果，返回 result 对象。

        任务结束后（成功或失败）删掉 Brew 上的任务：home 自己记了结果和错误码，
        重试时重新提交一个新任务。删不掉就留给 Brew 自己清理。
        """
        job_id = (await self.submit(payload))["id"]
        try:
            await self.wait(job_id)
            return await self.result(job_id)
        finally:
            await self._drop(job_id)

    async def _drop(self, job_id: str) -> None:
        try:
            await self.delete_job(job_id)
        except BrewError:
            pass
