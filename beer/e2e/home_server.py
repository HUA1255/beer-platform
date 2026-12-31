"""在固定检出启动独立 HTTPS 服务。参数全部由临时测试环境提供。"""

import json
import os
import socket
import sqlite3
import sys
import threading
from contextlib import closing
from pathlib import Path

import uvicorn

from home_service.identity import IdentityStore, create_managed_app

root, node, content = sys.argv[1:]
root = Path(root)
database = root / "home.sqlite3"
for key in list(os.environ):
    if key.startswith("HOME_"):
        del os.environ[key]
os.environ.update(
    HOME_DB_PATH=str(database),
    HOME_BEEBOX_BASE_URL=node,
    HOME_BEEBOX_INSTANCE_ID="voice-a",
    HOME_BEEBOX_BUSINESS_TOKEN="test-voice",
    HOME_BREW_BASE_URL=content,
    HOME_BREW_INSTANCE_ID="content-b",
    HOME_BREW_BUSINESS_TOKEN="test-content",
    HOME_WEBDAV_URL=node + "/dav",
    HOME_WEBDAV_USER="test-user",
    HOME_WEBDAV_PASSWORD="test-password",
    HOME_WEBDAV_ROOT="archive",
)
if not database.exists():
    with closing(sqlite3.connect(database, isolation_level=None)) as db:
        db.execute("""CREATE TABLE recordings (
            id TEXT PRIMARY KEY, filename TEXT, created_at TEXT,
            transcript_md TEXT, transcript_srt TEXT, summary TEXT)""")
        db.execute("""INSERT INTO recordings VALUES (
            'old', '开会 #1.wav', '2026-10-01T10:00:00+00:00', '旧文字稿', '旧字幕', '旧摘要')""")

store = IdentityStore(database, migrate=True)
admin = store.local_admin()
sock = socket.socket()
sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
sock.bind(("127.0.0.1", 0))


class Server(uvicorn.Server):
    async def startup(self, sockets=None):
        await super().startup(sockets=sockets)
        if self.started:
            # 只经父子进程管道返回一次性测试凭据。
            print(json.dumps({"port": sock.getsockname()[1], "admin": admin}), flush=True)


server = Server(uvicorn.Config(
    create_managed_app(), log_level="warning", access_log=False, proxy_headers=False,
    ssl_certfile=str(root / "ca.pem"), ssl_keyfile=str(root / "key.pem"),
))


def stop_on_eof():
    sys.stdin.read()
    server.should_exit = True


threading.Thread(target=stop_on_eof, daemon=True).start()
server.run(sockets=[sock])
