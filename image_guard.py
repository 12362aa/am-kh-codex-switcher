# -*- coding: utf-8 -*-
"""Am-Kh Image Guard — shrinks oversized inline images before forwarding to Abdo Proxy / Exo Switch."""
import base64
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

APP_NAME = "amkh-image-guard"
HOST = "127.0.0.1"
PORT = int(os.environ.get("AMKH_GUARD_PORT") or "8790")
EXO_PORT = int(os.environ.get("AMKH_GUARD_EXO_PORT") or "8791")
ABDO_PORT = int(os.environ.get("AMKH_GUARD_ABDO_PORT") or "8787")
MAX_IMAGE_BYTES = 950_000
TINY_PNG = ("data:image/png;base64,"
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
DATA_URL_RE = re.compile(r"^data:image/(png|jpeg|jpg|webp);base64,(.+)$", re.S | re.I)
LOG_FILE = Path(__file__).resolve().parent / "image-guard.log"
_FFMPEG = None


def log_line(msg):
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + msg + "\n")
        try:
            if LOG_FILE.stat().st_size > 1024 * 1024:
                LOG_FILE.write_text("", encoding="utf-8")
        except Exception:
            pass
    except Exception:
        pass


def find_ffmpeg():
    global _FFMPEG
    if _FFMPEG is not None:
        return _FFMPEG
    cands = [os.environ.get("AMKH_FFMPEG") or "", shutil.which("ffmpeg") or ""]
    try:
        winget = Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft" / "WinGet" / "Packages"
        if winget.exists():
            for p in winget.glob("Gyan.FFmpeg*/**/bin/ffmpeg.exe"):
                cands.append(str(p))
                break
    except Exception:
        pass
    for c in cands:
        if c and Path(c).is_file():
            _FFMPEG = c
            return c
    _FFMPEG = ""
    return ""


def compress_with_ffmpeg(raw, mime, workdir):
    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        return None
    key = str(abs(hash(raw)))
    ext = "png" if mime in ("png", "PNG") else "jpg"
    in_path = Path(workdir) / f"in-{key}.{ext}"
    out_path = Path(workdir) / f"out-{key}.jpg"
    in_path.write_bytes(raw)
    attempts = [(1600, "3"), (1280, "6"), (1024, "9")]
    for max_w, q in attempts:
        try:
            r = subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(in_path),
                 "-vf", f"scale='min({max_w},iw)':-2", "-q:v", q, str(out_path)],
                capture_output=True, timeout=45,
            )
            if r.returncode == 0 and out_path.exists():
                out = out_path.read_bytes()
                if len(out) <= MAX_IMAGE_BYTES:
                    return out
        except Exception:
            pass
    return None


def compress_with_powershell(raw, mime, workdir):
    ps = shutil.which("powershell.exe") or r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
    if not Path(ps).is_file():
        return None
    key = str(abs(hash(raw)))
    ext = "png" if mime.lower() == "png" else "jpg"
    in_path = Path(workdir) / f"ps-in-{key}.{ext}"
    out_path = Path(workdir) / f"ps-out-{key}.jpg"
    in_path.write_bytes(raw)
    script = r"""
param([string]$InPath,[string]$OutPath,[int]$MaxW,[int]$Quality)
Add-Type -AssemblyName System.Drawing
$img=[System.Drawing.Image]::FromFile($InPath)
try {
  $w=$img.Width; $h=$img.Height
  if($w -gt $MaxW){ $h=[int]([Math]::Round($h*($MaxW/[double]$w))); $w=$MaxW }
  $bmp=New-Object System.Drawing.Bitmap($w,$h)
  $g=[System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode=[System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode=[System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.DrawImage($img,0,0,$w,$h)
  $codec=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
  $ep=New-Object System.Drawing.Imaging.EncoderParameters(1)
  $ep.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[long]$Quality)
  $bmp.Save($OutPath,$codec,$ep)
  $g.Dispose(); $bmp.Dispose()
} finally { $img.Dispose() }
"""
    attempts = [(1600, 82), (1280, 72), (1024, 62)]
    for max_w, q in attempts:
        try:
            r = subprocess.run(
                [ps, "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script,
                 "-InPath", str(in_path), "-OutPath", str(out_path), "-MaxW", str(max_w), "-Quality", str(q)],
                capture_output=True, timeout=45,
            )
            if r.returncode == 0 and out_path.exists():
                out = out_path.read_bytes()
                if len(out) <= MAX_IMAGE_BYTES:
                    return out
        except Exception:
            pass
    return None


def shrink_data_url(url):
    m = DATA_URL_RE.match(url)
    if not m:
        return None
    mime = m.group(1).lower()
    try:
        raw = base64.b64decode(m.group(2))
    except Exception:
        return None
    if len(raw) <= MAX_IMAGE_BYTES:
        return None
    workdir = tempfile.mkdtemp(prefix="amkh-guard-")
    try:
        out = compress_with_ffmpeg(raw, mime, workdir)
        if out is None:
            out = compress_with_powershell(raw, mime, workdir)
        if out is not None and len(out) <= MAX_IMAGE_BYTES:
            log_line(f"compressed image {mime} {len(raw)} -> jpeg {len(out)} bytes")
            return "data:image/jpeg;base64," + base64.b64encode(out).decode("ascii")
        log_line(f"WARN could not compress image {mime} {len(raw)} bytes; replacing with placeholder")
        return TINY_PNG
    finally:
        shutil.rmtree(workdir, ignore_errors=True)


