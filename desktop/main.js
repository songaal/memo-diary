// Pllay for Mac — Electron shell around the web app (https://memo.kappy.app).
// Same account and data as the web; adds a Mac window/menu, Google sign-in through the browser (pllay:// handoff),
// and runs the terminal AI (devin -p / claude -p) directly; a browser can't, so the web version uses Gemini.
const { app, BrowserWindow, Menu, shell, ipcMain, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

// The web app — only memo.kappy.app (PLLAY_URL overrides it for development).
const APP_URL = (process.env.PLLAY_URL || 'https://memo.kappy.app').replace(/\/+$/, '');
const ORIGIN = new URL(APP_URL).origin;
const PROTOCOL = 'pllay';

// ---------- config (userData/config.json) ----------
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
let config = { bounds: null, maximized: false, ai: { engine: 'claude' } };
function loadConfig() {
  try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) }; } catch {}
  if (!config.ai || !['devin', 'claude'].includes(config.ai.engine)) config.ai = { engine: 'claude' };
  delete config.appUrl; // 1.1.1 could remember workers.dev — no longer used
}
function saveConfig() { try { fs.writeFileSync(CONFIG_FILE(), JSON.stringify(config, null, 2)); } catch {} }

// ---------- single instance + pllay:// links ----------
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient(PROTOCOL);

let win = null;
// Google sign-in through the browser: every "Sign in with Google" click issues a state (valid 10 min); the browser
// sends pllay://auth?code&state back. Any still-valid state is accepted (several tabs/clicks are fine), and a code
// that already arrived (the link can fire twice) is ignored instead of being reported as an error.
const loginStates = new Map(); // state → expires
const usedCodes = new Set();
let queuedUrl = null;

function handleUrl(raw) {
  if (!win) { queuedUrl = raw; return; }
  let u; try { u = new URL(raw); } catch { return; }
  if (u.protocol !== PROTOCOL + ':') return;
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
  if (u.hostname !== 'auth') return;
  const code = u.searchParams.get('code') || '', state = u.searchParams.get('state') || '';
  if (!code || usedCodes.has(code)) return; // duplicate delivery of a link we already used
  for (const [st, until] of loginStates) if (Date.now() > until) loginStates.delete(st);
  if (!loginStates.has(state)) {
    console.error(`[pllay] sign-in link refused: state ${loginStates.size ? 'does not match' : 'none pending'}`);
    dialog.showMessageBox(win, { type: 'warning', message: 'This sign-in link is not for this window or has expired.',
      detail: loginStates.size ? 'Use the browser tab that opened from your latest "Sign in with Google" click, or click it again.' : 'Click "Sign in with Google in your browser" in Pllay and try again.' });
    return;
  }
  loginStates.clear(); usedCodes.add(code);
  win.webContents.send('pllay:auth', code);
}
app.on('open-url', (e, url) => { e.preventDefault(); handleUrl(url); }); // macOS
app.on('second-instance', (_e, argv) => { // Windows / Linux
  const url = argv.find((a) => a.startsWith(PROTOCOL + '://'));
  if (url) handleUrl(url); else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

ipcMain.handle('pllay:open-login', () => {
  const state = crypto.randomBytes(24).toString('base64url');
  loginStates.set(state, Date.now() + 10 * 60 * 1000);
  shell.openExternal(`${APP_URL}/?desktop-login=${state}`);
});
ipcMain.handle('pllay:retry', () => loadApp());

// Load the web app. Brief network errors are retried; if the Mac's DNS can't find the address (some DNS servers
// don't know newer domains — Chrome often gets around that with secure DNS), retry once via DNS-over-HTTPS.
// Still failing → offline page with the error.
let loading = false, secureDns = false;
const DNS_ERRORS = new Set(['ERR_NAME_NOT_RESOLVED', 'ERR_NAME_RESOLUTION_FAILED', 'ERR_DNS_TIMED_OUT']);
function useSecureDns() {
  if (secureDns) return false;
  try {
    app.configureHostResolver({ secureDnsMode: 'secure', secureDnsServers: ['https://cloudflare-dns.com/dns-query', 'https://dns.google/dns-query'] });
    secureDns = true; console.error('[pllay] switched to secure DNS (DNS-over-HTTPS)'); return true;
  } catch (e) { console.error('[pllay] secure DNS not available: ' + e.message); return false; }
}
async function loadApp() {
  if (!win || loading) return;
  loading = true;
  let last = null;
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      try { await win.loadURL(APP_URL); return; }
      catch (e) {
        if (e.code === 'ERR_ABORTED') return; // replaced by another navigation
        last = e; console.error(`[pllay] could not load ${APP_URL}: ${e.errno} ${e.code}`);
        if (DNS_ERRORS.has(e.code) && useSecureDns()) continue;
        if (attempt >= 2 || !win) break;
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
    await win.loadFile(path.join(__dirname, 'offline.html'), { query: { code: String(last.errno ?? ''), desc: String(last.code || last.message) + (secureDns ? ' · tried secure DNS' : ''), url: APP_URL } }).catch(() => {});
  } finally { loading = false; }
}

// ---------- window ----------
function createWindow() {
  const b = config.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1280, height: b.height || 820, x: b.x, y: b.y, minWidth: 720, minHeight: 480,
    title: 'Pllay', show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1d' : '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, spellcheck: true },
  });
  if (config.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  const saveBounds = () => { if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) config.bounds = win.getBounds(); config.maximized = win.isMaximized(); };
  win.on('resize', saveBounds); win.on('move', saveBounds);
  win.on('close', () => { saveBounds(); saveConfig(); });
  win.on('closed', () => { win = null; });

  // stay on the app's site; everything else opens in the default browser
  const isApp = (url) => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:|^mailto:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (isApp(url) || url.startsWith('file:')) return;
    e.preventDefault(); if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
  });
  // a later failure (e.g. ⌘R while offline) → go through the addresses again
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 /* aborted */ || loading || !isApp(url)) return;
    setTimeout(loadApp, 100);
  });
  loadApp();
  if (queuedUrl) { const u = queuedUrl; queuedUrl = null; win.webContents.once('did-finish-load', () => handleUrl(u)); }
}

