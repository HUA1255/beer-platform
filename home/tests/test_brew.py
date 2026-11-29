"""Brew 客户端（brew.py）的单元测试：假的 Brew 走 httpx 的 ASGITransport / MockTransport。"""

import asyncio

import httpx
import pytest

from home_service.brew import BrewClient, BrewError

from .fake_brew import SUMMARY, TOKEN, FakeBrew

BASE = "http://windows-brew:17498"
PAYLOAD = {"kind": "summary", "materials": [{"kind": "transcript", "content": "说话人 1：大家好"}]}


def client_for(transport: httpx.AsyncBaseTransport, token: str = TOKEN) -> BrewClient:
    return BrewClient(BASE, token, poll_interval=0.0, transport=transport)


def run(coro_fn, transport, **kw):
    async def main():
        client = client_for(transport, **kw)
        try:
            return await coro_fn(client)
        finally:
            await client.aclose()

    return asyncio.run(main())


@pytest.fixture
def fake():
    return FakeBrew()


def asgi(fake: FakeBrew) -> httpx.ASGITransport:
    return httpx.ASGITransport(app=fake.app)


def raising(exc: Exception) -> httpx.MockTransport:
    def handle(request):
        raise exc

    return httpx.MockTransport(handle)


# ---- 提交、轮询、取结果 ----


def test_run_submits_polls_and_returns_result(fake):
    result = run(lambda c: c.run(PAYLOAD), asgi(fake))

    assert result == {"type": "会议", "markdown": SUMMARY}
    assert fake.submitted == [PAYLOAD]
    assert fake.count("POST", "/v1/jobs") == 1
    assert fake.count("GET", "/v1/jobs/") >= 3  # queued → running → succeeded，再取结果
    assert fake.count("GET", "/v1/health") == 0


def test_every_request_carries_bearer_token(fake):
    run(lambda c: c.run(PAYLOAD), asgi(fake))
    assert fake.headers and all(h["authorization"] == f"Bearer {TOKEN}" for h in fake.headers)


def test_finished_job_is_deleted_on_brew(fake):
    run(lambda c: c.run(PAYLOAD), asgi(fake))
    assert len(fake.deleted) == 1 and fake.jobs == {}


def test_client_ignores_proxy_settings(monkeypatch):
    """Brew 在局域网上，代理变量（以及 macOS 的系统代理）不能把请求带到代理那里去。"""
    monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:7897")
    monkeypatch.setenv("ALL_PROXY", "socks5://127.0.0.1:7897")
    client = BrewClient(BASE, TOKEN)
    try:
        assert client._http._trust_env is False
    finally:
        asyncio.run(client.aclose())


def test_base_url_with_path_is_rejected():
    with pytest.raises(ValueError, match="HOME_BREW_BASE_URL"):
        BrewClient("http://windows-brew:17498/v1", TOKEN)


# ---- 失败与错误码映射 ----


@pytest.mark.parametrize("code", ["MODEL_UNREACHABLE", "MODEL_UNAUTHORIZED", "MODEL_UPSTREAM_ERROR",
                                  "MODEL_BAD_RESPONSE"])
def test_failed_job_passes_model_error_code_through_as_retryable(fake, code):
    fake.script = ["queued", "running", "failed"]
    fake.fail_code = code

    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), asgi(fake))

    assert e.value.code == code
    assert e.value.retryable is True
    assert code in e.value.message
    assert len(fake.deleted) == 1  # 失败的任务也删掉，重试时重新提交


def test_model_error_is_retryable_even_if_brew_says_otherwise(fake):
    fake.script = ["failed"]
    fake.fail_code, fake.fail_retryable = "MODEL_UPSTREAM_ERROR", False

    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), asgi(fake))

    assert e.value.retryable is True


def test_failed_job_uses_brew_retryable_for_other_codes(fake):
    fake.script = ["failed"]
    fake.fail_code, fake.fail_retryable = "INTERNAL_ERROR", False

    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), asgi(fake))

    assert (e.value.code, e.value.retryable) == ("INTERNAL_ERROR", False)


def test_cancelled_job_is_task_cancelled(fake):
    fake.script = ["queued", "cancelled"]

    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), asgi(fake))

    assert (e.value.code, e.value.retryable) == ("TASK_CANCELLED", True)


def test_unreachable_brew_is_retryable():
    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), raising(httpx.ConnectError("connection refused")))

    assert (e.value.code, e.value.retryable) == ("BREW_UNREACHABLE", True)
    assert "连不上" in e.value.message