def rewrite_json_images(obj, stats):
    changed = False
    if isinstance(obj, dict):
        for k, v in list(obj.items()):
            if isinstance(v, str) and v.startswith("data:image/"):
                new = shrink_data_url(v)
                if new is not None:
                    obj[k] = new
                    stats["count"] += 1
                    changed = True
            else:
                nv, ch = rewrite_json_images(v, stats)
                if ch:
                    obj[k] = nv
                    changed = True
    elif isinstance(obj, list):
        for i, v in enumerate(obj):
            if isinstance(v, str) and v.startswith("data:image/"):
                new = shrink_data_url(v)
                if new is not None:
                    obj[i] = new
                    stats["count"] += 1
                    changed = True
            else:
                nv, ch = rewrite_json_images(v, stats)
                if ch:
                    obj[i] = nv
                    changed = True
    return obj, changed


def maybe_rewrite_body(body, content_type):
    if not body or "json" not in (content_type or "").lower() or b"data:image/" not in body:
        return body, 0
    try:
        obj = json.loads(body.decode("utf-8"))
    except Exception:
        return body, 0
    stats = {"count": 0}
    obj, changed = rewrite_json_images(obj, stats)
    if not changed:
        return body, 0
    out = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return out, stats["count"]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "AmKhImageGuard/1.0"

    def log_message(self, fmt, *args):
        pass

    def _json(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _read_body(self):
        te = (self.headers.get("Transfer-Encoding") or "").lower()
        if "chunked" in te:
            chunks = []
            while True:
                line = self.rfile.readline()
                if not line:
                    break
                size = int(line.strip().split(b";")[0], 16)
                if size == 0:
                    self.rfile.readline()
                    break
                chunks.append(self.rfile.read(size))
                self.rfile.read(2)
            return b"".join(chunks)
        length = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(length) if length > 0 else b""

    def _proxy(self, method):
        parsed = urlparse(self.path)
        path = parsed.path
        if path.startswith("/exo/"):
            upstream_port = EXO_PORT
            target_path = path[len("/exo"):]
        elif path.startswith("/abdo/"):
            upstream_port = ABDO_PORT
            target_path = path[len("/abdo"):]
        else:
            self._json(404, {"error": "not found"})
            return
        if parsed.query:
            target_path += "?" + parsed.query
        body = self._read_body() if method in ("POST", "PUT", "PATCH") else b""
        if body:
            body, n = maybe_rewrite_body(body, self.headers.get("Content-Type") or "")
            if n:
                log_line(f"rewrote {n} oversized image(s) on {path}")
        headers = {}
        skip = {"host", "content-length", "connection", "keep-alive", "proxy-authenticate",
                "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade"}
        for k, v in self.headers.items():
            if k.lower() in skip:
                continue
            headers[k] = v
        headers["Host"] = f"127.0.0.1:{upstream_port}"
        if method in ("POST", "PUT", "PATCH"):
            headers["Content-Length"] = str(len(body))
        headers["Connection"] = "close"
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=600)
            conn.request(method, target_path, body=body if method in ("POST", "PUT", "PATCH") else None, headers=headers)
            resp = conn.getresponse()
            no_body = method == "HEAD" or resp.status in (204, 304) or 100 <= resp.status < 200
            cl = resp.getheader("Content-Length")
            self.send_response_only(resp.status, resp.reason)
            hop = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
                   "te", "trailers", "transfer-encoding", "upgrade"}
            for k, v in resp.getheaders():
                lk = k.lower()
                if lk in hop or lk == "content-length":
                    continue
                self.send_header(k, v)
            if no_body:
                if cl is not None:
                    self.send_header("Content-Length", cl)
                self.send_header("Connection", "close")
                self.end_headers()
            elif cl is not None:
                self.send_header("Content-Length", cl)
                self.send_header("Connection", "close")
                self.end_headers()
                while True:
                    chunk = resp.read(8192)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    self.wfile.flush()
            else:
                self.send_header("Transfer-Encoding", "chunked")
                self.send_header("Connection", "close")
                self.end_headers()
                while True:
                    try:
                        chunk = resp.read1(8192)
                    except AttributeError:
                        chunk = resp.read(8192)
                    if not chunk:
                        break
                    self.wfile.write(f"{len(chunk):X}\r\n".encode("ascii") + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            try:
                self._json(502, {"error": f"image-guard upstream error: {e}"})
            except Exception:
                pass
        finally:
            try:
                if conn:
                    conn.close()
            except Exception:
                pass
            self.close_connection = True

    def do_GET(self):
        if urlparse(self.path).path == "/_guard/health":
            self._json(200, {"ok": True, "app": APP_NAME, "version": "1.0.0", "port": PORT})
            return
        self._proxy("GET")

    def do_POST(self):
        self._proxy("POST")

    def do_PUT(self):
        self._proxy("PUT")

    def do_PATCH(self):
        self._proxy("PATCH")

    def do_DELETE(self):
        self._proxy("DELETE")

    def do_HEAD(self):
        self._proxy("HEAD")

    def do_OPTIONS(self):
        self._proxy("OPTIONS")


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False


def ping(port=PORT, timeout=1.2):
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        conn.request("GET", "/_guard/health")
        r = conn.getresponse()
        raw = r.read().decode("utf-8", "replace")
        conn.close()
        j = json.loads(raw)
        return isinstance(j, dict) and j.get("app") == APP_NAME
    except Exception:
        return False


def main():
    server = None
    for p in range(PORT, PORT + 8):
        try:
            server = Server((HOST, p), Handler)
            break
        except OSError:
            if ping(p):
                return
    if server is None:
        raise RuntimeError("could not bind image guard port")
    try:
        server.serve_forever(poll_interval=0.25)
    except KeyboardInterrupt:
        pass
    finally:
        try:
            server.server_close()
        except Exception:
            pass


if __name__ == "__main__":
    main()