// ---------- terminal AI: run devin / claude directly ----------
// The web app calls window.pllayDesktop.ai({ body, engine, model }) with a Gemini-style request body;
// we flatten it into one prompt, run `devin -p` or `claude -p` and hand back the text.
const ENGINES = {
  devin: { label: 'Devin', exe: 'devin', args: ['-p'] },
  claude: { label: 'Claude', exe: 'claude', args: ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'] },
};
const DEFAULT_MODEL = { claude: 'haiku', devin: '' }; // when no model is set in Settings → AI
// The prompt must follow `--`: after `-p --model X`, Devin reads a bare argument as [PATH] and refuses it with --print.
const devinArgs = (model, prompt) => [...(model ? ['--model', model] : []), ...ENGINES.devin.args, '--', prompt];
const MODEL_OK = /^[\w.:/@[\]-]{1,80}$/;
const AI_TIMEOUT = 180000;
const logFile = () => path.join(app.getPath('userData'), 'ai.log');
let shellEnv = null, aiBusy = 0, aiLast = '';

// "View Log" in the app: the last lines, in memory. ai.log on disk keeps only the summaries (no diary text).
const liveLog = []; let logCount = 0, requestCount = 0;
function aiNote(line) { liveLog.push({ n: ++logCount, text: `${new Date().toTimeString().slice(0, 8)} ${line}` }); if (liveLog.length > 1000) liveLog.shift(); }
function aiLog(line) { aiNote(line); try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(11, 19)} ${line}\n`); } catch {} }
// Apps opened from Finder get a bare PATH, so read the login shell's environment once (finds devin / claude).
function loginEnv() {
  if (shellEnv || process.platform === 'win32') return Promise.resolve(shellEnv || process.env);
  const sh = process.env.SHELL || '/bin/zsh', mark = '__PLLAY_ENV__';
  return new Promise((resolve) => {
    execFile(sh, ['-ilc', `echo -n ${mark}; env; echo -n ${mark}`], { timeout: 6000, env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } }, (err, out) => {
      const env = { ...process.env };
      const part = String(out || '').split(mark)[1];
      if (part) for (const line of part.split('\n')) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1); }
      env.PATH = [env.PATH, process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', path.join(app.getPath('home'), '.local/bin')].filter(Boolean).join(path.delimiter);
      shellEnv = env; resolve(env);
    });
  });
}
function findExe(name, env) {
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, name);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch {}
  }
  return null;
}
async function installed() {
  const env = await loginEnv();
  return Object.fromEntries(Object.entries(ENGINES).map(([k, e]) => [k, !!findExe(e.exe, env)]));
}

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
function flattenPrompt(req) { // Gemini generateContent body → one plain-text prompt
  const out = [], text = (parts) => (parts || []).map((p) => (p && p.text) || '').join('\n').trim();
  const si = req.systemInstruction || req.system_instruction;
  if (si && text(si.parts)) out.push('[Instructions]\n' + text(si.parts));
  const contents = req.contents || [];
  for (const c of contents) { const t = text(c.parts); if (t) out.push(contents.length > 1 ? `[${c.role || 'user'}]\n${t}` : t); }
  const gc = req.generationConfig || req.generation_config || {};
  const schema = gc.responseSchema || gc.responseJsonSchema;
  if (gc.responseMimeType === 'application/json' || schema) {
    let rule = 'Reply with ONLY one JSON object: no markdown fences, no extra text, do not run tools or edit files.';
    if (schema) rule += '\nThe JSON must follow this schema:\n' + JSON.stringify(schema);
    out.push(rule);
  }
  return out.join('\n\n');
}
function extractJson(raw) { // the JSON object inside CLI output (fences, logs or prose around it)
  let t = raw.replace(ANSI, '').trim();
  const m = t.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/); if (m) t = m[1];
  for (let start = t.indexOf('{'); start !== -1; start = t.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < t.length; i++) {
      const ch = t[i];
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; }
      else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { const cand = t.slice(start, i + 1); try { JSON.parse(cand); return cand; } catch { break; } }
    }
  }
  return t;
}
function engineFor(req) {
  let engine = req.engine && req.engine !== 'auto' ? req.engine : config.ai.engine;
  if (!ENGINES[engine]) throw new Error(`Unknown engine "${engine}" (use devin or claude)`);
  const model = (req.engine && req.engine !== 'auto' && req.model) || DEFAULT_MODEL[engine] || ''; // empty = haiku for Claude
  if (model && !MODEL_OK.test(model)) throw new Error('Invalid model name');
  return { engine, model, label: ENGINES[engine].label + (model ? ' · ' + model : '') };
}
const SESSION_OK = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/; // must not look like a command-line flag
const UUID_OK = /^[0-9a-fA-F-]{36}$/;
// Run the CLI, handing each output line to onLine as it arrives.
function stream(exe, args, opts, onLine, tag, label) {
  return new Promise((resolve, reject) => {
    const p = spawn(exe, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', rest = '', late = false;
    const timer = setTimeout(() => { late = true; p.kill('SIGKILL'); }, AI_TIMEOUT);
    p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d) => { out += d; rest += d; const lines = rest.split('\n'); rest = lines.pop(); lines.forEach(onLine); });
    p.stderr.on('data', (d) => { err += d; aiNote(`${tag} stderr: ${d.replace(ANSI, '').trim()}`); });
    p.on('error', (e) => { clearTimeout(timer); reject(e); });
    p.on('close', (code) => {
      clearTimeout(timer); if (rest) onLine(rest);
      if (late) return reject(Object.assign(new Error(`${label} took longer than ${AI_TIMEOUT / 1000}s`), { timeout: true }));
      resolve({ code, out, err });
    });
  });
}
// `--output-format stream-json` events → readable log lines, keeping the result
function claudeEvents(tag) {
  let buf = '';
  const state = { result: null, model: '' };
  state.flush = () => { if (buf.trim()) aiNote(`${tag}   ${buf.trim()}`); buf = ''; };
  state.line = (line) => {
    let ev; try { ev = JSON.parse(line); } catch { return aiNote(`${tag} ${line}`); }
    if (ev.type === 'system' && ev.subtype === 'init') state.model = String(ev.model || ''), aiNote(`${tag} started · model ${ev.model} · session ${ev.session_id}`);
    else if (ev.type === 'system' && ev.subtype === 'api_retry') aiNote(`${tag} API retry ${ev.attempt}/${ev.max_retries} (${ev.error})`);
    else if (ev.type === 'stream_event') {
      const e = ev.event || {};
      if (e.type === 'content_block_start') { const b = e.content_block || {}; aiNote(`${tag} ${b.type === 'thinking' ? 'thinking…' : b.type === 'text' ? 'writing…' : `${b.type} ${b.name || ''}`}`); }
      else if (e.type === 'content_block_delta') { const d = e.delta || {}; buf += d.text || d.thinking || ''; if (buf.includes('\n') || buf.length >= 90) state.flush(); }
      else if (e.type === 'content_block_stop') state.flush();
    } else if (ev.type === 'result') state.result = ev;
  };
  return state;
}
async function runClaude(exe, model, prompt, session, env, tag, label) { // session: ['--session-id', new] or ['--resume', old]
  // one fixed, otherwise empty folder: sessions can only be resumed from the folder that made them
  const cwd = path.join(app.getPath('userData'), 'ai-workspace');
  fs.mkdirSync(cwd, { recursive: true });
  const events = claudeEvents(tag);
  const args = [...ENGINES.claude.args, ...(model ? ['--model', model] : []), ...session, prompt];
  const { code, out, err } = await stream(exe, args, { cwd, env }, events.line, tag, label);
  events.flush();
  const r = events.result;
  if (!r || r.is_error) throw new Error(String((r && (r.result || (r.errors || []).join('; '))) || err || out || `exit code ${code}`).trim().slice(-800));
  return { out: String(r.result || '').trim(), sessionId: r.session_id || session[1], model: events.model };
}
// Devin: a conversation gets its own folder, so its session can be found (`devin ls` lists per folder) and resumed.
const devinRoot = () => path.join(app.getPath('userData'), 'ai-workspace', 'devin');
const devinMapFile = () => path.join(devinRoot(), 'sessions.json'); // session ID → folder name
function devinMap() { try { return JSON.parse(fs.readFileSync(devinMapFile(), 'utf8')); } catch { return {}; } }
function readExport(file) { // { sessionId, model } from a `devin --export` file (ATIF); removed, it holds the conversation
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.rmSync(file, { force: true });
    const id = String(data.session_id || '');
    // the newest agent step says what answered; agent.model_name is the session's model
    const steps = (data.steps || []).filter((x) => x.source === 'agent' && x.model_name);
    const model = String(steps.length ? steps[steps.length - 1].model_name : (data.agent && data.agent.model_name) || '');
    return { sessionId: SESSION_OK.test(id) ? id : null, model };
  } catch { return { sessionId: null, model: '' }; }
}
// devin with --export; again without it on a Devin version that doesn't have the flag
async function devinExport(exe, args, file, opts, onLine, tag, label) {
  const r = await stream(exe, ['--export', file, ...args], opts, onLine, tag, label);
  return r.code !== 0 && !r.out.trim() && r.err.includes('export') ? stream(exe, args, opts, onLine, tag, label) : r;
}
async function devinSession(exe, cwd, env, tag, label) {
  try {
    const r = await stream(exe, ['ls', '--format', 'json'], { cwd, env }, () => {}, tag, label);
    const data = JSON.parse(r.out.replace(ANSI, ''));
    const rows = (Array.isArray(data) ? data : data.sessions || []).filter((x) => x.id)
      .sort((a, b) => String(a.last_activity_at || '').localeCompare(String(b.last_activity_at || '')));
    const id = rows.length ? String(rows[rows.length - 1].id) : '';
    if (SESSION_OK.test(id)) return id;
    aiNote(`${tag} devin ls listed no usable session (exit ${r.code}): ${r.out.trim().slice(0, 300)}`);
  } catch (err) { aiNote(`${tag} could not read the Devin session ID: ${err.message.slice(0, 300)}`); }
  return null;
}
async function runDevin(exe, model, prompt, resume, resumePrompt, env, tag, label) {
  const onLine = (l) => aiNote(`${tag} ${l.replace(ANSI, '')}`);
  const known = resume && devinMap()[resume];
  if (known && fs.existsSync(path.join(devinRoot(), path.basename(known)))) {
    aiNote(`${tag} resuming Devin session ${resume}`);
    const cwd = path.join(devinRoot(), path.basename(known)), file = path.join(cwd, 'export.json');
    const r = await devinExport(exe, ['-r', resume, ...devinArgs(model, resumePrompt)], file, { cwd, env }, onLine, tag, label);
    if (r.code === 0 && r.out.trim()) return { out: r.out.replace(ANSI, '').trim(), sessionId: resume, model: readExport(file).model };
    aiNote(`${tag} could not resume (${(r.err || r.out).trim().slice(-300) || r.code}); starting a new session with the whole conversation`);
  }
  const name = crypto.randomUUID(), cwd = path.join(devinRoot(), name);
  fs.mkdirSync(cwd, { recursive: true });
  const file = path.join(cwd, 'export.json'); // print mode shows no session ID; the exported transcript has it
  const r = await devinExport(exe, devinArgs(model, prompt), file, { cwd, env }, onLine, tag, label);
  if (r.code !== 0 && !r.out.trim()) throw new Error((r.err || `exit code ${r.code}`).trim().slice(-800));
  const exported = readExport(file);
  const sessionId = exported.sessionId || await devinSession(exe, cwd, env, tag, label);
  if (sessionId) {
    aiNote(`${tag} Devin session ${sessionId}`);
    fs.writeFileSync(devinMapFile(), JSON.stringify({ ...devinMap(), [sessionId]: name }));
  }
  return { out: r.out.replace(ANSI, '').trim(), sessionId, model: exported.model };
}
async function runAi(req) {
  const { engine, model, label } = engineFor(req);
  const body = req.body || {};
  const prompt = flattenPrompt(body);
  if (!prompt) throw new Error('Empty prompt');
  const env = await loginEnv(), e = ENGINES[engine], exe = findExe(e.exe, env);
  if (!exe) throw new Error(`${e.label} is not installed on this Mac ('${e.exe}' not found in your shell PATH)`);
  const resume = SESSION_OK.test(req.resume || '') ? req.resume : '';
  const tag = `#${++requestCount}`;
  const t0 = Date.now(); aiBusy++; aiLast = label; buildMenu();
  aiLog(`${tag} → ${label}  ${prompt.length} chars`);
  let tmp = null;
  try {
    let out = null, sessionId = null, used = '';
    const newest = () => flattenPrompt({ ...body, contents: (body.contents || []).slice(-1) }); // a resumed session already holds the rest
    if (engine === 'claude') {
      if (UUID_OK.test(resume)) {
        aiNote(`${tag} resuming session ${resume}`);
        try { // a resumed session already holds the conversation, so it only needs the newest message
          ({ out, sessionId, model: used } = await runClaude(exe, model, newest(), ['--resume', resume], env, tag, label));
        } catch (err) { if (err.timeout) throw err; aiNote(`${tag} could not resume (${err.message}); starting a new session with the whole conversation`); }
      }
      if (out === null) {
        const sid = crypto.randomUUID();
        aiNote(`${tag} new session ${sid}`);
        ({ out, sessionId, model: used } = await runClaude(exe, model, prompt, ['--session-id', sid], env, tag, label));
      }
    } else if (req.chat) {
      ({ out, sessionId, model: used } = await runDevin(exe, model, prompt, resume, newest(), env, tag, label));
    } else {
      tmp = fs.mkdtempSync(path.join(app.getPath('temp'), 'pllay-ai-')); // keep the CLI away from real files
      const file = path.join(tmp, 'export.json'); // only to learn which model answered
      const r = await devinExport(exe, devinArgs(model, prompt), file, { cwd: tmp, env }, (l) => aiNote(`${tag} ${l.replace(ANSI, '')}`), tag, label);
      used = readExport(file).model;
      if (r.code !== 0 && !r.out.trim()) throw new Error((r.err || `exit code ${r.code}`).trim().slice(-800));
      out = r.out.replace(ANSI, '').trim();
    }
    const gc = body.generationConfig || {};
    const text = gc.responseMimeType === 'application/json' || gc.responseSchema ? extractJson(out) : out;
    aiLog(`${tag} ← ${text.length} chars in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (used) aiLast = `${ENGINES[engine].label} · ${used}`; // the real model, not the alias that was asked for
    return { text, label, resolvedModel: used, sessionId, sessionEngine: sessionId ? engine : '' };
  } catch (err) { aiLog(`${tag} ✗ ${err.message}`); throw err; }
  finally { aiBusy--; buildMenu(); if (tmp) fs.rm(tmp, { recursive: true, force: true }, () => {}); }
}
const fromApp = (e) => { try { return new URL(e.senderFrame.url).origin === ORIGIN; } catch { return false; } };
ipcMain.handle('pllay:ai', (e, req) => { if (!fromApp(e)) throw new Error('Not allowed'); return runAi(req || {}); });
ipcMain.handle('pllay:ai-log', (e, since) => {
  if (!fromApp(e)) throw new Error('Not allowed');
  const from = since > logCount ? 0 : Number(since) || 0;
  return { lines: liveLog.filter((l) => l.n > from).map((l) => l.text), next: logCount };
});
ipcMain.handle('pllay:ai-info', async (e) => {
  if (!fromApp(e)) throw new Error('Not allowed');
  const d = config.ai.engine;
  return { installed: await installed(), default: { engine: d, model: DEFAULT_MODEL[d] || '' }, engine: ENGINES[d].label + (DEFAULT_MODEL[d] ? ' · ' + DEFAULT_MODEL[d] : '') };
});
// ---------- translation: Apple's on-device Translation, through the small Swift helper (translate/main.swift) ----------
function appleTranslate(req) {
  const langs = ['en', 'ko'];
  const text = String(req.text || '').slice(0, 5000);
  if (!text.trim() || !langs.includes(req.source) || !langs.includes(req.target)) return Promise.reject(new Error('Bad translation request'));
  const exe = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'bin', 'pllay-translate');
  if (!fs.existsSync(exe)) return Promise.reject(new Error('the helper was not built into this app (needs the macOS 26 SDK)'));
  return new Promise((resolve, reject) => {
    const child = execFile(exe, [], { timeout: 30000, maxBuffer: 1024 * 1024 }, (err, stdout) => {
      let out = null; try { out = JSON.parse(stdout); } catch {}
      if (out && typeof out.text === 'string') return resolve({ text: out.text });
      reject(new Error((out && out.error) || (err && err.killed ? 'timed out' : (err && err.message) || 'no answer from the helper')));
    });
    child.stdin.on('error', () => {}); // the helper may exit before reading everything
    child.stdin.end(JSON.stringify({ text, source: req.source, target: req.target }));
  });
}
ipcMain.handle('pllay:translate', (e, req) => { if (!fromApp(e)) throw new Error('Not allowed'); return appleTranslate(req || {}); });
function setDefaultEngine(engine) { config.ai = { ...config.ai, engine }; saveConfig(); buildMenu(); if (win) win.webContents.send('pllay:ai-changed'); }

// ---------- menu ----------
function runInPage(js) { if (win) win.webContents.executeJavaScript(js).catch(() => {}); }
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const settings = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => runInPage("typeof openSettings === 'function' && S.session && openSettings()") };
  const template = [
    ...(isMac ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, settings, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: [
      { label: 'New Note', accelerator: 'CmdOrCtrl+N', click: () => runInPage("typeof newNote === 'function' && S.session && newNote()") },
      { type: 'separator' },
      ...(isMac ? [] : [settings, { type: 'separator' }]),
      isMac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
    ] },
    { label: 'Terminal AI', submenu: [
      { label: aiBusy ? `Running ${aiLast}…` : aiLast ? `Last used: ${aiLast}` : 'Runs devin / claude directly', enabled: false },
      { type: 'separator' },
      { label: 'App default engine', enabled: false },
      { label: '   Claude Code · haiku', type: 'radio', checked: config.ai.engine === 'claude', click: () => setDefaultEngine('claude') },
      { label: '   Devin', type: 'radio', checked: config.ai.engine === 'devin', click: () => setDefaultEngine('devin') },
      { type: 'separator' },
      { label: 'Show AI Log', click: () => { if (!fs.existsSync(logFile())) aiLog('(log started)'); shell.openPath(logFile()); } },
      { label: 'Pick engine & model: Settings → AI', enabled: false },
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Open Pllay in Browser', click: () => shell.openExternal(APP_URL) }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- lifecycle ----------
app.whenReady().then(() => {
  loadConfig();
  buildMenu();
  createWindow();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { saveConfig(); });