def test_timeout_is_unreachable():
    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), raising(httpx.ReadTimeout("timed out")))

    assert e.value.code == "BREW_UNREACHABLE"


def test_wrong_token_maps_error_code_and_is_not_retryable(fake):
    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(PAYLOAD), asgi(fake), token="wrong")

    assert (e.value.code, e.value.retryable) == ("AUTH_INVALID_TOKEN", False)
    assert "HOME_BREW_TOKEN" in e.value.message
    assert fake.submitted == []


def test_validation_error_is_not_retryable(fake):
    bad = {"kind": "summary", "materials": []}
    with pytest.raises(BrewError) as e:
        run(lambda c: c.run(bad), asgi(fake))

    assert (e.value.code, e.value.retryable) == ("INVALID_REQUEST", False)


def test_http_error_without_brew_body_gets_generic_code():
    transport = httpx.MockTransport(lambda request: httpx.Response(503, text="bad gateway"))

    with pytest.raises(BrewError) as e:
        run(lambda c: c.submit(PAYLOAD), transport)

    assert (e.value.code, e.value.retryable) == ("BREW_HTTP_503", True)


# ---- 配置 ----


def base_env(monkeypatch, tmp_path, **extra):
    env = {"HOME_ACCESS_KEY": "k", "HOME_ORIGINALS_DIR": str(tmp_path), "HOME_DB_PATH": str(tmp_path / "d"),
           "HOME_BEEBOX_BASE_URL": "http://win:17494", "HOME_BEEBOX_TOKEN": "t"} | extra
    for name in ("HOME_BREW_BASE_URL", "HOME_BREW_TOKEN", "HOME_OPENCODE_API_KEY", "HOME_OPENCODE_BASE",
                 "HOME_SUMMARY_MODEL", "HOME_NOTIFY_URL", "HOME_NOTIFY_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    for name, value in env.items():
        monkeypatch.setenv(name, value)


def test_brew_env_names_are_read(monkeypatch, tmp_path):
    from home_service.config import Settings

    base_env(monkeypatch, tmp_path, HOME_BREW_BASE_URL="http://win:17498/", HOME_BREW_TOKEN="bt")
    s = Settings.from_env()
    assert (s.brew_base_url, s.brew_token) == ("http://win:17498", "bt")


def test_brew_is_optional(monkeypatch, tmp_path):
    from home_service.config import Settings

    base_env(monkeypatch, tmp_path)
    s = Settings.from_env()
    assert (s.brew_base_url, s.brew_token) == ("", "")


@pytest.mark.parametrize("extra", [{"HOME_BREW_BASE_URL": "http://win:17498"}, {"HOME_BREW_TOKEN": "bt"}])
def test_half_configured_brew_is_rejected(monkeypatch, tmp_path, extra):
    from home_service.config import Settings

    base_env(monkeypatch, tmp_path, **extra)
    with pytest.raises(RuntimeError, match="HOME_BREW_BASE_URL 和 HOME_BREW_TOKEN"):
        Settings.from_env()


def test_brew_base_url_with_path_is_rejected_at_startup(monkeypatch, tmp_path):
    from home_service.config import Settings

    base_env(monkeypatch, tmp_path, HOME_BREW_BASE_URL="http://win:17498/v1", HOME_BREW_TOKEN="bt")
    with pytest.raises(ValueError, match="HOME_BREW_BASE_URL"):
        Settings.from_env()


def test_old_opencode_env_only_warns(monkeypatch, tmp_path, caplog):
    from home_service.config import Settings

    base_env(monkeypatch, tmp_path, HOME_OPENCODE_API_KEY="old-key")
    Settings.from_env()
    assert "HOME_OPENCODE_API_KEY 已不再使用" in caplog.text
    assert "old-key" not in caplog.text


# ---- health ----


def test_health_returns_body_with_bearer(fake):
    body = run(lambda c: c.health(), asgi(fake))

    assert body["ready"] is True
    assert body["model"]["text"]["reachable"] is True
    assert fake.headers[-1]["authorization"] == f"Bearer {TOKEN}"


def test_health_is_none_when_unreachable_or_rejected(fake):
    assert run(lambda c: c.health(), raising(httpx.ConnectError("refused"))) is None
    assert run(lambda c: c.health(), asgi(fake), token="wrong") is None
