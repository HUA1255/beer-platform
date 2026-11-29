"""平台清单（#64）：哪些链接交给 home、走哪条流程。链接规则的唯一出处。

`GET /links/platforms` 原样返回 `public()`；Beer 读它并缓存，内置一份离线副本
（`beer/src/link-platforms.js`）。两边的测试用同一组样例链接（`tests/fixtures/link_platforms.json`）。

匹配规则：
- 只认 http / https。
- 域名：主机名（去掉末尾的点、转小写）等于清单里的域名，或以「.<域名>」结尾。
- 路径：`path` 为 None 时不限；否则是一条正则，从路径开头匹配（Python `re.match`、JS `RegExp.test`
  都按同一写法：以 `^` 开头，只用两边都支持的语法）。
- 按清单顺序取第一个命中的平台。

`route` 只在 home 内部用，不对外：`beebox` 直接交给 BeeBox 转写；`brew` 先让 Brew 解析，
再按返回的 kind 分流（小红书）。
"""

import re
from dataclasses import dataclass
from urllib.parse import urlsplit

BEEBOX, BREW = "beebox", "brew"


@dataclass(frozen=True)
class Platform:
    key: str
    name: str
    hosts: tuple[str, ...]
    path: str | None
    route: str

    def matches(self, host: str, path: str) -> bool:
        if not any(host == h or host.endswith("." + h) for h in self.hosts):
            return False
        return self.path is None or re.match(self.path, path) is not None


PLATFORMS: tuple[Platform, ...] = (
    Platform("bilibili", "B 站", ("bilibili.com", "b23.tv"), None, BEEBOX),
    Platform("youtube", "YouTube", ("youtube.com", "youtu.be"), None, BEEBOX),
    # 单条帖子：/<用户>/status/<数字 id>；主页、搜索等不交给 home
    Platform("x", "X", ("x.com", "twitter.com"), r"^/[A-Za-z0-9_]+/status/[0-9]+/?$", BEEBOX),
    # 只认 zvideo；知乎文章、回答由 Beer 照旧抓正文
    Platform("zhihu", "知乎", ("zhihu.com",), r"^/zvideo/[0-9]+(/|$)", BEEBOX),
    # 小红书全部链接先交给 Brew 解析，才知道是视频还是图文
    Platform("xiaohongshu", "小红书", ("xiaohongshu.com", "rednote.com", "xhslink.com", "xhslink.cn"), None, BREW),
)
_BY_KEY = {p.key: p for p in PLATFORMS}


def match(url: str | None) -> Platform | None:
    if not isinstance(url, str):
        return None
    try:
        parts = urlsplit(url.strip())
        host = (parts.hostname or "").lower().rstrip(".")
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not host:
        return None
    path = parts.path or "/"
    return next((p for p in PLATFORMS if p.matches(host, path)), None)


def by_key(key: str | None) -> Platform | None:
    return _BY_KEY.get(key or "")


def public() -> dict:
    """GET /links/platforms 的返回体。"""
    return {"platforms": [{"key": p.key, "name": p.name, "hosts": list(p.hosts), "path": p.path}
                          for p in PLATFORMS]}
