"""通用链接入口（#64）：平台清单、POST /links 分流、小红书「解析」、直链过期重新解析、退回 Beer 的错误码。

平台清单的样例和 Beer 共用（tests/fixtures/link_platforms.json，Beer 的 test/link-platforms.test.js 也读它）。
"""

import json
from pathlib import Path

import pytest

from home_service import links

from .conftest import AUTH, settled, steps, wait_for
from .fake_brew import NOTE_URL, resolve_reply
from .test_summary import fake_brew, start_home, summary_settings  # noqa: F401 - pytest 夹具

FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "link_platforms.json").read_text(encoding="utf-8"))
SHARE_LINK = "http://xhslink.com/a/AbCdEf"
X_POST = "https://x.com/jack/status/20"
ZVIDEO = "https://www.zhihu.com/zvideo/1234567890123456789"
NO_VIDEO_ERROR = "ERROR: [twitter] 20: No video could be found in this tweet"


@pytest.fixture
def client(summary_settings, fake_beebox, fake_brew):  # noqa: F811
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        yield c


def submit(client, url, path="/links", **extra):
    r = client.post(path, headers=AUTH, json={"url": url, **extra})
    assert r.status_code == 201, r.text
    return r.json()


def ready(rec):
    return settled(rec) and rec["status"] == "ready"


# ---- 平台清单 ----


def test_platforms_endpoint_is_the_shared_list(client):
    r = client.get("/links/platforms", headers=AUTH)
    assert r.status_code == 200
    assert r.json() == {"platforms": FIXTURE["platforms"]}


def test_platforms_need_access_key(client):
    assert client.get("/links/platforms").status_code == 401


@pytest.mark.parametrize("url, key", FIXTURE["samples"])
def test_shared_samples_match(url, key):
    platform = links.match(url)
    assert (platform.key if platform else None) == key


@pytest.mark.parametrize("url", [u for u, key in FIXTURE["samples"] if key is None])
def test_links_outside_the_list_are_not_accepted(client, fake_beebox, fake_brew, url):
    r = client.post("/links", headers=AUTH, json={"url": url})
    assert r.status_code == 400
    assert r.json()["error_code"] == "UNSUPPORTED_URL"
    assert client.get("/recordings", headers=AUTH).json()["recordings"] == []
    assert fake_beebox.count("POST", "/v1/jobs") == 0
    assert fake_brew.resolved == []


# ---- 直接交给 BeeBox：X、知乎 zvideo ----


@pytest.mark.parametrize("url, key, name", [(X_POST, "x", "X"), (ZVIDEO, "zhihu", "知乎")])
def test_x_and_zvideo_go_straight_to_beebox(client, fake_beebox, fake_brew, url, key, name):
    created = submit(client, url)
    assert created["platform"] == key and created["platform_name"] == name
    assert [s["name"] for s in created["steps"]] == ["提交链接", "排队", "转写", "摘要", "入库"]
    r = wait_for(client, created["id"], ready)
    assert r["kind"] == "video"
    assert fake_beebox.sources == [{"type": "url", "url": url}]
    assert fake_brew.resolved == []
    # 摘要用「视频」类型
    assert fake_brew.submitted[-1]["type"] == "视频"


def test_videos_is_an_alias_of_links(client, fake_beebox):
    created = submit(client, X_POST, path="/videos")
    assert created["platform"] == "x"
    wait_for(client, created["id"], ready)
    assert fake_beebox.sources == [{"type": "url", "url": X_POST}]


def test_bilibili_view_names_the_platform(client):
    created = submit(client, "https://www.bilibili.com/video/BV1xx411c7mD")
    assert created["platform"] == "bilibili" and created["platform_name"] == "B 站"


def test_recordings_have_no_platform(client):
    r = client.post("/recordings", headers=AUTH, files={"file": ("会议.m4a", b"x", "audio/mp4")}).json()
    assert r["platform"] is None and r["platform_name"] is None


