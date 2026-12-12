#!/usr/bin/env python3
"""Memo Diary local AI server.

Accepts the same request format as the Gemini API
    POST /v1beta/models/{model}:generateContent
and answers it by running a terminal AI CLI — Devin (`devin -p`) or Claude Code
(`claude -p`) — returning a Gemini-style response. The web app tries this server
first and falls back to the Gemini API when it is not running.

    python3 server.py                              # Devin, http://127.0.0.1:8765
    python3 server.py --engine claude              # Claude Code instead of Devin
    python3 server.py --engine claude --model sonnet
    python3 server.py --engine devin --model <name>
    python3 server.py --lock                       # ignore the engine/model chosen in the app's Settings
    python3 server.py --port 9000
    python3 server.py --cmd "my-ai --print"        # any other CLI; the prompt is appended as the last argument
    python3 server.py --allow-origin "*"           # allow any web page (default: kappy.app + localhost)

Only one engine runs per request. The app's Settings can pick Devin or Claude
(and a model) per request; "Server default" uses the --engine/--model given here.

Only the Python standard library is used.
"""
import argparse
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_ORIGINS = ["https://memo-diary.kappy.app", "https://memo-diary.songaal.workers.dev"]
# terminal AI engines: base command (prompt appended last) and the flag that picks a model
ENGINES = {
    "devin": {"label": "Devin", "cmd": "devin -p", "model_flag": "--model"},
    "claude": {"label": "Claude Code", "cmd": "claude -p --output-format text", "model_flag": "--model"},
}
MODEL_OK = re.compile(r"^[\w.:/@\[\]-]{1,80}$")
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

ARGS = None


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def flatten_prompt(req: dict) -> str:
    """Turn a Gemini generateContent body into one plain-text prompt."""
    out = []
    si = req.get("systemInstruction") or req.get("system_instruction")
    if si:
        text = "\n".join(p.get("text", "") for p in si.get("parts", []) if isinstance(p, dict))
        if text.strip():
            out.append("[Instructions]\n" + text.strip())
    contents = req.get("contents") or []
    multi = len(contents) > 1
    for c in contents:
        text = "\n".join(p.get("text", "") for p in c.get("parts", []) if isinstance(p, dict))
        if not text.strip():
            continue
        if multi:
            out.append(f"[{c.get('role', 'user')}]\n{text.strip()}")
        else:
            out.append(text.strip())
    gc = req.get("generationConfig") or req.get("generation_config") or {}
    schema = gc.get("responseSchema") or gc.get("responseJsonSchema")
    if gc.get("responseMimeType") == "application/json" or schema:
        rule = "Reply with ONLY one JSON object: no markdown fences, no extra text, do not run tools or edit files."
        if schema:
            rule += "\nThe JSON must follow this schema:\n" + json.dumps(schema, ensure_ascii=False)
        out.append(rule)
    return "\n\n".join(out)


def extract_json(text: str) -> str:
    """Pull the JSON object out of CLI output (fences, logs or prose around it)."""
    t = ANSI.sub("", text).strip()
    m = re.search(r"```(?:json)?\s*(\{.*\})\s*```", t, re.S)
    if m:
        t = m.group(1)
    start = t.find("{")
    while start != -1:
        depth, in_str, esc = 0, False, False
        for i in range(start, len(t)):
            ch = t[i]
            if in_str:
                if esc:
                    esc = False
                elif ch == "\\":
                    esc = True
                elif ch == '"':
                    in_str = False
            elif ch == '"':
                in_str = True
            elif ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
                if depth == 0:
                    cand = t[start:i + 1]
                    try:
                        json.loads(cand)
                        return cand
                    except ValueError:
                        break
        start = t.find("{", start + 1)
    return t


def installed(exe: str) -> bool:
    return shutil.which(exe) is not None or os.path.exists(exe)


def engine_cmd(engine: str, model: str) -> list:
    """Command line for one request (without the prompt)."""
    if ARGS.cmd:  # custom command: engine/model choices do not apply
        return shlex.split(ARGS.cmd)
    e = ENGINES[engine]
    cmd = shlex.split(ARGS.engine_cmd.get(engine) or e["cmd"])
    if model:
        cmd += [e["model_flag"], model]
    return cmd


