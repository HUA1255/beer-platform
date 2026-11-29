"""假的发信服务（本仓库 `cloud/reminder/`）：只实现 home 用到的 POST /notifications。

用 httpx MockTransport 挂进 create_app(notify_transport=...)。记下收到的请求体和请求头，
回复由 status_code / reply_status 控制；connect_error、timeout 为真时模拟连不上、超时。
"""

import json

import httpx

URL = "https://remind.example.test"
TOKEN = "notify-test-token"


class FakeMail:
    def __init__(self):
        self.sent: list[dict] = []
        self.headers: list[dict] = []
        self.paths: list[str] = []
        self.reply_status = "sent"   # 2xx 时回的通知状态：sent / pending
        self.status_code = 201
        self.connect_error = False
        self.timeout = False
        self.transport = httpx.MockTransport(self._handle)

    def _handle(self, request: httpx.Request) -> httpx.Response:
        if self.connect_error:
            raise httpx.ConnectError("connection refused")
        if self.timeout:
            raise httpx.ReadTimeout("timed out")
        self.paths.append(f"{request.method} {request.url.path}")
        self.headers.append(dict(request.headers))
        body = json.loads(request.content)
        self.sent.append(body)
        if self.status_code >= 300:
            code = {401: "unauthorized", 403: "forbidden"}.get(self.status_code, "internal")
            return httpx.Response(self.status_code, json={"error": {"code": code, "message": f"假的错误 {code}"}})
        return httpx.Response(self.status_code, json={"id": f"n{len(self.sent)}", "status": self.reply_status,
                                                      "subject": body["subject"], "ref": body.get("ref")})

    def info(self, index: int = 0) -> dict:
        """通知 Markdown 开头的「键：值」信息列表。"""
        rows = {}
        for line in self.sent[index]["markdown"].split("\n"):
            if not line.startswith("- "):
                break
            key, _, value = line[2:].partition("：")
            rows[key] = value
        return rows

    def body(self, index: int = 0) -> str:
        """信息列表后面的正文。"""
        return self.sent[index]["markdown"].split("\n\n", 1)[1]
