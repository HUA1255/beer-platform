"""按类型摘要、通知、重新总结的接口测试（#20；#70 起摘要交给 Brew；#83 起通知交给发信服务）。

假的 Brew 见 tests/fake_brew.py（和 tests/fake_beebox.py 的做法一致），
假的发信服务见 tests/fake_mail.py。只断言接口返回、库里留下的字段，
以及实际发给 Brew 和发信服务的内容。
"""

import json
import re
import sqlite3
from contextlib import contextmanager
from dataclasses import replace

import httpx
import pytest
from fastapi.testclient import TestClient

from home_service.app import create_app
from home_service.config import Settings

from .conftest import AUTH, settled, steps, upload, wait_for
from .fake_beebox import MD, SRT
from .test_brew import base_env
from .fake_brew import SUMMARY
from .fake_brew import TOKEN as BREW_TOKEN
from .fake_brew import FakeBrew
from .fake_mail import TOKEN as NOTIFY_TOKEN
from .fake_mail import URL as NOTIFY_URL
from .fake_mail import FakeMail

# 「2026 年 11 月 28 日（周六）14:32」
BEIJING_TIME = re.compile(r"^\d{4} 年 \d{1,2} 月 \d{1,2} 日（周[一二三四五六日]）\d{2}:\d{2}$")


@pytest.fixture
def fake_brew():
    return FakeBrew()


@pytest.fixture
def fake_mail():
    return FakeMail()


@pytest.fixture
def summary_settings(tmp_path):
    originals = tmp_path / "nas" / "录音原件"
    originals.mkdir(parents=True)
    return Settings(
        access_key="home-test-key",
        originals_dir=originals,
        db_path=tmp_path / "home.sqlite3",
        beebox_base_url="http://windows-beebox",
        beebox_token="beebox-test-token",
        poll_interval=0.0,
        health_interval=0.0,
        brew_base_url="http://windows-brew:17498",
        brew_token=BREW_TOKEN,
    )


@contextmanager
def start_home(settings, fake_beebox, fake_brew, summarizer=None, brew_transport=None, fake_mail=None):
    app = create_app(
        settings,
        beebox_transport=httpx.ASGITransport(app=fake_beebox.app),
        brew_transport=brew_transport or httpx.ASGITransport(app=fake_brew.app),
        summarizer=summarizer,
        notify_transport=fake_mail.transport if fake_mail else None,
    )
    with TestClient(app) as client:
        yield client


@pytest.fixture
def client(summary_settings, fake_beebox, fake_brew):
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        yield c


def refuse(request):
    raise httpx.ConnectError("connection refused")


def notify_settings(settings):
    """配上发信服务；请求由 start_home(fake_mail=...) 交给假的发信服务。"""
    return replace(settings, notify_url=NOTIFY_URL, notify_token=NOTIFY_TOKEN)


# ---- 类型判断与摘要 ----


def test_summary_from_brew_is_saved(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")

    r = wait_for(client, rec_id, settled)

    assert r["status"] == "ready"
    assert r["summary_type"] == "会议"
    assert r["summary"] == SUMMARY
    assert steps(client, rec_id)["summarize"] == "done"


def test_recording_submits_transcript_without_type(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)

    # 录音不传 type，由 Brew 判断；转写稿是一份 transcript 材料；没有 background
    assert fake_brew.submitted == [{"kind": "summary", "materials": [{"kind": "transcript", "content": MD}]}]
    assert fake_brew.headers[0]["authorization"] == f"Bearer {BREW_TOKEN}"


def test_type_decided_by_brew_is_saved(summary_settings, fake_beebox, fake_brew):
    fake_brew.reply_type = "口述灵感"
    fake_brew.reply_markdown = "## 原话\n\n「这个点子得记下来。」"
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="灵感.m4a")
        r = wait_for(client, rec_id, settled)

    assert r["summary_type"] == "口述灵感"
    assert r["summary"] == fake_brew.reply_markdown


def test_brew_job_is_deleted_after_summary(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)

    assert len(fake_brew.deleted) == 1 and fake_brew.jobs == {}


def test_transcript_returns_summary_and_type(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)

    body = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()

    assert body["markdown"] == MD
    assert body["srt"] == SRT
    assert body["summary"] == SUMMARY
    assert body["summary_type"] == "会议"


def test_recording_list_exposes_summary_and_type(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)

    listed = client.get("/recordings", headers=AUTH).json()["recordings"]
    mine = next(r for r in listed if r["id"] == rec_id)

    assert mine["summary"] == SUMMARY
    assert mine["summary_type"] == "会议"
    assert mine["mail_error"] is None