# ---- 小红书：先解析，再按 kind 分流 ----


def test_xiaohongshu_video_is_resolved_then_transcribed_from_direct_link(client, fake_beebox, fake_brew):
    created = submit(client, SHARE_LINK)
    assert created["platform"] == "xiaohongshu" and created["platform_name"] == "小红书"
    # 建记录时只有「提交链接」「解析」两步
    assert [s["name"] for s in created["steps"]] == ["提交链接", "解析"]

    r = wait_for(client, created["id"], ready)
    # 解析之后补上了后面的步骤
    assert [(s["name"], s["status"]) for s in r["steps"]] == [
        ("提交链接", "done"), ("解析", "done"), ("排队", "done"), ("转写", "done"), ("摘要", "done"),
        ("入库", "pending")]
    assert fake_brew.resolved == [SHARE_LINK]
    assert fake_beebox.sources == [{"type": "direct", "url": "https://sns-video.example/v1.mp4",
                                    "title": "周末散步", "author": "小林", "platform": "xiaohongshu",
                                    "page_url": NOTE_URL}]
    assert r["title"] == "周末散步" and r["author"] == "小林"
    assert r["source_url"] == SHARE_LINK
    summary = fake_brew.submitted[-1]
    assert summary["type"] == "视频"
    assert summary["background"] == {"title": "周末散步", "author": "小林"}

    t = client.get(f"/recordings/{created['id']}/transcript", headers=AUTH).json()
    assert t["kind"] == "video" and t["source_url"] == SHARE_LINK
    assert t["source"]["page_url"] == NOTE_URL


def test_login_required_while_resolving_can_be_retried(client, fake_brew):
    fake_brew.resolve_error = (502, "VIDEO_LOGIN_REQUIRED")
    rec_id = submit(client, SHARE_LINK)["id"]
    r = wait_for(client, rec_id, settled)
    assert r["status"] == "failed" and r["error_code"] == "VIDEO_LOGIN_REQUIRED"
    assert r["error"].startswith("需要登录")
    assert r["retryable"] is True

    fake_brew.resolve_error = None
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202
    wait_for(client, rec_id, ready)
    assert fake_brew.resolved == [SHARE_LINK, SHARE_LINK]


def test_unsupported_xiaohongshu_link_is_not_retryable(client, fake_brew):
    fake_brew.resolve_error = (400, "UNSUPPORTED_URL")
    rec_id = submit(client, "https://www.xiaohongshu.com/user/profile/abc")["id"]
    r = wait_for(client, rec_id, settled)
    assert r["error_code"] == "UNSUPPORTED_URL" and r["retryable"] is False


def test_expired_direct_link_is_resolved_again_once(client, fake_beebox, fake_brew):
    fake_beebox.scripts = [["queued", "running", "failed"]]
    fake_beebox.fail_code = "DOWNLOAD_NETWORK_ERROR"
    fake_brew.resolve_replies = [resolve_reply(), resolve_reply(video_url="https://sns-video.example/v2.mp4")]
    rec_id = submit(client, SHARE_LINK)["id"]
    r = wait_for(client, rec_id, ready)
    assert r["error_code"] is None
    assert fake_brew.resolved == [SHARE_LINK, SHARE_LINK]
    assert [s["url"] for s in fake_beebox.sources] == ["https://sns-video.example/v1.mp4",
                                                        "https://sns-video.example/v2.mp4"]
    # 旧任务删掉了，只剩新任务
    assert len(fake_beebox.jobs) == 1


def test_direct_link_failing_twice_fails_the_step(client, fake_beebox, fake_brew):
    fake_beebox.script = ["queued", "running", "failed"]
    fake_beebox.fail_code = "DOWNLOAD_TIMEOUT"
    rec_id = submit(client, SHARE_LINK)["id"]
    r = wait_for(client, rec_id, settled)
    assert r["status"] == "failed" and r["error_code"] == "DOWNLOAD_TIMEOUT"
    assert r["retryable"] is True
    assert len(fake_brew.resolved) == 2
    assert len(fake_beebox.sources) == 2


