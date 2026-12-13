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

Claude requests run as sessions, so a follow-up question resumes the same session ID.
GET /log?since=N returns what the CLI is doing right now (the app's "View Log").

Only one engine runs per request. The app's Settings can pick Devin or Claude
(and a model) per request; "Server default" uses the --engine/--model given here.

Only the Python standard library is used.
"""
import argparse
import collections
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_ORIGINS = ["https://memo.kappy.app", "https://memo-diary.songaal.workers.dev"]
# terminal AI engines: base command (prompt appended last) and the flag that picks a model
ENGINES = {
    "devin": {"label": "Devin", "cmd": "devin -p", "model_flag": "--model"},
    "claude": {"label": "Claude Code", "cmd": "claude -p", "model_flag": "--model"},
}
# Claude runs in one fixed, otherwise empty folder: sessions can only be resumed from the folder that made them.
WORKDIR = os.path.join(os.path.expanduser("~"), ".pllay", "ai-workspace")
SESSION_OK = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$")  # must not look like a command-line flag
UUID_OK = re.compile(r"^[0-9a-fA-F-]{36}$")
DEVIN_MAP = os.path.join(WORKDIR, "devin-sessions.json")  # Devin session ID -> the folder it was started in
DEVIN_LOCK = threading.Lock()
MODEL_OK = re.compile(r"^[\w.:/@\[\]-]{1,80}$")
ANSI = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")

ARGS = None


LOG = collections.deque(maxlen=1000)  # (number, line) kept in memory for GET /log
LOG_LOCK = threading.Lock()
log_count = 0
request_count = 0


def note(*a):
    """A line for the app's "View Log" only (CLI output can hold diary text, so it is not printed)."""
    global log_count
    with LOG_LOCK:
        log_count += 1
        LOG.append((log_count, time.strftime("%H:%M:%S") + " " + " ".join(str(x) for x in a)))


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)
    note(*a)


def next_tag() -> str:
    global request_count
    with LOG_LOCK:
        request_count += 1
        return f"#{request_count}"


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


def stream(cmd: list, cwd: str, on_line, tag: str):
    """Run the CLI, handing each output line to on_line as it arrives."""
    p = subprocess.Popen(cmd, cwd=cwd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         text=True, encoding="utf-8", errors="replace")
    out, err, late = [], [], threading.Event()

    def read_err():
        for line in p.stderr:
            err.append(line)
            note(tag, "stderr:", ANSI.sub("", line).rstrip())

    def kill():
        late.set()
        p.kill()

    t = threading.Thread(target=read_err, daemon=True)
    t.start()
    timer = threading.Timer(ARGS.timeout, kill)
    timer.start()
    try:
        for line in p.stdout:
            out.append(line)
            on_line(line.rstrip("\n"))
        p.wait()
        t.join(5)
    finally:
        timer.cancel()
    if late.is_set():
        raise subprocess.TimeoutExpired(cmd, ARGS.timeout)
    return p.returncode, "".join(out), "".join(err)


class ClaudeEvents:
    """Turns `--output-format stream-json` events into readable log lines and keeps the result."""

    def __init__(self, tag: str):
        self.tag, self.buf, self.result, self.model = tag, "", None, ""

    def flush(self):
        if self.buf.strip():
            note(self.tag, " ", self.buf.strip())
        self.buf = ""

    def __call__(self, line: str):
        try:
            ev = json.loads(line)
            kind = ev.get("type")
        except (ValueError, AttributeError):
            return note(self.tag, line)
        if kind == "system" and ev.get("subtype") == "init":
            self.model = str(ev.get("model") or "")
            note(self.tag, f"started · model {ev.get('model')} · session {ev.get('session_id')}")
        elif kind == "system" and ev.get("subtype") == "api_retry":
            note(self.tag, f"API retry {ev.get('attempt')}/{ev.get('max_retries')} ({ev.get('error')})")
        elif kind == "stream_event":
            e = ev.get("event") or {}
            if e.get("type") == "content_block_start":
                block = e.get("content_block") or {}
                note(self.tag, {"thinking": "thinking…", "text": "writing…"}.get(block.get("type"), f"{block.get('type')} {block.get('name', '')}"))
            elif e.get("type") == "content_block_delta":
                d = e.get("delta") or {}
                self.buf += d.get("text") or d.get("thinking") or ""
                if "\n" in self.buf or len(self.buf) >= 90:
                    self.flush()
            elif e.get("type") == "content_block_stop":
                self.flush()
        elif kind == "result":
            self.result = ev