def test_unexpected_brew_result_fails_summarize_step(summary_settings, fake_beebox, fake_brew):
    fake_brew.reply_type = "访谈"
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

    assert r["status"] == "failed"
    assert r["error_code"] == "BREW_BAD_RESULT"


def test_without_brew_configuration_summary_is_skipped(summary_settings, fake_beebox, fake_brew):
    settings = replace(summary_settings, brew_base_url="", brew_token="")
    with start_home(settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

    assert r["status"] == "ready"
    assert r["summary"] is None
    assert fake_brew.requests == []


# ---- 邮件 ----


def test_recording_notification_has_subject_info_and_summary(summary_settings, fake_beebox, fake_brew, fake_mail):
    with start_home(notify_settings(summary_settings), fake_beebox, fake_brew, fake_mail=fake_mail) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")

    assert r["mail_error"] is None
    assert fake_mail.paths == ["POST /notifications"]
    assert fake_mail.headers[0]["authorization"] == f"Bearer {NOTIFY_TOKEN}"
    [sent] = fake_mail.sent
    assert sent["subject"] == "录音已转写：周会.m4a"
    assert sent["ref"] == rec_id
    info = fake_mail.info()
    # 录音没有链接和来源；「录音」让发信服务按录音着色，后面是 Brew 判断的类型
    assert list(info) == ["类型", "完成时间"]
    assert info["类型"] == "录音 · 会议"
    assert BEIJING_TIME.match(info["完成时间"])
    assert fake_mail.body() == SUMMARY


def test_without_notify_configuration_notification_is_skipped(summary_settings, fake_beebox, fake_brew, fake_mail):
    with start_home(summary_settings, fake_beebox, fake_brew, fake_mail=fake_mail) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

    # 没配发信服务也不影响摘要；mail_error 保持为空，发信服务一次都没被调用
    assert r["status"] == "ready"
    assert r["summary"] == SUMMARY
    assert r["mail_error"] is None
    assert fake_mail.sent == []


@pytest.mark.parametrize("reply_status", ["sent", "pending"])
def test_accepted_notification_clears_mail_error(summary_settings, fake_beebox, fake_brew, fake_mail, reply_status):
    # pending 是发信服务当场没发出、之后自己重试：对 home 来说已经交出去了
    fake_mail.reply_status = reply_status
    with start_home(notify_settings(summary_settings), fake_beebox, fake_brew, fake_mail=fake_mail) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

    assert r["status"] == "ready"
    assert r["mail_error"] is None
    assert len(fake_mail.sent) == 1


@pytest.mark.parametrize("failure, expected", [
    ("connect", "连不上发信服务"),
    ("timeout", "发信服务超时"),
    (401, "HTTP 401"),
    (403, "HTTP 403"),
    (500, "HTTP 500"),
    (503, "HTTP 503"),
])
def test_notify_failure_keeps_summary_and_exposes_mail_error(summary_settings, fake_beebox, fake_brew, fake_mail,
                                                             failure, expected):
    if failure == "connect":
        fake_mail.connect_error = True
    elif failure == "timeout":
        fake_mail.timeout = True
    else:
        fake_mail.status_code = failure
    with start_home(notify_settings(summary_settings), fake_beebox, fake_brew, fake_mail=fake_mail) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

        assert r["status"] == "ready"
        assert steps(client, rec_id)["summarize"] == "done"
        assert r["summary"] == SUMMARY
        assert expected in r["mail_error"]
        assert client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).status_code == 200
    # 不排队、不重试：失败也只调用过一次（连不上、超时的那次没到达假的发信服务）
    assert len(fake_mail.sent) == (0 if failure in ("connect", "timeout") else 1)


def test_finish_time_is_written_in_beijing_time():
    from datetime import datetime, timezone

    from home_service.notify import beijing_time

    assert beijing_time(datetime(2026, 11, 28, 6, 32, tzinfo=timezone.utc)) == "2026 年 11 月 28 日（周六）14:32"
    # 跨过北京时间零点：日期和星期都按北京算
    assert beijing_time(datetime(2026, 11, 29, 16, 5, tzinfo=timezone.utc)) == "2026 年 11 月 30 日（周一）00:05"