def describe(engine: str, model: str) -> str:
    if ARGS.cmd:
        return ARGS.cmd
    return ENGINES[engine]["label"] + (f" · {model}" if model else "")


def pick(headers) -> tuple:
    """Engine + model for a request: the app's choice (X-Memo-Engine / X-Memo-Model) unless --lock."""
    engine, model = ARGS.engine, ARGS.model
    if ARGS.lock or ARGS.cmd:
        return engine, model
    want = (headers.get("X-Memo-Engine") or "").strip().lower()
    if want and want != "auto":
        if want not in ENGINES:
            raise ValueError(f"Unknown engine '{want}' (use devin or claude)")
        if want != engine:
            model = ""  # the startup model belongs to the startup engine
        engine = want
    m = (headers.get("X-Memo-Model") or "").strip()
    if m:
        if not MODEL_OK.match(m):
            raise ValueError("Invalid model name: " + m[:80])
        model = m
    return engine, model


def run_cli(prompt: str, engine: str, model: str) -> str:
    cmd = engine_cmd(engine, model) + [prompt]
    with tempfile.TemporaryDirectory(prefix="memo-ai-") as cwd:  # keep the CLI away from real files
        p = subprocess.run(cmd, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=ARGS.timeout)
    if p.returncode != 0 and not p.stdout.strip():
        raise RuntimeError((p.stderr or f"exit code {p.returncode}").strip()[-800:])
    return ANSI.sub("", p.stdout).strip()


class Handler(BaseHTTPRequestHandler):
    server_version = "PllayAI/1.1"

    def log_message(self, fmt, *a):
        pass

    # ---- CORS (incl. Chrome private/local network access preflight)
    def origin_ok(self):
        origin = self.headers.get("Origin")
        if not origin:
            return None, True  # curl / same machine tools
        if "*" in ARGS.allow_origin or origin in ARGS.allow_origin:
            return origin, True
        if re.match(r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$", origin):
            return origin, True
        return origin, False

    def cors(self, origin):
        if origin:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "content-type, x-goog-api-key, authorization, x-memo-engine, x-memo-model")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")

    def send_json(self, code, data, origin=None):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.cors(origin)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def error(self, code, msg, origin=None):
        status = {400: "INVALID_ARGUMENT", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 504: "DEADLINE_EXCEEDED"}.get(code, "INTERNAL")
        self.send_json(code, {"error": {"code": code, "message": msg, "status": status}}, origin)

    def do_OPTIONS(self):
        origin, ok = self.origin_ok()
        self.send_response(204 if ok else 403)
        if ok:
            self.cors(origin)
        self.end_headers()

    def do_GET(self):
        origin, ok = self.origin_ok()
        if not ok:
            return self.error(403, "Origin not allowed: " + str(origin))
        path = self.path.split("?")[0]
        if path in ("/", "/health"):
            return self.send_json(200, {
                "ok": True, "engine": describe(ARGS.engine, ARGS.model),
                "default": {"engine": ARGS.engine, "model": ARGS.model}, "locked": bool(ARGS.lock or ARGS.cmd),
                "installed": {k: installed(shlex.split(ARGS.engine_cmd.get(k) or v["cmd"])[0]) for k, v in ENGINES.items()},
            }, origin)
        if path == "/v1beta/models":
            return self.send_json(200, {"models": [{"name": "models/local-cli", "displayName": describe(ARGS.engine, ARGS.model),
                                                    "supportedGenerationMethods": ["generateContent"]}]}, origin)
        self.error(404, "Not found", origin)

    def do_POST(self):
        origin, ok = self.origin_ok()
        if not ok:
            return self.error(403, "Origin not allowed: " + str(origin))
        m = re.match(r"^/v1(?:beta)?/models/([^/:]+):generateContent$", self.path.split("?")[0])
        if not m:
            return self.error(404, "Use POST /v1beta/models/{model}:generateContent", origin)
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        except ValueError:
            return self.error(400, "Body is not valid JSON", origin)
        prompt = flatten_prompt(req)
        if not prompt:
            return self.error(400, "Empty prompt", origin)
        try:
            engine, model = pick(self.headers)
        except ValueError as e:
            return self.error(400, str(e), origin)
        exe = engine_cmd(engine, model)[0]
        if not installed(exe):
            return self.error(500, f"{describe(engine, '')} is not installed on this computer ('{exe}' not on PATH)", origin)
        name = describe(engine, model)
        gc = req.get("generationConfig") or {}
        want_json = gc.get("responseMimeType") == "application/json" or bool(gc.get("responseSchema"))
        t0 = time.time()
        log(f"→ {name}  {len(prompt)} chars")
        try:
            text = run_cli(prompt, engine, model)
        except subprocess.TimeoutExpired:
            return self.error(504, f"{name} took longer than {ARGS.timeout}s", origin)
        except FileNotFoundError:
            return self.error(500, f"Command not found: {exe}", origin)
        except Exception as e:  # noqa: BLE001
            log("✗", e)
            return self.error(500, str(e), origin)
        if want_json:
            text = extract_json(text)
        log(f"← {len(text)} chars in {time.time() - t0:.1f}s")
        self.send_json(200, {
            "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": "STOP", "index": 0}],
            "modelVersion": "local:" + name,
        }, origin)


