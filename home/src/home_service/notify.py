"""发通知：交给发信服务（本仓库 `cloud/reminder/`，#83；系统级决策：提醒和通知共用一个云端发信服务）。

POST {HOME_NOTIFY_URL}/notifications { subject, markdown, ref }，Bearer 是 HOME_NOTIFY_TOKEN。
发信服务回 2xx（status 为 sent 或 pending）就算发出：pending 由它自己重试，home 不排队、不重试、不去重。
连不上、超时、非 2xx 都抛 NotifyError，message 是中文说明，调用方记进 mail_error。
没配 URL 或 token 时 configured 为假，调用方跳过发通知。
"""

from datetime import datetime, timedelta, timezone

import httpx

TIMEOUT_SECONDS = 30.0
BEIJING = timezone(timedelta(hours=8))
WEEKDAYS = "一二三四五六日"


def beijing_time(moment: datetime) -> str:
    """「2026 年 11 月 28 日（周六）14:32」，跟发信服务的写法一致。"""
    t = moment.astimezone(BEIJING)
    return f"{t.year} 年 {t.month} 月 {t.day} 日（周{WEEKDAYS[t.weekday()]}）{t:%H:%M}"


def info_list(rows: list[tuple[str, str | None]]) -> str:
    """Markdown 开头的「- 键：值」信息列表，发信服务把它排成信息小表；值为空的项不写。"""
    return "\n".join(f"- {key}：{value}" for key, value in rows if value)


class NotifyError(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class Notifier:
    def __init__(self, base_url: str = "", token: str = "",
                 transport: httpx.AsyncBaseTransport | None = None):
        self.base_url, self.token, self.transport = base_url.rstrip("/"), token, transport

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.token)

    async def send(self, subject: str, markdown: str, ref: str | None = None) -> None:
        """发一条通知；发信服务回 2xx 就返回，否则抛 NotifyError。"""
        payload = {"subject": subject, "markdown": markdown}
        if ref:
            payload["ref"] = ref
        try:
            async with httpx.AsyncClient(transport=self.transport, timeout=TIMEOUT_SECONDS) as client:
                r = await client.post(f"{self.base_url}/notifications", json=payload,
                                      headers={"Authorization": f"Bearer {self.token}"})
        except httpx.TimeoutException as e:
            raise NotifyError(f"发信服务超时（{TIMEOUT_SECONDS:.0f} 秒）") from e
        except httpx.HTTPError as e:
            raise NotifyError(f"连不上发信服务：{e}") from e
        if not r.is_success:
            raise NotifyError(f"发信服务拒收（HTTP {r.status_code}）：{_reason(r)}")


def _reason(r: httpx.Response) -> str:
    """发信服务的错误体是 { error: { code, message } }，message 是中文；读不出来就用响应原文。"""
    try:
        error = r.json().get("error") or {}
        message = error.get("message") or error.get("code")
    except (ValueError, AttributeError):
        message = None
    return message or r.text[:200] or "没有说明"