def test_notify_env_names_are_read(monkeypatch, tmp_path):
    base_env(monkeypatch, tmp_path, HOME_NOTIFY_URL="https://remind.example.test/", HOME_NOTIFY_TOKEN="nt")
    s = Settings.from_env()
    assert (s.notify_url, s.notify_token) == ("https://remind.example.test", "nt")


def test_notify_url_with_path_is_rejected_at_startup(monkeypatch, tmp_path):
    base_env(monkeypatch, tmp_path, HOME_NOTIFY_URL="https://remind.example.test/notifications",
             HOME_NOTIFY_TOKEN="nt")
    with pytest.raises(ValueError, match="HOME_NOTIFY_URL"):
        Settings.from_env()


@pytest.mark.parametrize("extra", [{"HOME_NOTIFY_URL": "https://remind.example.test"}, {"HOME_NOTIFY_TOKEN": "nt"}])
def test_half_configured_notify_is_rejected(monkeypatch, tmp_path, extra):
    base_env(monkeypatch, tmp_path, **extra)
    with pytest.raises(RuntimeError, match="HOME_NOTIFY_URL 和 HOME_NOTIFY_TOKEN"):
        Settings.from_env()


def test_old_smtp_env_only_warns(monkeypatch, tmp_path, caplog):
    base_env(monkeypatch, tmp_path, HOME_SMTP_HOST="smtp.example.com", HOME_SMTP_PASSWORD="old-secret",
             HOME_MAIL_TO="me@example.com")
    s = Settings.from_env()
    assert s.notify_url == ""
    assert "HOME_MAIL_TO / HOME_SMTP_HOST / HOME_SMTP_PASSWORD 已不再使用" in caplog.text
    assert "old-secret" not in caplog.text


# ---- Brew 失败与重试 ----


@pytest.mark.parametrize("code", ["MODEL_UNREACHABLE", "MODEL_UNAUTHORIZED", "MODEL_UPSTREAM_ERROR",
                                  "MODEL_BAD_RESPONSE"])
def test_model_failure_fails_summarize_step_and_retry_redoes_it(summary_settings, fake_beebox, fake_brew, code):
    fake_brew.script = ["queued", "failed"]
    fake_brew.fail_code = code
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

        assert r["status"] == "failed"
        assert steps(client, rec_id)["summarize"] == "failed"
        assert r["error_code"] == code
        assert r["retryable"] is True
        assert client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).status_code == 409

        fake_brew.script = ["queued", "running", "succeeded"]
        assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
        r = wait_for(client, rec_id, settled)
        assert r["status"] == "ready"
        assert r["summary"] == SUMMARY
        assert r["summary_type"] == "会议"
        assert r["error_code"] is None
        # 重试只重做摘要：转写不再提交，Brew 收到第二个摘要任务
        assert fake_beebox.count("POST", "/v1/jobs", exact=True) == 1
        assert len(fake_brew.submitted) == 2


def test_unreachable_brew_fails_summarize_step_and_retry_works(summary_settings, fake_beebox, fake_brew):
    with start_home(summary_settings, fake_beebox, fake_brew, brew_transport=httpx.MockTransport(refuse)) as client:
        rec_id = upload(client, name="周会.m4a")
        r = wait_for(client, rec_id, settled)

        assert r["status"] == "failed"
        assert steps(client, rec_id)["summarize"] == "failed"
        assert steps(client, rec_id)["transcribe"] == "done"
        assert r["error_code"] == "BREW_UNREACHABLE"
        assert r["retryable"] is True

    # Brew 恢复后（换成能连上的 transport 重启服务）重试，摘要补上
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
        r = wait_for(client, rec_id, settled)
        assert r["status"] == "ready"
        assert r["summary"] == SUMMARY


# ---- 重新总结 ----


def test_resummarize_overwrites_summary_but_keeps_transcript_bytes(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)
    before = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
    fake_brew.reply_markdown = "## 原话\n\n「这个点子得记下来。」"

    r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "口述灵感"})

    assert r.status_code == 200
    assert r.json()["summary_type"] == "口述灵感"
    assert r.json()["summary"] == fake_brew.reply_markdown
    after = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
    assert after["markdown"] == before["markdown"] == MD
    assert after["srt"] == before["srt"] == SRT
    assert after["summary"] == fake_brew.reply_markdown
    assert after["summary_type"] == "口述灵感"
    # 重新总结提交一个带 type 的 summary 任务
    assert fake_brew.submitted[-1] == {"kind": "summary", "type": "口述灵感",
                                       "materials": [{"kind": "transcript", "content": MD}]}