def test_other_beebox_failures_do_not_resolve_again(client, fake_beebox, fake_brew):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_code = "SPEECH_ENGINE_FAILED"
    rec_id = submit(client, SHARE_LINK)["id"]
    wait_for(client, rec_id, settled)
    assert len(fake_brew.resolved) == 1


def test_xiaohongshu_needs_brew(start, fake_beebox):
    with start() as plain:  # 没配 Brew
        r = plain.post("/links", headers=AUTH, json={"url": SHARE_LINK})
        assert r.status_code == 503 and r.json()["error_code"] == "BREW_NOT_CONFIGURED"
        assert plain.get("/recordings", headers=AUTH).json()["recordings"] == []
        # 不用 Brew 的平台照常
        assert plain.post("/links", headers=AUTH, json={"url": X_POST}).status_code == 201


# ---- X 帖子没有视频 ----


def test_x_post_without_video_ends_with_no_video_in_post(client, fake_beebox):
    # BeeBox 现在把它报成可重试的 DOWNLOAD_NETWORK_ERROR（beebox#39 之前）
    fake_beebox.script = ["queued", "running", "failed"]
    fake_beebox.fail_code = "DOWNLOAD_NETWORK_ERROR"
    fake_beebox.fail_error = NO_VIDEO_ERROR
    rec_id = submit(client, X_POST)["id"]
    r = wait_for(client, rec_id, settled)
    assert r["error_code"] == "NO_VIDEO_IN_POST"
    assert r["error"].startswith("这条帖子没有视频")
    assert r["retryable"] is False
    retry = client.post(f"/recordings/{rec_id}/retry", headers=AUTH)
    assert retry.status_code == 409 and retry.json()["error_code"] == "NOT_RETRYABLE"


def test_x_post_without_video_is_recognized_by_future_error_code(client, fake_beebox):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_code = "VIDEO_NOT_FOUND_IN_POST"
    fake_beebox.fail_retryable = False
    fake_beebox.fail_error = "The post has no video"
    rec_id = submit(client, X_POST)["id"]
    assert wait_for(client, rec_id, settled)["error_code"] == "NO_VIDEO_IN_POST"


def test_no_video_text_on_other_platforms_is_left_alone(client, fake_beebox):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_code = "DOWNLOAD_NETWORK_ERROR"
    fake_beebox.fail_error = NO_VIDEO_ERROR
    rec_id = submit(client, "https://www.bilibili.com/video/BV1xx411c7mD")["id"]
    r = wait_for(client, rec_id, settled)
    assert r["error_code"] == "DOWNLOAD_NETWORK_ERROR" and r["retryable"] is True


def test_beebox_login_required_says_so(client, fake_beebox):
    fake_beebox.script = ["queued", "failed"]
    fake_beebox.fail_code = "VIDEO_LOGIN_REQUIRED"
    rec_id = submit(client, X_POST)["id"]
    r = wait_for(client, rec_id, settled)
    assert r["error"].startswith("需要登录")
    assert client.post(f"/recordings/{rec_id}/retry", headers=AUTH).status_code == 202


def test_resolved_record_resumes_after_restart(summary_settings, fake_beebox, fake_brew):  # noqa: F811
    fake_beebox.hold = True
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        rec_id = submit(c, SHARE_LINK)["id"]
        wait_for(c, rec_id, lambda r: steps(c, rec_id).get("queue") == "running")
    fake_beebox.hold = False
    with start_home(summary_settings, fake_beebox, fake_brew) as c:
        wait_for(c, rec_id, ready)
    # 重启后沿用已有任务，不重新解析、不重新提交
    assert fake_brew.resolved == [SHARE_LINK]
    assert len(fake_beebox.sources) == 1