def run_claude(prompt: str, model: str, session: list, tag: str):
    """One `claude -p` run; session is ["--session-id", new] or ["--resume", old]. Returns (text, session ID)."""
    cmd = engine_cmd("claude", model) + ["--output-format", "stream-json", "--verbose", "--include-partial-messages"] + session + [prompt]
    os.makedirs(WORKDIR, exist_ok=True)
    events = ClaudeEvents(tag)
    code, out, err = stream(cmd, WORKDIR, events, tag)
    events.flush()
    r = events.result
    if not r or r.get("is_error"):
        msg = (r or {}).get("result") or "; ".join(map(str, (r or {}).get("errors") or [])) or err or out or f"exit code {code}"
        raise RuntimeError(str(msg).strip()[-800:])
    return str(r.get("result") or "").strip(), r.get("session_id") or session[1], events.model


def devin_map() -> dict:
    try:
        with open(DEVIN_MAP, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def read_export(path: str):
    """(session_id, model) from a `devin --export` file (ATIF); the file is removed (it holds the conversation)."""
    sid, model = "", ""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        os.remove(path)
        sid = str(data.get("session_id") or "")
        # the newest agent step says what answered; agent.model_name is the session's model
        steps = [x.get("model_name") for x in data.get("steps") or [] if x.get("source") == "agent" and x.get("model_name")]
        model = str(steps[-1] if steps else (data.get("agent") or {}).get("model_name") or "")
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return (sid if SESSION_OK.match(sid) else None), model


def devin_export(before: list, after: list, export: str, cwd: str, on_line, tag: str):
    """Runs devin with --export; again without it on a Devin version that doesn't have the flag."""
    code, out, err = stream(before + ["--export", export] + after, cwd, on_line, tag)
    if code != 0 and not out.strip() and "export" in err:
        code, out, err = stream(before + after, cwd, on_line, tag)
    return code, out, err


def devin_session(cwd: str, tag: str):
    """ID of the newest Devin session started in this folder (`devin ls` lists per folder), or None."""
    cmd = shlex.split(ENGINES["devin"]["cmd"])[:1] + ["ls", "--format", "json"]
    try:
        code, out, _ = stream(cmd, cwd, lambda line: None, tag)
        data = json.loads(ANSI.sub("", out))
        rows = data.get("sessions", []) if isinstance(data, dict) else data
        rows = sorted((r for r in rows if r.get("id")), key=lambda r: str(r.get("last_activity_at", "")))
        sid = str(rows[-1]["id"]) if rows else ""
        if SESSION_OK.match(sid):
            return sid
        note(tag, f"devin ls listed no usable session (exit {code}): {out.strip()[:300]}")
    except (OSError, ValueError, AttributeError, TypeError, subprocess.TimeoutExpired) as e:
        note(tag, "could not read the Devin session ID:", str(e)[:300])
    return None


def run_devin(prompt: str, model: str, resume: str, resume_prompt: str, tag: str):
    """A conversation gets its own folder, so its session can be found and resumed later."""
    on_line = lambda line: note(tag, ANSI.sub("", line))
    base = shlex.split(ENGINES["devin"]["cmd"])[:1]
    extra = [ENGINES["devin"]["model_flag"], model] if model else []
    name = devin_map().get(resume) if resume else None
    cwd = os.path.join(WORKDIR, "devin", os.path.basename(name)) if name else ""
    if cwd and os.path.isdir(cwd):
        note(tag, "resuming Devin session", resume)
        export = os.path.join(cwd, "export.json")
        code, out, err = devin_export(base, ["-r", resume] + extra + ["-p", "--", resume_prompt], export, cwd, on_line, tag)
        if code == 0 and out.strip():
            return ANSI.sub("", out).strip(), resume, read_export(export)[1]
        note(tag, f"could not resume ({(err or out).strip()[-300:] or code}); starting a new session with the whole conversation")
    name = uuid.uuid4().hex
    cwd = os.path.join(WORKDIR, "devin", name)
    os.makedirs(cwd)
    export = os.path.join(cwd, "export.json")  # print mode shows no session ID; the exported transcript has it
    code, out, err = devin_export(base, engine_cmd("devin", model)[1:] + [prompt], export, cwd, on_line, tag)
    if code != 0 and not out.strip():
        raise RuntimeError((err or f"exit code {code}").strip()[-800:])
    sid, used = read_export(export)
    sid = sid or devin_session(cwd, tag)
    if sid:
        note(tag, "Devin session", sid)
        with DEVIN_LOCK:
            data = devin_map()
            data[sid] = name
            with open(DEVIN_MAP, "w", encoding="utf-8") as f:
                json.dump(data, f)
    return ANSI.sub("", out).strip(), sid, used


def run_cli(prompt: str, engine: str, model: str, chat: bool, resume: str, resume_prompt: str, tag: str):
    """Returns (text, session ID or None, model the CLI says it used or ""). Custom commands have no sessions."""
    custom = ARGS.cmd or ARGS.engine_cmd.get(engine)
    if engine == "devin" and chat and not custom:
        return run_devin(prompt, model, resume, resume_prompt, tag)
    if engine == "claude" and not custom:
        if resume and UUID_OK.match(resume):
            note(tag, "resuming session", resume)
            try:
                return run_claude(resume_prompt, model, ["--resume", resume], tag)
            except RuntimeError as e:  # e.g. the session was made on another computer
                note(tag, f"could not resume ({e}); starting a new session with the whole conversation")
        sid = str(uuid.uuid4())
        note(tag, "new session", sid, "in", WORKDIR)
        return run_claude(prompt, model, ["--session-id", sid], tag)
    used = ""
    on_line = lambda line: note(tag, ANSI.sub("", line))
    with tempfile.TemporaryDirectory(prefix="memo-ai-") as cwd:  # keep the CLI away from real files
        if engine == "devin" and not custom:  # one-off request: the export only tells which model answered
            export = os.path.join(cwd, "export.json")
            code, out, err = devin_export(shlex.split(ENGINES["devin"]["cmd"])[:1], engine_cmd("devin", model)[1:] + [prompt], export, cwd, on_line, tag)
            used = read_export(export)[1]
        else:
            code, out, err = stream(engine_cmd(engine, model) + [prompt], cwd, on_line, tag)
    if code != 0 and not out.strip():
        raise RuntimeError((err or f"exit code {code}").strip()[-800:])
    return ANSI.sub("", out).strip(), None, used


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
        self.send_header("Access-Control-Allow-Headers", "content-type, x-goog-api-key, authorization, x-memo-engine, x-memo-model, x-memo-session")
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
                "ok": True, "engine": describe(ARGS.engine, ARGS.model), "sessions": True,
                "default": {"engine": ARGS.engine, "model": ARGS.model}, "locked": bool(ARGS.lock or ARGS.cmd),
                "installed": {k: installed(shlex.split(ARGS.engine_cmd.get(k) or v["cmd"])[0]) for k, v in ENGINES.items()},
            }, origin)
        if path == "/log":
            # a page that points its own domain at 127.0.0.1 sends that domain as Host: don't show it the log
            host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
            if ARGS.host == "127.0.0.1" and host not in ("127.0.0.1", "localhost"):
                return self.error(403, "Host not allowed", origin)
            m = re.search(r"[?&]since=(\d+)", self.path)
            since = int(m.group(1)) if m else 0
            with LOG_LOCK:
                if since > log_count:  # the server was restarted
                    since = 0
                lines = [text for n, text in LOG if n > since]
                return self.send_json(200, {"lines": lines, "next": log_count}, origin)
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
        resume = (self.headers.get("X-Memo-Session") or "").strip()
        chat = bool(resume)  # "new" or a session ID: a conversation that may get follow-ups
        if resume == "new" or not SESSION_OK.match(resume):
            resume = ""
        # a resumed session already holds the conversation, so it only needs the newest message
        resume_prompt = flatten_prompt({**req, "contents": (req.get("contents") or [])[-1:]}) if resume else ""
        tag = next_tag()
        log(f"{tag} → {name}  {len(resume_prompt or prompt)} chars")
        try:
            text, session_id, used = run_cli(prompt, engine, model, chat, resume, resume_prompt, tag)
        except subprocess.TimeoutExpired:
            log(f"{tag} ✗ timed out after {ARGS.timeout}s")
            return self.error(504, f"{name} took longer than {ARGS.timeout}s", origin)
        except FileNotFoundError:
            return self.error(500, f"Command not found: {exe}", origin)
        except Exception as e:  # noqa: BLE001
            log(tag, "✗", e)
            return self.error(500, str(e), origin)
        if want_json:
            text = extract_json(text)
        log(f"{tag} ← {len(text)} chars in {time.time() - t0:.1f}s")
        self.send_json(200, {
            "candidates": [{"content": {"role": "model", "parts": [{"text": text}]}, "finishReason": "STOP", "index": 0}],
            "modelVersion": "local:" + name,
            **({"resolvedModel": used} if used else {}),
            **({"sessionId": session_id, "sessionEngine": engine} if session_id else {}),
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
