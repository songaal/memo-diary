// Pllay for Mac — Electron shell around the web app (https://memo-diary.kappy.app).
// Same account and data as the web; adds a Mac window/menu, Google sign-in through the browser (pllay:// handoff),
// and runs the terminal AI (devin -p / claude -p) directly — the browser needs server.py for that, the app does not.
const { app, BrowserWindow, Menu, shell, ipcMain, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');

// Addresses of the web app, tried in order (the custom domain may not be connected yet → workers.dev).
// The one that loads is remembered in config.appUrl and tried first next time.
const APP_URLS = (process.env.PLLAY_URL ? process.env.PLLAY_URL.split(',') : ['https://memo-diary.kappy.app', 'https://memo-diary.songaal.workers.dev'])
  .map((u) => u.replace(/\/+$/, ''));
const ORIGINS = new Set(APP_URLS.map((u) => new URL(u).origin));
let APP_URL = APP_URLS[0], ORIGIN = new URL(APP_URL).origin;
const PROTOCOL = 'pllay';

// ---------- config (userData/config.json) ----------
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
let config = { bounds: null, maximized: false, ai: { engine: 'claude' } };
function loadConfig() {
  try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) }; } catch {}
  if (!config.ai || !['devin', 'claude'].includes(config.ai.engine)) config.ai = { engine: 'claude' };
  if (config.appUrl && APP_URLS.includes(config.appUrl)) setAppUrl(config.appUrl);
}
function setAppUrl(u) { APP_URL = u; ORIGIN = new URL(u).origin; }
function saveConfig() { try { fs.writeFileSync(CONFIG_FILE(), JSON.stringify(config, null, 2)); } catch {} }

// ---------- single instance + pllay:// links ----------
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient(PROTOCOL);

let win = null;
let pendingLogin = null; // { state, until } — set when we open the browser for Google sign-in
let queuedUrl = null;