def main():
    global ARGS
    ap = argparse.ArgumentParser(description="Gemini-compatible local AI server for Memo Diary")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=int(os.environ.get("MEMO_AI_PORT", 8765)))
    ap.add_argument("--engine", choices=list(ENGINES), default=os.environ.get("MEMO_AI_ENGINE", "devin"),
                    help="terminal AI to run: devin or claude (default: devin)")
    ap.add_argument("--model", default=os.environ.get("MEMO_AI_MODEL", ""),
                    help="model for the engine, e.g. sonnet / opus / haiku for claude (default: the CLI's own default)")
    ap.add_argument("--lock", action="store_true", help="always use --engine/--model, ignore the app's choice")
    ap.add_argument("--devin-cmd", default="", help='override the Devin command (default: "devin -p")')
    ap.add_argument("--claude-cmd", default="", help='override the Claude command (default: "claude -p --output-format text")')
    ap.add_argument("--cmd", default=os.environ.get("MEMO_AI_CMD", ""),
                    help="any other command instead of an engine; the prompt is added as the last argument")
    ap.add_argument("--timeout", type=int, default=180, help="seconds to wait for the command")
    ap.add_argument("--exit-with", type=int, default=0, metavar="PID",
                    help="quit when this process ends (used by the Pllay Mac app)")
    ap.add_argument("--allow-origin", action="append", default=[],
                    help="web origin allowed to call this server (repeatable, '*' for any)")
    ARGS = ap.parse_args()
    ARGS.allow_origin = ARGS.allow_origin or DEFAULT_ORIGINS
    ARGS.engine_cmd = {"devin": ARGS.devin_cmd, "claude": ARGS.claude_cmd}
    if ARGS.model and not MODEL_OK.match(ARGS.model):
        ap.error("invalid --model")
    exe = engine_cmd(ARGS.engine, ARGS.model)[0]
    if not installed(exe):
        print(f"warning: '{exe}' not found on PATH — requests will fail until it is installed", file=sys.stderr)
    srv = ThreadingHTTPServer((ARGS.host, ARGS.port), Handler)
    if ARGS.exit_with:
        import threading

        def watch(pid):
            while True:
                time.sleep(2)
                gone = os.getppid() != pid  # re-parented: the app is gone (or a zombie)
                if not gone:
                    try:
                        os.kill(pid, 0)
                    except ProcessLookupError:
                        gone = True
                    except PermissionError:
                        pass
                if gone:
                    try:
                        log("Pllay app closed — bye")
                    except Exception:  # noqa: BLE001  (stdout went away with the app)
                        pass
                    os._exit(0)
        threading.Thread(target=watch, args=(ARGS.exit_with,), daemon=True).start()
    found = ", ".join(v["label"] for k, v in ENGINES.items() if installed(shlex.split(ARGS.engine_cmd.get(k) or v["cmd"])[0])) or "none"
    log(f"Pllay AI server on http://{ARGS.host}:{ARGS.port}  (default: {describe(ARGS.engine, ARGS.model)}{', locked' if ARGS.lock or ARGS.cmd else ''})")
    log("installed engines:", found)
    log("allowed origins:", ", ".join(ARGS.allow_origin), "+ localhost")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        log("bye")


if __name__ == "__main__":
    main()
