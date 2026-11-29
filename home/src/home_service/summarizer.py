"""摘要一步：提交给内容节点 Brew（#70），拿回类型和 Markdown，再交给发信服务发通知（#83）。

home 不调 LLM（系统级决策：网关只编排）：类型判断、提示词、判断不出时按「会议」兜底都在 Brew 里。
- 录音不传 type，由 Brew 判断；视频链接（#34）传 type="视频"，background 带标题和作者；
  小红书图文、混合笔记（#65）传 type="图文"；重新总结（/resummarize）传指定的 type。
- 转写稿作为 {"kind": "transcript", "content": ...} 一份材料提交；图文笔记的正文是 {"kind": "text"}，
  读图结果是 {"kind": "ocr"}。混合笔记三份一起交，只生成一份摘要。
- Brew 的错误码（MODEL_* 等）原样转成摘要步骤的 failed，可由 /retry 重做。
- 通知没交给发信服务不影响摘要：只在字段里留下 mail_error，摘要步骤仍算完成。
"""

import json
import logging
from datetime import datetime, timezone

from . import links
from .brew import BrewClient, BrewError
from .notify import Notifier, beijing_time, info_list
from .pipeline import StepFailed

log = logging.getLogger(__name__)

# Brew summary 任务接受的类型（brew openapi.json 的 SummaryJobRequest.type）
TYPES = ("会议", "口述灵感", "课程讲座", "视频", "图文")
VIDEO_TYPE = "视频"  # 视频链接任务（#34）直接用这个类型，不经判断
NOTE_TYPE = "图文"  # 小红书图文、混合笔记（#65）


def _source(rec: dict) -> dict:
    try:
        return json.loads(rec.get("source_info") or "{}") or {}
    except ValueError:
        return {}


def collected_of(rec: dict) -> dict:
    """collect 结果（#65）；不是图文、混合笔记（或还没抓取）时为空 dict。"""
    try:
        value = json.loads(rec.get("collected") or "{}")
    except ValueError:
        return {}
    return value if isinstance(value, dict) else {}


def is_note(rec: dict) -> bool:
    return bool(collected_of(rec))


def materials_of(rec: dict) -> list[dict]:
    """要交给 Brew 的材料，空的不交（Brew 要求每份非空）。"""
    desc = collected_of(rec).get("desc")
    pairs = (("transcript", rec.get("transcript_md")), ("text", desc if isinstance(desc, str) else ""),
             ("ocr", rec.get("image_text")))
    return [{"kind": kind, "content": text} for kind, text in pairs if (text or "").strip()]


def summary_request(rec: dict, type_: str | None = None) -> dict:
    """拼 Brew 的 summary 任务请求体。"""
    payload: dict = {"kind": "summary", "materials": materials_of(rec)}
    if type_ is None and is_note(rec):
        type_ = NOTE_TYPE
    elif type_ is None and rec.get("source_url"):
        type_ = VIDEO_TYPE
    if type_ is not None:
        payload["type"] = type_
    if rec.get("source_url"):
        src = _source(rec)
        background = {k: src[k].strip() for k in ("title", "author")
                      if isinstance(src.get(k), str) and src[k].strip()}
        if background:
            payload["background"] = background
    return payload


class RecordingSummarizer:
    """Summarizer 扩展点的真实实现；create_app(summarizer=...) 可注入假的替换。"""

    def __init__(self, brew: BrewClient, notifier: Notifier | None = None):
        self.brew, self.notifier = brew, notifier

    async def __call__(self, rec: dict, type_: str | None = None) -> dict:
        """type_ 为 None 时录音由 Brew 判断类型；指定类型时直接用（重新总结）。"""
        if not materials_of(rec):
            # Brew 要求材料非空；没说话的录音（或没有正文、图上也没字的笔记）照样完成，只是没有摘要
            log.info("录音 %s 没有可以总结的文字，跳过摘要", rec.get("id"))
            return {}
        try:
            result = await self.brew.run(summary_request(rec, type_))
        except BrewError as e:
            raise StepFailed(e.code, e.message, retryable=e.retryable) from e

        summary, summary_type = result.get("markdown"), result.get("type")
        if not isinstance(summary, str) or not summary.strip() or summary_type not in TYPES:
            raise StepFailed("BREW_BAD_RESULT", "Brew 返回的摘要结果格式看不懂（接口可能改了）")
        fields = {"summary": summary, "summary_type": summary_type}
        if type_ is None:
            await self._notify(rec, summary_type, summary, fields)
        return fields

    async def _notify(self, rec: dict, summary_type: str, summary: str, fields: dict) -> None:
        if not self.notifier or not self.notifier.configured:
            log.info("没有配置发信服务，跳过录音 %s 的通知", rec.get("id"))
            return
        subject, markdown = notification(rec, summary_type, summary, datetime.now(timezone.utc))
        try:
            await self.notifier.send(subject, markdown, ref=rec.get("id"))
        except Exception as e:  # noqa: BLE001 - 发通知失败不能让摘要变失败
            log.warning("录音 %s 的通知没有交给发信服务：%s", rec.get("id"), e)
            fields["mail_error"] = getattr(e, "message", None) or f"发通知失败：{e}"
            return
        fields["mail_error"] = None


def notification(rec: dict, summary_type: str, summary: str, finished_at: datetime) -> tuple[str, str]:
    """摘要完成的通知：标题，和「信息列表 + 摘要」的 Markdown。

    信息列表里的「类型」决定发信服务给邮件着什么颜色（视频红、录音蓝、图文绿），
    所以录音写成「录音 · 会议」；视频、图文笔记的摘要类型本身就是「视频」「图文」。
    """
    url = rec.get("source_url") or None
    platform = links.match(url) if url else None
    if is_note(rec):
        name = collected_of(rec).get("title") or _source(rec).get("title") or url
        subject, type_label = f"小红书笔记已整理：{name}", summary_type
    elif url:
        name = _source(rec).get("title") or url
        subject, type_label = f"视频已转写：{name}", summary_type
    else:
        name = rec.get("filename") or rec.get("id")
        subject, type_label = f"录音已转写：{name}", f"录音 · {summary_type}"
    info = info_list([
        ("类型", type_label),
        ("来源", platform.name if platform else None),
        ("链接", url),
        ("完成时间", beijing_time(finished_at)),
    ])
    return subject, f"{info}\n\n{summary}"