def test_resummarize_rejects_unknown_type(client, fake_brew):
    rec_id = upload(client, name="周会.m4a")
    wait_for(client, rec_id, settled)

    r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "访谈"})

    assert r.status_code == 400
    assert r.json()["error_code"] == "TYPE_INVALID"
    assert client.get(f"/recordings/{rec_id}", headers=AUTH).json()["summary"] == SUMMARY
    assert len(fake_brew.submitted) == 1


def test_resummarize_rejected_before_ready(fake_beebox, summary_settings, fake_brew):
    fake_beebox.hold = True
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        wait_for(client, rec_id, lambda r: r["steps"][1]["status"] == "running")

        r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "会议"})

        assert r.status_code == 409
        assert r.json()["error_code"] == "NOT_READY"


def test_resummarize_model_failure_keeps_old_summary(summary_settings, fake_beebox, fake_brew):
    with start_home(summary_settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        wait_for(client, rec_id, settled)
        fake_brew.script = ["failed"]

        r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "课程讲座"})

        assert r.status_code == 502
        assert r.json()["error_code"] == "MODEL_UPSTREAM_ERROR"
        body = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
        assert body["summary"] == SUMMARY
        assert body["summary_type"] == "会议"


def test_resummarize_without_brew_is_unavailable(summary_settings, fake_beebox, fake_brew):
    settings = replace(summary_settings, brew_base_url="", brew_token="")
    with start_home(settings, fake_beebox, fake_brew) as client:
        rec_id = upload(client, name="周会.m4a")
        wait_for(client, rec_id, settled)

        r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "会议"})

        assert r.status_code == 503
        assert r.json()["error_code"] == "SUMMARY_UNAVAILABLE"
        assert fake_brew.requests == []


# ---- 老库迁移 ----


OLD_COLUMNS = ["id", "filename", "original_path", "created_at", "updated_at", "steps", "asr_task_id",
               "asr_status", "progress", "error_code", "error", "transcript_md", "transcript_srt", "summary"]


def make_old_db(path):
    """按 #18/#19 的旧表结构建库并放一条已完成的录音。"""
    db = sqlite3.connect(path)
    decls = {"id": "TEXT PRIMARY KEY", "filename": "TEXT NOT NULL", "original_path": "TEXT NOT NULL",
             "created_at": "TEXT NOT NULL", "updated_at": "TEXT NOT NULL", "steps": "TEXT NOT NULL"}
    db.execute("CREATE TABLE recordings (" + ", ".join(f"{c} {decls.get(c, 'TEXT')}" for c in OLD_COLUMNS) + ")")
    steps_json = json.dumps({"upload": "done", "queue": "done", "transcribe": "done",
                             "summarize": "done", "store": "pending"})
    db.execute(
        "INSERT INTO recordings (id, filename, original_path, created_at, updated_at, steps,"
        " transcript_md, transcript_srt, summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ("old-1", "旧录音.m4a", "/nas/old-1/旧录音.m4a", "2026-11-01T00:00:00+00:00",
         "2026-11-01T00:01:00+00:00", steps_json, MD, SRT, "旧的摘要"),
    )
    db.commit()
    db.close()


def test_old_database_gets_new_columns_without_losing_data(summary_settings, fake_beebox, fake_brew, tmp_path):
    old_db = tmp_path / "old.sqlite3"
    make_old_db(old_db)
    settings = replace(summary_settings, db_path=old_db)
    with start_home(settings, fake_beebox, fake_brew) as client:
        listing = client.get("/recordings", headers=AUTH)
        assert listing.status_code == 200
        [rec] = listing.json()["recordings"]
        assert rec["filename"] == "旧录音.m4a"
        assert rec["summary"] == "旧的摘要"
        assert rec["summary_type"] is None
        assert rec["mail_error"] is None

        body = client.get("/recordings/old-1/transcript", headers=AUTH).json()
        assert body["markdown"] == MD
        assert body["srt"] == SRT

        r = client.post("/recordings/old-1/resummarize", headers=AUTH, json={"type": "课程讲座"})
        assert r.status_code == 200
        assert r.json()["summary_type"] == "课程讲座"
        assert r.json()["summary"] == SUMMARY

    check = sqlite3.connect(old_db)
    row = check.execute("SELECT filename, transcript_md, transcript_srt, summary_type FROM recordings"
                        " WHERE id = 'old-1'").fetchone()
    check.close()
    assert row == ("旧录音.m4a", MD, SRT, "课程讲座")
