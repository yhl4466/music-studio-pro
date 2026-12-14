#!/usr/bin/env python3
r"""server/static.py —— 本地静态服务器（禁用缓存 + 模块 URL 版本化）

用法：
  python server/static.py [port] [host]
  默认 http://127.0.0.1:8080，根目录=仓库根目录。

为什么不用 python -m http.server：
  1) 它不发 Cache-Control，浏览器会启发式缓存 ES module；改代码后普通刷新可能仍跑旧模块，
     典型症状：toolbar.js 是新版、piano.js 是旧版 → does not provide an export named …，界面空白。
  2) 这里给所有 .js/.html 的导入 URL 追加 ?v=<构建戳>（取 js/css/html 的最新 mtime），
     文件一改 URL 就变，旧缓存自然失效；同时所有响应仍带 no-store。
"""
import os
import re
import sys
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

IMPORT_RE = re.compile(r"""((?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)["\'])(\.{1,2}/[^"\']+?\.(?:js|mjs))(["\'])""")
HTML_REF_RE = re.compile(r"""((?:src|href)=["\'])(\./(?:js|css)/[^"\']+?\.(?:js|mjs|css))(["\'])""")
_stamp_cache = {"t": 0.0, "v": "0"}


def build_stamp():
    """max mtime（秒级），最多 1 秒缓存；改任何 js/css/html 都会换 URL。"""
    now = time.time()
    if now - _stamp_cache["t"] < 1.0 and _stamp_cache["v"] != "0":
        return _stamp_cache["v"]
    latest = 0.0
    for sub in ("js", "css"):
        base = os.path.join(ROOT, sub)
        for dirpath, _dirs, files in os.walk(base):
            for name in files:
                if name.endswith((".js", ".mjs", ".css")):
                    try:
                        latest = max(latest, os.path.getmtime(os.path.join(dirpath, name)))
                    except OSError:
                        pass
    for name in ("index.html", "visualizer.html"):
        try:
            latest = max(latest, os.path.getmtime(os.path.join(ROOT, name)))
        except OSError:
            pass
    _stamp_cache["t"] = now
    _stamp_cache["v"] = "%x" % int(latest * 1000)
    return _stamp_cache["v"]


def version_js(text, stamp):
    return IMPORT_RE.sub(lambda m: m.group(1) + m.group(2) + "?v=" + stamp + m.group(3), text)


def version_html(text, stamp):
    return HTML_REF_RE.sub(lambda m: m.group(1) + m.group(2) + "?v=" + stamp + m.group(3), text)


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".html": "text/html; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".wasm": "application/wasm",
        ".wav": "audio/wav",
        ".mp3": "audio/mpeg",
        ".flac": "audio/flac",
        ".ogg": "audio/ogg",
        ".m4a": "audio/mp4",
        ".svg": "image/svg+xml",
    }

    def end_headers(self):
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # 保持窗口安静；排错时临时删掉这行

    def _send_bytes(self, data, ctype, code=200):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _serve_text(self, path, stamp):
        fp = self.translate_path(path)
        if not os.path.isfile(fp):
            return False
        with open(fp, "rb") as f:
            raw = f.read()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            return False
        if path.endswith((".js", ".mjs")):
            text = version_js(text, stamp)
            ctype = "text/javascript; charset=utf-8"
        elif path.endswith(".html"):
            text = version_html(text, stamp)
            ctype = "text/html; charset=utf-8"
        elif path.endswith(".css"):
            ctype = "text/css; charset=utf-8"
        else:
            return False
        self._send_bytes(text.encode("utf-8"), ctype)
        return True

    def do_GET(self):
        parsed = urlsplit(self.path)
        if "clearcache=1" in parsed.query:
            body = ("<!doctype html><meta charset=\"utf-8\"><title>清理缓存</title>"
                    "<script>location.replace('/')</script>"
                    "<p style=\"font:14px sans-serif;padding:24px\">已请求浏览器清除本站缓存，正在重新载入…</p>").encode("utf-8")
            self.send_response(200)
            self.send_header("Clear-Site-Data", '"cache"')
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        path = parsed.path
        stamp = build_stamp()
        if path in ("/", "") and os.path.isfile(os.path.join(ROOT, "index.html")):
            path = "/index.html"
        qs = parse_qs(parsed.query)
        if path.endswith((".js", ".mjs")):
            # 无版本号 → 302 到当前版本。这样绝对路径 import（测试/控制台）和带 ?v= 的
            # 应用内 import 最终是同一个模块 URL，不会出现两份 state/proj 实例。
            if not qs.get("v"):
                self.send_response(302)
                self.send_header("Location", path + "?v=" + stamp)
                self.send_header("Cache-Control", "no-store, max-age=0")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            v = qs["v"][0] or stamp
            if self._serve_text(path, v):
                return
        if path.endswith(".html"):
            if self._serve_text(path, stamp):
                return
        if path.endswith(".css"):
            if self._serve_text(path, stamp):
                return
        super().do_GET()

    def do_HEAD(self):
        path = urlsplit(self.path).path
        if path in ("/", "") and os.path.isfile(os.path.join(ROOT, "index.html")):
            path = "/index.html"
        if path.endswith((".js", ".mjs", ".html", ".css")):
            if self._serve_text(path, build_stamp()):
                return
        super().do_HEAD()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8080
    host = sys.argv[2] if len(sys.argv) > 2 else "127.0.0.1"
    httpd = ThreadingHTTPServer((host, port), partial(Handler, directory=ROOT))
    print("Music Studio Pro: http://%s:%d" % (host, port), flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
