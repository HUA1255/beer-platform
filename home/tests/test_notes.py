"""小红书图文、混合笔记（#65）：解析 → 抓取 → 读图（混合笔记并行转写）→ 摘要 → 入库。

抓取、读图、摘要都交给假的 Brew；混合笔记的视频交给假的 BeeBox。
"""

import pytest

from .conftest import AUTH, settled, wait_for
from .fake_brew import DESC, MATERIAL, NOTE_URL, collect_result, file_bytes, resolve_reply
from .test_summary import (  # noqa: F401 - pytest 夹具
    BEIJING_TIME,
    fake_brew,
    fake_mail,
    notify_settings,
    start_home,
    summary_settings,
)

SHARE_LINK = "http://xhslink.com/a/AbCdEf"


@pytest.fixture
def client(summary_settings, fake_beebox, fake_brew):  # noqa: F811
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        yield c


def submit(client, kind="image"):
    r = client.post("/links", headers=AUTH, json={"url": SHARE_LINK})
    assert r.status_code == 201, r.text
    return r.json()["id"]


def ready(rec):
    return settled(rec) and rec["status"] == "ready"


def step_map(rec):
    return {s["key"]: s["status"] for s in rec["steps"]}


def collect_job_ids(fake_brew):
    return [job_id for job_id, job in fake_brew.jobs.items() if job["payload"]["kind"] == "collect"]


# ---- 图文笔记 ----


