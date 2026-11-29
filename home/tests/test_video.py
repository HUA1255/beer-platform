"""按链接提交视频（#34）：POST /videos → 和录音同一条流水线 → 「视频」摘要 → 邮件。"""

import pytest

from home_service.store import Store

from .conftest import AUTH, settled, steps, wait_for
from .fake_beebox import MD, SRT, VIDEO
from .test_summary import (  # noqa: F401 - pytest 夹具
    BEIJING_TIME,
    client as summary_client,
    fake_brew,
    fake_mail,
    notify_settings,
    start_home,
    summary_settings,
)

BILI = "https://www.bilibili.com/video/BV1xx411c7mD"


def submit(client, url=BILI, **extra):
    r = client.post("/videos", headers=AUTH, json={"url": url, **extra})
    assert r.status_code == 201, r.text
    return r.json()


def test_video_link_goes_through_pipeline_and_waits_for_beer(client, fake_beebox):
    created = submit(client)
    assert created["kind"] == "video"
    assert created["source_url"] == BILI
    assert created["original_path"] is None
    assert [s["name"] for s in created["steps"]] == ["提交链接", "排队", "转写", "摘要", "入库"]
    # 还没转写时标题先用原链接
    assert created["title"] == BILI

    r = wait_for(client, created["id"], settled)
    assert r["status"] == "ready"
    assert r["title"] == VIDEO["title"]
    assert r["author"] == VIDEO["author"]
    assert r["duration_ms"] == VIDEO["duration_ms"]
    # 默认走本地转录（#67）
    assert r["prefer"] == "asr"
    assert r["text_source"] == "asr"
    # 视频不上传文件
    assert fake_beebox.count("POST", "/v1/files") == 0
    [job] = fake_beebox.jobs.values()
    assert job["source"] == {"type": "url", "url": BILI}
    assert job["options"] == {"prefer": "asr"}


def test_video_transcript_has_markdown_srt_and_source(client):
    rec_id = submit(client)["id"]
    wait_for(client, rec_id, settled)
    t = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
    assert t["markdown"] == MD and t["srt"] == SRT
    assert t["kind"] == "video" and t["source_url"] == BILI
    assert t["title"] == VIDEO["title"]
    assert t["source"]["text_source"] == "asr"


def test_video_listed_with_recordings(client):
    rec_id = submit(client)["id"]
    wait_for(client, rec_id, settled)
    listed = client.get("/recordings?status=ready", headers=AUTH).json()["recordings"]
    assert [r["id"] for r in listed] == [rec_id]


@pytest.mark.parametrize("url", [
    "https://youtu.be/dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://m.bilibili.com/video/BV1xx411c7mD",
    "https://b23.tv/abc123",
])
def test_supported_links_are_accepted(client, url):
    assert submit(client, url)["source_url"] == url


@pytest.mark.parametrize("url, code", [
    ("https://vimeo.com/123", "UNSUPPORTED_URL"),
    ("https://notbilibili.com/video/1", "UNSUPPORTED_URL"),
    ("ftp://www.bilibili.com/video/1", "UNSUPPORTED_URL"),
    ("", "INVALID_URL"),
])
def test_unsupported_links_are_rejected(client, fake_beebox, url, code):
    r = client.post("/videos", headers=AUTH, json={"url": url})
    assert r.status_code == 400
    assert r.json()["error_code"] == code
    assert client.get("/recordings", headers=AUTH).json()["recordings"] == []
    assert fake_beebox.count("POST", "/v1/jobs") == 0