function handleUrl(raw) {
  if (!win) { queuedUrl = raw; return; }
  let u; try { u = new URL(raw); } catch { return; }
  if (u.protocol !== PROTOCOL + ':') return;
  if (u.hostname === 'auth') {
    const code = u.searchParams.get('code'), state = u.searchParams.get('state');
    if (!code || !pendingLogin || state !== pendingLogin.state || Date.now() > pendingLogin.until) {
      dialog.showMessageBox(win, { type: 'warning', message: 'This sign-in link is not for this window or has expired.', detail: 'Click "Sign in with Google in your browser" in Pllay and try again.' });
      return;
    }
    pendingLogin = null;
    win.webContents.send('pllay:auth', code);
  }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
app.on('open-url', (e, url) => { e.preventDefault(); handleUrl(url); }); // macOS
app.on('second-instance', (_e, argv) => { // Windows / Linux
  const url = argv.find((a) => a.startsWith(PROTOCOL + '://'));
  if (url) handleUrl(url); else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

ipcMain.handle('pllay:open-login', () => {
  pendingLogin = { state: crypto.randomBytes(24).toString('base64url'), until: Date.now() + 10 * 60 * 1000 };
  shell.openExternal(`${APP_URL}/?desktop-login=${pendingLogin.state}`);
});
ipcMain.handle('pllay:retry', () => loadApp());

// Try the remembered address first, then the others; the first that loads is remembered. All fail → offline page.
let loading = false;
async function loadApp() {
  if (!win || loading) return;
  loading = true;
  const order = [APP_URL, ...APP_URLS.filter((u) => u !== APP_URL)];
  let last = null;
  try {
    for (const u of order) {
      try {
        await win.loadURL(u);
        setAppUrl(u); if (config.appUrl !== u) { config.appUrl = u; saveConfig(); }
        return;
      } catch (e) {
        if (e.code === 'ERR_ABORTED') return; // replaced by another navigation
        last = { u, e }; console.error(`[pllay] could not load ${u}: ${e.errno} ${e.code}`);
      }
    }
    await win.loadFile(path.join(__dirname, 'offline.html'), { query: { code: String(last.e.errno ?? ''), desc: String(last.e.code || last.e.message), url: last.u } }).catch(() => {});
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
  const isApp = (url) => { try { return ORIGINS.has(new URL(url).origin); } catch { return false; } };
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

// ---------- terminal AI: run devin / claude directly (no server.py in the app) ----------
// The web app calls window.pllayDesktop.ai({ body, engine, model }) with a Gemini-style request body;
// we flatten it into one prompt, run `devin -p` or `claude -p` and hand back the text (same as server.py does).
const ENGINES = {
  devin: { label: 'Devin', exe: 'devin', args: ['-p'] },
  claude: { label: 'Claude', exe: 'claude', args: ['-p', '--output-format', 'text'] },
};
const DEFAULT_MODEL = { claude: 'haiku', devin: '' }; // when no model is set in Settings → AI
const MODEL_OK = /^[\w.:/@[\]-]{1,80}$/;
const AI_TIMEOUT = 180000;
const logFile = () => path.join(app.getPath('userData'), 'ai.log');
let shellEnv = null, aiBusy = 0, aiLast = '';

function aiLog(line) { try { fs.appendFileSync(logFile(), `${new Date().toISOString().slice(11, 19)} ${line}\n`); } catch {} }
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
function flattenPrompt(req) { // Gemini generateContent body → one plain-text prompt (port of server.py)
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
async function runAi(req) {
  const { engine, model, label } = engineFor(req);
  const prompt = flattenPrompt(req.body || {});
  if (!prompt) throw new Error('Empty prompt');
  const env = await loginEnv(), e = ENGINES[engine], exe = findExe(e.exe, env);
  if (!exe) throw new Error(`${e.label} is not installed on this Mac ('${e.exe}' not found in your shell PATH)`);
  const args = [...e.args, ...(model ? ['--model', model] : []), prompt];
  const cwd = fs.mkdtempSync(path.join(app.getPath('temp'), 'pllay-ai-')); // keep the CLI away from real files
  const t0 = Date.now(); aiBusy++; aiLast = label; buildMenu();
  aiLog(`→ ${label}  ${prompt.length} chars`);
  try {
    const out = await new Promise((resolve, reject) => {
      execFile(exe, args, { cwd, env, timeout: AI_TIMEOUT, maxBuffer: 20 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err && err.killed) return reject(new Error(`${label} took longer than ${AI_TIMEOUT / 1000}s`));
        if (err && !String(stdout).trim()) return reject(new Error(String(stderr || err.message).trim().slice(-800)));
        resolve(String(stdout).replace(ANSI, '').trim());
      });
    });
    const gc = (req.body && req.body.generationConfig) || {};
    const text = gc.responseMimeType === 'application/json' || gc.responseSchema ? extractJson(out) : out;
    aiLog(`← ${text.length} chars in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return { text, label };
  } catch (err) { aiLog('✗ ' + err.message); throw err; }
  finally { aiBusy--; buildMenu(); fs.rm(cwd, { recursive: true, force: true }, () => {}); }
}
const fromApp = (e) => { try { return ORIGINS.has(new URL(e.senderFrame.url).origin); } catch { return false; } };
ipcMain.handle('pllay:ai', (e, req) => { if (!fromApp(e)) throw new Error('Not allowed'); return runAi(req || {}); });
ipcMain.handle('pllay:ai-info', async (e) => {
  if (!fromApp(e)) throw new Error('Not allowed');
  const d = config.ai.engine;
  return { installed: await installed(), default: { engine: d, model: DEFAULT_MODEL[d] || '' }, engine: ENGINES[d].label + (DEFAULT_MODEL[d] ? ' · ' + DEFAULT_MODEL[d] : '') };
});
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
      { label: aiBusy ? `Running ${aiLast}…` : aiLast ? `Last used: ${aiLast}` : 'Runs devin / claude directly — no server.py', enabled: false },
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
