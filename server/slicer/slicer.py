"""P2S Bridge slicer service: a tiny HTTP API around the Bambu Studio command line.

Runs inside the p2s-slicer container (only reachable from the P2S Bridge server container).

  GET  /health
  GET  /profiles?nozzle=0.4            -> {"processes": [...], "filaments": [...]}
  POST /slice?name=model.stl&nozzle=0.4&process=0.20mm Standard @BBL P2S
             &filament=Bambu PLA Basic @BBL P2S&support=0|1&project=0|1
       body: the model (.stl/.obj/.step/.3mf)  ->  sliced .gcode.3mf
       response header X-Slice-Result: JSON from Bambu Studio's result.json (url-encoded)
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BAMBU = "/opt/bambu/AppRun"
PROFILES = "/opt/bambu/resources/profiles/BBL"
MAX_BODY = 300 * 1024 * 1024
TIMEOUT = 15 * 60
NOZZLES = ("0.2", "0.4", "0.6", "0.8")
lock = threading.Lock()  # one slice at a time


def presets(kind, nozzle):
    """system presets of a kind ('process' / 'filament') usable on the P2S with this nozzle"""
    d = os.path.join(PROFILES, kind)
    out = []
    for f in sorted(os.listdir(d)):
        if not f.endswith(".json") or "@BBL P2S" not in f:
            continue
        name = f[:-5]
        m = re.search(r"@BBL P2S(?: ([0-9.]+) nozzle)?$", name)
        if not m:
            continue
        nz = m.group(1) or "0.4"
        if nz == nozzle:
            out.append(name)
    return out


def preset_file(kind, name):
    p = os.path.join(PROFILES, kind, name + ".json")
    if os.path.realpath(p).startswith(os.path.realpath(os.path.join(PROFILES, kind))) and os.path.isfile(p):
        return p
    raise ValueError(f"không có profile {kind}: {name}")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("slicer:", fmt % args, flush=True)

    def reply(self, code, body, ctype="application/json", headers=None):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        if u.path == "/health":
            return self.reply(200, {"ok": True, "busy": lock.locked()})
        if u.path == "/profiles":
            nz = q.get("nozzle", "0.4")
            if nz not in NOZZLES:
                return self.reply(400, {"error": "nozzle"})
            return self.reply(200, {"nozzle": nz, "processes": presets("process", nz), "filaments": presets("filament", nz)})
        self.reply(404, {"error": "not found"})

    def do_POST(self):
        u = urllib.parse.urlparse(self.path)
        if u.path != "/slice":
            return self.reply(404, {"error": "not found"})
        q = dict(urllib.parse.parse_qsl(u.query))
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self.reply(413, {"error": "file rỗng hoặc quá lớn"})
        name = os.path.basename(q.get("name", "model.stl")).replace("/", "_")
        ext = os.path.splitext(name)[1].lower()
        if ext not in (".stl", ".obj", ".step", ".stp", ".3mf"):
            return self.reply(400, {"error": "định dạng không hỗ trợ"})
        if not lock.acquire(timeout=1):
            return self.reply(409, {"error": "slicer đang bận với file khác"})
        work = tempfile.mkdtemp(prefix="slice-", dir="/work")
        try:
            src = os.path.join(work, "input" + ext)
            with open(src, "wb") as f:
                left = length
                while left > 0:
                    chunk = self.rfile.read(min(1 << 20, left))
                    if not chunk:
                        break
                    f.write(chunk)
                    left -= len(chunk)
            nozzle = q.get("nozzle", "0.4")
            if nozzle not in NOZZLES:
                raise ValueError("nozzle")
            machine = preset_file("machine", f"Bambu Lab P2S {nozzle} nozzle")
            cmd = [BAMBU, "--slice", "0", "--outputdir", work, "--export-3mf", "out.gcode.3mf"]
            use_project = q.get("project") == "1" and ext == ".3mf"
            if not use_project:
                process = q.get("process") or presets("process", nozzle)[0]
                preset_file("process", process)  # validate
                override = {
                    "type": "process", "name": "P2S Bridge", "inherits": process, "from": "User",
                    "compatible_printers": [f"Bambu Lab P2S {nozzle} nozzle"], "compatible_printers_condition": "",
                    "enable_support": "1" if q.get("support") == "1" else "0",
                }
                if q.get("support") == "1":
                    override["support_type"] = "tree(auto)"
                ov = os.path.join(work, "process.json")
                with open(ov, "w") as f:
                    json.dump(override, f)
                fil = preset_file("filament", q.get("filament") or f"Bambu PLA Basic @BBL P2S" + ("" if nozzle == "0.4" else f" {nozzle} nozzle"))
                cmd += ["--load-settings", f"{machine};{ov}", "--load-filaments", fil]
                if ext != ".3mf":
                    cmd += ["--arrange", "1", "--orient", "1"]
            cmd.append(src)
            env = dict(os.environ, HOME=work, XDG_RUNTIME_DIR=work)
            p = subprocess.run(cmd, cwd=work, env=env, capture_output=True, text=True, timeout=TIMEOUT)
            result = {}
            rp = os.path.join(work, "result.json")
            if os.path.exists(rp):
                with open(rp) as f:
                    result = json.load(f)
            out = os.path.join(work, "out.gcode.3mf")
            if p.returncode != 0 or not os.path.exists(out):
                err = result.get("error_string") or (p.stderr or p.stdout or "").strip().splitlines()[-1:] or ["slice lỗi"]
                return self.reply(422, {"error": err if isinstance(err, str) else err[0], "code": p.returncode})
            with open(out, "rb") as f:
                data = f.read()
            summary = {k: result.get(k) for k in ("error_string", "return_code", "layer_height")}
            plates = result.get("sliced_plates") or []
            if plates:
                summary["prediction"] = plates[0].get("total_predication") or plates[0].get("prediction")
                summary["weight"] = plates[0].get("total_weight") or plates[0].get("weight")
            self.reply(200, data, "application/octet-stream", {"X-Slice-Result": urllib.parse.quote(json.dumps(summary))})
        except subprocess.TimeoutExpired:
            self.reply(504, {"error": "slice quá lâu (>15 phút)"})
        except ValueError as e:
            self.reply(400, {"error": str(e)})
        finally:
            shutil.rmtree(work, ignore_errors=True)
            lock.release()


if __name__ == "__main__":
    os.makedirs("/work", exist_ok=True)
    print("P2S slicer service on :8470", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 8470), Handler).serve_forever()