def test_video_failure_shows_reason_and_retry_resubmits_link(client, fake_beebox):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_code = "VIDEO_LOGIN_REQUIRED"
    fake_beebox.fail_retryable = False
    rec_id = submit(client)["id"]
    r = wait_for(client, rec_id, settled)
    assert r["status"] == "failed"
    assert r["error_code"] == "VIDEO_LOGIN_REQUIRED"
    assert "扫码登录" in r["error"]

    fake_beebox.script = ["queued", "running", "succeeded"]
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    r = wait_for(client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    assert fake_beebox.count("POST", "/v1/jobs", exact=True) == 2
    assert fake_beebox.count("POST", "/v1/files") == 0


# ---- 文字来源：默认本地转录，可指定平台字幕（#67） ----


def test_video_prefer_platform_uses_subtitles(client, fake_beebox):
    rec_id = submit(client, prefer="platform")["id"]
    r = wait_for(client, rec_id, settled)
    assert r["prefer"] == "platform"
    assert r["text_source"] == "platform_manual"
    # 选平台字幕时不带 options，交给 BeeBox 的「字幕优先、没有再语音识别」
    assert fake_beebox.created == [{}]


def test_video_prefer_platform_without_subtitles_falls_back_to_asr(client, fake_beebox):
    fake_beebox.has_subtitles = False
    rec_id = submit(client, prefer="platform")["id"]
    r = wait_for(client, rec_id, settled)
    assert r["status"] == "ready"
    # 选了平台字幕、实际是本地转录：Beer 据此显示「本地转录（没有平台字幕）」
    assert r["prefer"] == "platform"
    assert r["text_source"] == "asr"


def test_video_prefer_null_means_default_asr(client, fake_beebox):
    rec = submit(client, prefer=None)
    assert rec["prefer"] == "asr"
    wait_for(client, rec["id"], settled)
    assert fake_beebox.created == [{"prefer": "asr"}]


@pytest.mark.parametrize("prefer", ["subtitles", "", "ASR", 1, True])
def test_video_invalid_prefer_is_rejected(client, fake_beebox, prefer):
    r = client.post("/videos", headers=AUTH, json={"url": BILI, "prefer": prefer})
    assert r.status_code == 400
    assert r.json()["error_code"] == "INVALID_PREFER"
    assert client.get("/recordings", headers=AUTH).json()["recordings"] == []
    assert fake_beebox.count("POST", "/v1/jobs") == 0


@pytest.mark.parametrize("prefer, options", [("asr", {"prefer": "asr"}), ("platform", {})])
def test_video_resubmit_after_failure_keeps_choice(client, fake_beebox, prefer, options):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_retryable = False
    rec_id = submit(client, prefer=prefer)["id"]
    wait_for(client, rec_id, settled)

    fake_beebox.script = ["queued", "running", "succeeded"]
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    r = wait_for(client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    assert r["prefer"] == prefer
    assert fake_beebox.created == [options, options]


@pytest.mark.parametrize("prefer, options", [("asr", {"prefer": "asr"}), ("platform", {})])
def test_video_lost_job_is_resubmitted_with_same_choice(client, fake_beebox, prefer, options):
    fake_beebox.script = ["queued", "failed"]
    rec_id = submit(client, prefer=prefer)["id"]
    wait_for(client, rec_id, settled)
    [job_id] = fake_beebox.jobs
    fake_beebox.forget(job_id)

    fake_beebox.script = ["queued", "running", "succeeded"]
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    wait_for(client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    assert fake_beebox.created == [options, options]


def test_legacy_video_without_choice_shows_and_retries_subtitle_first(settings, start, fake_beebox):
    # 升级前的视频记录：prefer 列为 NULL
    store = Store(settings.db_path)
    store.create("old", BILI, "", source_url=BILI)
    store.set_step("old", "queue", "failed", error_code="TASK_FAILED", error="boom", retryable=0)
    store.close()

    with start() as client:
        r = client.get("/recordings/old", headers=AUTH).json()
        assert r["kind"] == "video" and r["status"] == "failed"
        assert r["prefer"] is None
        assert [v["id"] for v in client.get("/recordings", headers=AUTH).json()["recordings"]] == ["old"]

        assert client.post("/recordings/old/retry", headers=AUTH).status_code == 202
        r = wait_for(client, "old", lambda rec: settled(rec) and rec["status"] == "ready")
        # 按原来的「字幕优先」：不带 options
        assert fake_beebox.created == [{}]
        assert r["prefer"] is None
        assert r["text_source"] == "platform_manual"


def test_video_has_no_audio_on_nas(client):
    rec_id = submit(client)["id"]
    wait_for(client, rec_id, settled)
    r = client.get(f"/recordings/{rec_id}/audio", headers=AUTH)
    assert r.status_code == 404
    assert r.json()["error_code"] == "NO_AUDIO"


def test_video_store_confirmation_deletes_beebox_job(client, fake_beebox):
    rec_id = submit(client)["id"]
    wait_for(client, rec_id, settled)
    r = client.post(f"/recordings/{rec_id}/stored", headers=AUTH)
    assert r.status_code == 200
    assert r.json()["status"] == "stored"
    assert fake_beebox.jobs == {}
    assert steps(client, rec_id)["store"] == "done"


# ---- 「视频」摘要 ----


def test_video_uses_video_summary_without_type_detection(summary_client, fake_brew):
    rec_id = submit(summary_client)["id"]
    r = wait_for(summary_client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    assert r["summary_type"] == "视频"
    # 提交给 Brew 时指定「视频」类型，background 带标题和作者
    assert fake_brew.submitted == [{
        "kind": "summary", "type": "视频",
        "materials": [{"kind": "transcript", "content": MD}],
        "background": {"title": VIDEO["title"], "author": VIDEO["author"]},
    }]


def test_video_can_be_resummarized_as_other_type_and_back(summary_client, fake_brew):
    rec_id = submit(summary_client)["id"]
    wait_for(summary_client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    r = summary_client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "课程讲座"})
    assert r.status_code == 200 and r.json()["summary_type"] == "课程讲座"
    r = summary_client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "视频"})
    assert r.status_code == 200 and r.json()["summary_type"] == "视频"
    assert [p["type"] for p in fake_brew.submitted] == ["视频", "课程讲座", "视频"]
    # 换了类型也还是视频：background 照样带上
    assert all(p["background"]["title"] == VIDEO["title"] for p in fake_brew.submitted)


def test_video_notification_has_title_source_link_and_summary(summary_settings, fake_beebox, fake_brew, fake_mail):
    with start_home(notify_settings(summary_settings), fake_beebox, fake_brew, fake_mail=fake_mail) as client:
        rec_id = submit(client)["id"]
        r = wait_for(client, rec_id, lambda rec: settled(rec) and rec["status"] == "ready")
    assert r["mail_error"] is None
    [sent] = fake_mail.sent
    assert sent["subject"] == f"视频已转写：{VIDEO['title']}"
    assert sent["ref"] == rec_id
    info = fake_mail.info()
    assert list(info) == ["类型", "来源", "链接", "完成时间"]
    assert info["类型"] == "视频"
    assert info["来源"] == "B 站"
    assert info["链接"] == BILI
    assert BEIJING_TIME.match(info["完成时间"])
    assert fake_mail.body() == fake_brew.reply_markdown