def test_image_note_is_collected_read_and_summarized(client, fake_beebox, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    rec_id = submit(client)
    r = wait_for(client, rec_id, ready)

    assert r["kind"] == "note" and r["note_kind"] == "image"
    assert [(s["name"], s["status"]) for s in r["steps"]] == [
        ("提交链接", "done"), ("解析", "done"), ("抓取", "done"), ("读图", "done"), ("摘要", "done"),
        ("入库", "pending")]
    assert r["title"] == "周末散步" and r["author"] == "小林"
    assert r["summary_type"] == "图文"
    assert fake_beebox.count("POST", "/v1/jobs") == 0

    # collect 用 canonical_url；read_images 接上 collect 任务
    [collect] = fake_brew.submitted_of("collect")
    assert collect == {"kind": "collect", "url": NOTE_URL}
    [collect_id] = collect_job_ids(fake_brew)
    assert fake_brew.submitted_of("read_images") == [{"kind": "read_images", "source_job_id": collect_id}]
    [summary] = fake_brew.submitted_of("summary")
    assert summary == {"kind": "summary", "type": "图文",
                       "materials": [{"kind": "text", "content": DESC}, {"kind": "ocr", "content": MATERIAL}],
                       "background": {"title": "周末散步", "author": "小林"}}

    t = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
    assert t["kind"] == "note" and t["source_url"] == SHARE_LINK
    assert t["image_text"] == MATERIAL
    note = t["note"]
    assert note["kind"] == "image" and note["desc"] == DESC and note["canonical_url"] == NOTE_URL
    assert note["tags"] == ["散步", "城市"] and note["counts"]["liked"] == 1200
    assert note["published_at"] == "2025-11-24T16:00:00+00:00"
    # 只给图片；实况图的短视频不给
    assert [(f["filename"], f["content_type"]) for f in note["files"]] == [
        ("01.jpg", "image/jpeg"), ("02.webp", "image/webp")]

    # 原图由 home 转发
    first = note["files"][0]
    img = client.get(f"/recordings/{rec_id}/files/{first['id']}", headers=AUTH)
    assert img.status_code == 200
    assert img.content == file_bytes("01.jpg") and img.headers["content-type"] == "image/jpeg"

    # collect 任务留到入库后才删；read_images、summary 用完就删
    assert collect_id in fake_brew.jobs
    assert client.post(f"/recordings/{rec_id}/stored", headers=AUTH).status_code == 200
    assert collect_id not in fake_brew.jobs


def test_files_outside_the_note_are_not_served(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    rec_id = submit(client)
    wait_for(client, rec_id, ready)
    live = [f for f in fake_brew.jobs[collect_job_ids(fake_brew)[0]]["files"] if f["filename"].endswith(".mp4")]
    for file_id in ("nope", live[0]["id"]):
        r = client.get(f"/recordings/{rec_id}/files/{file_id}", headers=AUTH)
        assert r.status_code == 404 and r.json()["error_code"] == "FILE_NOT_FOUND"
    assert client.get(f"/recordings/{rec_id}/files/x").status_code == 401


def test_note_without_images_skips_reading(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    fake_brew.collect_reply = collect_result(files=(("01-live.mp4", "video/mp4"),))
    rec_id = submit(client)
    r = wait_for(client, rec_id, ready)
    assert step_map(r)["read_images"] == "done"
    assert fake_brew.submitted_of("read_images") == []
    assert fake_brew.submitted_of("summary")[0]["materials"] == [{"kind": "text", "content": DESC}]


def test_login_required_while_collecting_can_be_retried(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    fake_brew.kind_scripts = {"collect": [["queued", "failed"]]}
    fake_brew.kind_fail_codes = {"collect": "VIDEO_LOGIN_REQUIRED"}
    fake_brew.fail_retryable = True
    rec_id = submit(client)
    r = wait_for(client, rec_id, settled)
    assert r["status"] == "failed" and step_map(r)["collect"] == "failed"
    assert r["error_code"] == "VIDEO_LOGIN_REQUIRED" and r["error"].startswith("需要登录")
    assert r["retryable"] is True
    [old] = collect_job_ids(fake_brew)

    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    r = wait_for(client, rec_id, ready)
    assert r["error_code"] is None
    # 失败的 collect 任务删掉，重新提交一个；不重新解析
    assert old in fake_brew.deleted and len(fake_brew.submitted_of("collect")) == 2
    assert len(fake_brew.resolved) == 1


def test_read_failure_retries_only_reading(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    fake_brew.kind_scripts = {"read_images": [["queued", "failed"]]}
    fake_brew.kind_fail_codes = {"read_images": "MODEL_UPSTREAM_ERROR"}
    rec_id = submit(client)
    r = wait_for(client, rec_id, settled)
    assert step_map(r)["read_images"] == "failed" and step_map(r)["collect"] == "done"
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    wait_for(client, rec_id, ready)
    assert len(fake_brew.submitted_of("collect")) == 1
    assert len(fake_brew.submitted_of("read_images")) == 2


def test_collect_job_gone_before_reading_collects_again_on_retry(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    # 提交读图时 Brew 说 collect 任务不在了（模拟过了保留期）
    fake_brew.collect_gone = True
    rec_id = submit(client)
    r = wait_for(client, rec_id, settled)
    assert step_map(r)["read_images"] == "failed" and step_map(r)["collect"] == "pending"
    assert r["error_code"] == "JOB_NOT_FOUND" and r["retryable"] is True
    fake_brew.collect_gone = False
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    wait_for(client, rec_id, ready)
    assert len(fake_brew.submitted_of("collect")) == 2


def test_note_record_survives_restart_while_collecting(summary_settings, fake_beebox, fake_brew):  # noqa: F811
    fake_brew.resolve_replies = [resolve_reply("image")]
    fake_brew.kind_scripts = {"collect": [["queued"] * 10_000]}
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        rec_id = submit(c)
        wait_for(c, rec_id, lambda r: step_map(r).get("collect") == "running" and collect_job_ids(fake_brew))
    [job_id] = collect_job_ids(fake_brew)
    fake_brew.jobs[job_id]["seq"] = ["succeeded"]
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        wait_for(c, rec_id, ready)
    # 接着等原来的 collect 任务，不重新提交
    assert len(fake_brew.submitted_of("collect")) == 1


def test_deleting_failed_note_drops_collect_job(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    fake_brew.kind_scripts = {"read_images": [["failed"]]}
    rec_id = submit(client)
    wait_for(client, rec_id, settled)
    [collect_id] = collect_job_ids(fake_brew)
    assert client.delete(f"/recordings/{rec_id}", headers=AUTH).status_code == 204
    assert collect_id in fake_brew.deleted


def test_resummarize_note_keeps_its_materials(client, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("image")]
    rec_id = submit(client)
    wait_for(client, rec_id, ready)
    r = client.post(f"/recordings/{rec_id}/resummarize", headers=AUTH, json={"type": "口述灵感"})
    assert r.status_code == 200 and r.json()["summary_type"] == "口述灵感"
    last = fake_brew.submitted_of("summary")[-1]
    assert last["type"] == "口述灵感"
    assert [m["kind"] for m in last["materials"]] == ["text", "ocr"]


def test_note_notification_has_title_source_link_and_summary(summary_settings, fake_beebox, fake_brew,  # noqa: F811
                                                             fake_mail):  # noqa: F811
    fake_brew.resolve_replies = [resolve_reply("image")]
    with start_home(notify_settings(summary_settings), fake_beebox, fake_brew, fake_mail=fake_mail) as c:
        rec_id = submit(c)
        r = wait_for(c, rec_id, ready)
    assert r["mail_error"] is None
    [sent] = fake_mail.sent
    assert sent["subject"] == "小红书笔记已整理：周末散步"
    assert sent["ref"] == rec_id
    info = fake_mail.info()
    assert list(info) == ["类型", "来源", "链接", "完成时间"]
    assert info["类型"] == "图文"
    assert info["来源"] == "小红书"
    assert info["链接"] == SHARE_LINK
    assert BEIJING_TIME.match(info["完成时间"])
    assert fake_mail.body() == fake_brew.reply_markdown


# ---- 混合笔记 ----


def test_mixed_note_runs_both_branches_then_one_summary(client, fake_beebox, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("mixed")]
    fake_brew.collect_reply = collect_result("mixed")
    rec_id = submit(client)
    r = wait_for(client, rec_id, ready)
    assert r["kind"] == "note" and r["note_kind"] == "mixed"
    assert [s["name"] for s in r["steps"]] == ["提交链接", "解析", "抓取", "读图", "排队", "转写", "摘要", "入库"]
    assert fake_beebox.sources == [{"type": "direct", "url": "https://sns-video.example/v1.mp4",
                                    "title": "周末散步", "author": "小林", "platform": "xiaohongshu",
                                    "page_url": NOTE_URL}]
    [summary] = fake_brew.submitted_of("summary")
    assert summary["type"] == "图文"
    assert [m["kind"] for m in summary["materials"]] == ["transcript", "text", "ocr"]

    t = client.get(f"/recordings/{rec_id}/transcript", headers=AUTH).json()
    assert t["markdown"] and t["srt"] and t["note"]["kind"] == "mixed" and t["image_text"] == MATERIAL


def test_mixed_note_retry_reruns_only_the_failed_image_branch(client, fake_beebox, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("mixed")]
    fake_brew.collect_reply = collect_result("mixed")
    fake_brew.kind_scripts = {"read_images": [["queued", "failed"]]}
    fake_brew.kind_fail_codes = {"read_images": "MODEL_UPSTREAM_ERROR"}
    rec_id = submit(client)
    r = wait_for(client, rec_id, lambda r: step_map(r).get("transcribe") == "done"
                 and step_map(r).get("read_images") == "failed")
    st = step_map(r)
    assert st["summarize"] == "pending"
    # 另一条分支跑完也不能清掉这条的错误
    assert r["error_code"] == "MODEL_UPSTREAM_ERROR"
    assert fake_brew.submitted_of("summary") == []

    retry(client, rec_id)
    wait_for(client, rec_id, ready)
    assert len(fake_beebox.sources) == 1
    assert len(fake_brew.submitted_of("collect")) == 1
    assert len(fake_brew.submitted_of("read_images")) == 2
    assert len(fake_brew.submitted_of("summary")) == 1


def test_mixed_note_retry_reruns_only_the_failed_video_branch(client, fake_beebox, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("mixed")]
    fake_brew.collect_reply = collect_result("mixed")
    fake_beebox.scripts = [["queued", "failed"]]
    fake_beebox.fail_code = "SPEECH_ENGINE_FAILED"
    rec_id = submit(client)
    r = wait_for(client, rec_id, lambda r: step_map(r).get("read_images") == "done"
                 and "failed" in (step_map(r).get("queue"), step_map(r).get("transcribe")))
    assert r["error_code"] == "SPEECH_ENGINE_FAILED"

    retry(client, rec_id)
    wait_for(client, rec_id, ready)
    assert len(fake_brew.submitted_of("collect")) == 1
    assert len(fake_brew.submitted_of("read_images")) == 1
    assert len(fake_brew.submitted_of("summary")) == 1


def test_retry_while_other_branch_runs_is_refused(client, fake_beebox, fake_brew):
    fake_brew.resolve_replies = [resolve_reply("mixed")]
    fake_brew.collect_reply = collect_result("mixed")
    fake_brew.kind_scripts = {"collect": [["failed"]]}
    fake_beebox.hold = True
    rec_id = submit(client)
    wait_for(client, rec_id, lambda r: step_map(r).get("collect") == "failed")
    r = client.post(f"/recordings/{rec_id}/retry", headers=AUTH)
    assert r.status_code == 409 and r.json()["error_code"] == "STILL_RUNNING"
    fake_beebox.hold = False
    wait_for(client, rec_id, lambda r: step_map(r).get("transcribe") == "done")
    retry(client, rec_id)
    wait_for(client, rec_id, ready)


def retry(client, rec_id, timeout=5.0):
    """重试；另一条分支刚跑完、任务还没收尾时会短暂报 STILL_RUNNING，等一下再试。"""
    import time

    deadline = time.monotonic() + timeout
    while True:
        r = client.post(f"/recordings/{rec_id}/retry", headers=AUTH)
        if r.status_code != 409 or r.json()["error_code"] != "STILL_RUNNING" or time.monotonic() > deadline:
            assert r.status_code == 202, r.text
            return
        time.sleep(0.02)
