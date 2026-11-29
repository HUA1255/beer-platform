from dataclasses import replace

import httpx
from fastapi.testclient import TestClient

from home_service.app import create_app

from .conftest import AUTH, settled, upload, wait_for
from .fake_brew import TOKEN as BREW_TOKEN
from .test_summary import (  # noqa: F401 - fake_mail、fake_brew、summary_settings 是夹具
    NOTIFY_TOKEN,
    fake_brew,
    fake_mail,
    notify_settings,
    refuse,
    start_home,
    summary_settings,
)


def test_health_reports_all_machines_online(client):
    r = client.get("/health", headers=AUTH)
    assert r.status_code == 200
    machines = r.json()["machines"]
    assert machines["mac_mini"] == {"online": True}
    assert machines["nas"] == {"online": True}
    assert machines["windows"] == {"online": True, "ready": True, "version": "1.0.0", "bilibili_login": "valid"}


def test_health_uses_v1_health(client, fake_beebox):
    client.get("/health", headers=AUTH)
    assert fake_beebox.count("GET", "/v1/health") == 1


def test_health_without_brew_configuration(client):
    assert client.get("/health", headers=AUTH).json()["machines"]["brew"] == {"configured": False, "online": False}


def test_health_reports_brew_online(summary_settings, fake_beebox, fake_brew):
    fake_brew.model_reachable = False
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        machines = client.get("/health", headers=AUTH).json()["machines"]
    assert machines["brew"] == {"configured": True, "online": True, "ready": True, "version": "1.0.0",
                                "model_reachable": False}
    assert fake_brew.count("GET", "/v1/health") == 1
    assert fake_brew.headers[-1]["authorization"] == f"Bearer {BREW_TOKEN}"


def test_health_reports_brew_offline(summary_settings, fake_beebox, fake_brew):
    with start_home(summary_settings, fake_beebox, fake_brew, brew_transport=httpx.MockTransport(refuse)) as client:
        machines = client.get("/health", headers=AUTH).json()["machines"]
    assert machines["brew"] == {"configured": True, "online": False}
    assert machines["windows"]["online"] is True  # BeeBox 不受影响


def test_health_reports_windows_and_nas_offline(start, settings):
    def refuse(request):
        raise httpx.ConnectError("connection refused")

    settings.originals_dir.rmdir()
    with start(httpx.MockTransport(refuse)) as client:
        machines = client.get("/health", headers=AUTH).json()["machines"]
    assert machines["windows"] == {"online": False}
    assert machines["nas"] == {"online": False}
    assert machines["mac_mini"] == {"online": True}


# ---- B 站登录失效提醒 ----

def start_with_notify(settings, fake_beebox, fake_mail, **changes):
    app = create_app(replace(notify_settings(settings), **changes),
                     beebox_transport=httpx.ASGITransport(app=fake_beebox.app),
                     notify_transport=fake_mail.transport)
    return TestClient(app)


def test_expired_bilibili_login_sends_one_reminder(settings, fake_beebox, fake_mail):
    fake_beebox.bilibili_login = "expired"
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        assert client.get("/health", headers=AUTH).json()["machines"]["windows"]["bilibili_login"] == "expired"
        client.get("/health", headers=AUTH)
    assert fake_mail.paths == ["POST /notifications"]
    assert fake_mail.headers[0]["authorization"] == f"Bearer {NOTIFY_TOKEN}"
    [sent] = fake_mail.sent
    assert sent["subject"] == "B 站登录已失效：请到 BeeBox 控制台扫码登录"
    assert "http://windows-beebox/console" in sent["markdown"]

    # 重启后同一次失效不再重发
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        client.get("/health", headers=AUTH)
    assert len(fake_mail.sent) == 1


def test_reminder_retried_when_mail_service_refused_it(settings, fake_beebox, fake_mail):
    fake_beebox.bilibili_login = "expired"
    fake_mail.status_code = 503
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        client.get("/health", headers=AUTH)
        fake_mail.status_code = 201
        client.get("/health", headers=AUTH)
        client.get("/health", headers=AUTH)
    # 第一次被拒收，下次读到时再发一次，发出后不再重发
    assert len(fake_mail.sent) == 2


def test_reminder_sent_again_after_login_recovers_and_expires(settings, fake_beebox, fake_mail):
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        fake_beebox.bilibili_login = "expired"
        client.get("/health", headers=AUTH)
        fake_beebox.bilibili_login = "valid"
        client.get("/health", headers=AUTH)
        fake_beebox.bilibili_login = "expired"
        client.get("/health", headers=AUTH)
    assert len(fake_mail.sent) == 2


def test_valid_login_sends_no_reminder(settings, fake_beebox, fake_mail):
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        client.get("/health", headers=AUTH)
    assert fake_mail.sent == []


def test_reminder_checked_when_submitting_recording(settings, fake_beebox, fake_mail):
    fake_beebox.bilibili_login = "expired"
    with start_with_notify(settings, fake_beebox, fake_mail) as client:
        rec_id = upload(client)
        assert wait_for(client, rec_id, settled)["status"] == "ready"  # 失效不影响录音转写
    assert len(fake_mail.sent) == 1


def test_background_health_check_sends_reminder_without_beer(settings, fake_beebox, fake_mail):
    import time

    fake_beebox.bilibili_login = "expired"
    with start_with_notify(settings, fake_beebox, fake_mail, health_interval=0.05):
        deadline = time.monotonic() + 5
        while not fake_mail.sent and time.monotonic() < deadline:
            time.sleep(0.02)
    assert len(fake_mail.sent) == 1
