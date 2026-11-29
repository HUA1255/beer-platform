import logging
import os
from dataclasses import dataclass
from pathlib import Path

from .beebox import check_base_url

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Settings:
    access_key: str          # Beer 调用时带的访问密钥（Authorization: Bearer）
    originals_dir: Path      # 录音原件本地暂存目录（NAS 上的 WebDAV 才是主副本）
    db_path: Path            # SQLite 状态库
    beebox_base_url: str     # BeeBox 基址，只写 http://<windows>:<端口>，不带路径（请求都以 /v1 开头）
    beebox_token: str        # 与 Windows 上的 BEEBOX_API_TOKEN 一致
    poll_interval: float = 5.0  # 跟进转写任务的轮询间隔（秒）
    health_interval: float = 1800.0  # 定时读 BeeBox /v1/health 的间隔（秒），用于 B 站登录失效提醒；0 关闭
    # 内容节点 Brew（摘要，#70）：基址和 token 都留空时摘要一步直接通过（no_summary）
    brew_base_url: str = ""      # 只写 http://<windows>:17498，不带路径
    brew_token: str = ""         # 与 Windows 上的 BREW_API_TOKEN 一致
    # 发信服务（#83）：都留空时跳过发通知
    notify_url: str = ""     # 例如 https://remind.example.com，不带路径
    notify_token: str = ""   # 与发信服务上的 HOME_NOTIFY_TOKEN 一致
    # 录音原件主副本走 NAS 的 WebDAV（2026-11-07 定：不用 SMB 挂载）。
    # base_url 要带上个人空间路径，例如 http://192.168.1.10:5005/your-space
    webdav_url: str = ""
    webdav_user: str = ""
    webdav_password: str = ""
    webdav_root: str = "录音原件"   # 原件在 WebDAV 根下的子目录

    @classmethod
    def from_env(cls) -> "Settings":
        def need(name: str) -> str:
            value = os.environ.get(name, "").strip()
            if not value:
                raise RuntimeError(f"缺少环境变量 {name}")
            return value

        renamed = [old for old in ("HOME_ASR_BASE_URL", "HOME_ASR_TOKEN") if old in os.environ]
        if renamed:
            raise RuntimeError(f"{' / '.join(renamed)} 已改名为 HOME_BEEBOX_BASE_URL / HOME_BEEBOX_TOKEN（#37），"
                               "请更新 home-service.env")

        notify_url = os.environ.get("HOME_NOTIFY_URL", "").strip()
        notify_token = os.environ.get("HOME_NOTIFY_TOKEN", "").strip()
        if bool(notify_url) != bool(notify_token):
            raise RuntimeError("HOME_NOTIFY_URL 和 HOME_NOTIFY_TOKEN 要么都填，要么都留空（留空时不发通知）")
        if notify_url:
            notify_url = check_base_url(notify_url, "HOME_NOTIFY_URL")
        brew_base_url = os.environ.get("HOME_BREW_BASE_URL", "").strip()
        brew_token = os.environ.get("HOME_BREW_TOKEN", "").strip()
        if bool(brew_base_url) != bool(brew_token):
            raise RuntimeError("HOME_BREW_BASE_URL 和 HOME_BREW_TOKEN 要么都填，要么都留空（留空时不生成摘要）")
        if brew_base_url:
            brew_base_url = check_base_url(brew_base_url, "HOME_BREW_BASE_URL")
        stale = sorted(k for k in os.environ if k.startswith("HOME_OPENCODE_") or k == "HOME_SUMMARY_MODEL")
        if stale:
            log.warning("%s 已不再使用（#70：摘要改由 Brew 生成），可以从 home-service.env 删掉", " / ".join(stale))
        stale_mail = sorted(k for k in os.environ if k.startswith("HOME_SMTP_") or k == "HOME_MAIL_TO")
        if stale_mail:
            log.warning("%s 已不再使用（#83：通知改由发信服务发出），可以从 home-service.env 删掉",
                        " / ".join(stale_mail))
        return cls(
            access_key=need("HOME_ACCESS_KEY"),
            originals_dir=Path(need("HOME_ORIGINALS_DIR")),
            db_path=Path(need("HOME_DB_PATH")),
            beebox_base_url=check_base_url(need("HOME_BEEBOX_BASE_URL")),
            beebox_token=need("HOME_BEEBOX_TOKEN"),
            poll_interval=float(os.environ.get("HOME_POLL_INTERVAL", "5")),
            health_interval=float(os.environ.get("HOME_BEEBOX_HEALTH_INTERVAL", "1800")),
            brew_base_url=brew_base_url,
            brew_token=brew_token,
            notify_url=notify_url,
            notify_token=notify_token,
            webdav_url=os.environ.get("HOME_WEBDAV_URL", "").strip(),
            webdav_user=os.environ.get("HOME_WEBDAV_USER", "").strip(),
            webdav_password=os.environ.get("HOME_WEBDAV_PASSWORD", ""),
            webdav_root=os.environ.get("HOME_WEBDAV_ROOT", "录音原件").strip() or "录音原件",
        )
